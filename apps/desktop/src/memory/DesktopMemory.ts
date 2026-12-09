// @effect-diagnostics nodeBuiltinImport:off -- This Electron adapter owns the native CLI processes and reads the node’s TLS certificate.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { nativeTheme, net, session, shell } from "electron";
import {
  loopbackHttpUrl,
  MEMORY_INSTALL_COMMAND,
  MEMORY_PARTITION,
  memoryLinkPath,
} from "@t3tools/contracts";

import { MEMORY_APPEARANCE_CHANNEL, MEMORY_APPEARANCE_CHANGED_CHANNEL } from "../ipc/channels.ts";
import { createMemoryNode } from "./Node.ts";
import {
  downloadHttpsWithElectronRequest,
  getEnvCaseInsensitive,
  installWindowsRh,
  isWindowsInstallRollbackError,
  loginWithWindowsWebRecovery,
  resolveWindowsHome,
  setWindowsPathEnv,
  splitWindowsPath,
} from "./WindowsInstall.ts";

export function makeDesktopMemory(platform: string, home: string, env: NodeJS.ProcessEnv) {
  const execute = NodeUtil.promisify(NodeChildProcess.execFile);
  const isWindows = platform === "win32";
  const pathApi = isWindows ? NodePath.win32 : NodePath.posix;
  const pathDelimiter = isWindows ? ";" : NodePath.delimiter;
  const rawPath = isWindows ? (getEnvCaseInsensitive(env, "PATH") ?? "") : (env.PATH ?? "");
  const localAppData = isWindows ? getEnvCaseInsensitive(env, "LOCALAPPDATA") : undefined;
  const extraDirs = [
    ...(localAppData ? [pathApi.join(localAppData, "rivethub", "bin")] : []),
    pathApi.join(home, ".local", "bin"),
  ];
  const rawEntries = isWindows ? splitWindowsPath(rawPath) : rawPath.split(pathDelimiter);
  const paths = [...rawEntries, ...extraDirs].filter((entry) => pathApi.isAbsolute(entry));
  const childEnv: NodeJS.ProcessEnv = { ...env };
  if (isWindows) {
    setWindowsPathEnv(childEnv, paths);
  } else {
    childEnv.PATH = paths.join(pathDelimiter);
  }
  const run = async (binary: string, args: readonly string[], timeout = 10_000) =>
    (
      await execute(binary, [...args], {
        env: childEnv,
        timeout,
        maxBuffer: 128 * 1024,
        windowsHide: true,
      })
    ).stdout;

  return createMemoryNode({
    supported: platform === "linux" || platform === "darwin" || isWindows,
    async find() {
      const binaryName = isWindows ? "rh.exe" : "rh";
      const accessMode = isWindows ? NodeFS.constants.F_OK : NodeFS.constants.X_OK;
      for (const dir of paths) {
        const binary = pathApi.join(dir, binaryName);
        try {
          await NodeFSP.access(binary, accessMode);
          if ((await NodeFSP.stat(binary)).isFile()) return binary;
        } catch {}
      }
      return null;
    },
    async status(rh) {
      const output = await run(rh, ["status"]).catch(() => "");
      if (output.startsWith("RivetHub is not running")) return "stopped";
      if (output.startsWith("RivetHub is running") && !output.includes("health unavailable"))
        return "running";
      throw new Error("RivetHub health could not be determined. Run rh status for details.");
    },
    login: (rh, options) =>
      isWindows && options?.recoverWebApp
        ? loginWithWindowsWebRecovery(rh, run)
        : run(rh, ["open", "--no-browser"]).catch((error) => {
            throw new Error(
              "RivetHub could not create a sign-in link. Run rh status and check local authentication.",
              { cause: error },
            );
          }),
    async probe(origin) {
      const url = new URL(origin);
      const stateHome = isWindows ? resolveWindowsHome(home, env) : home;
      const rivethubHome = isWindows
        ? getEnvCaseInsensitive(env, "RIVETHUB_HOME")
        : env.RIVETHUB_HOME;
      const certificateFile = pathApi.join(
        rivethubHome || pathApi.join(stateHome, ".rivethub"),
        "tls",
        "holder.cert.pem",
      );
      const fingerprint = await NodeFSP.readFile(certificateFile, "utf8").then(
        (pem) => new NodeCrypto.X509Certificate(pem).fingerprint256,
        () => null,
      );
      const partition = session.fromPartition(MEMORY_PARTITION);
      partition.setPermissionCheckHandler(
        (_contents, permission) => permission === "clipboard-sanitized-write",
      );
      partition.setPermissionRequestHandler((_contents, permission, reply) =>
        reply(permission === "clipboard-sanitized-write"),
      );
      // Electron's certificate verifier lacks a port. Keep the pin usable only on the node's origin.
      partition.webRequest.onBeforeRequest((request, reply) => {
        const requestUrl = request.url.replace(/^ws(s?):/iu, "http$1:");
        const isPinnedHost = URL.parse(requestUrl)?.hostname === url.hostname;
        const isLocal = loopbackHttpUrl(requestUrl) !== null;
        const frame = request.resourceType === "mainFrame" || request.resourceType === "subFrame";
        reply({
          cancel: (frame || isLocal || isPinnedHost) && memoryLinkPath(origin, requestUrl) === null,
        });
      });
      partition.setCertificateVerifyProc((request, reply) => {
        if (request.hostname === url.hostname && fingerprint !== null) {
          try {
            if (
              new NodeCrypto.X509Certificate(request.certificate.data).fingerprint256 ===
              fingerprint
            ) {
              reply(0);
              return;
            }
          } catch {}
        }
        reply(-3);
      });
      try {
        const response = await partition.fetch(new URL("/", origin).href, {
          redirect: "manual",
          credentials: "omit",
          signal: AbortSignal.timeout(8_000),
        });
        void response.body?.cancel().catch(() => {});
        return response.status;
      } catch {
        throw new Error(
          "The RivetHub web app could not be reached. Check rh status and the node’s TLS configuration.",
        );
      }
    },
    install: (write) => {
      if (isWindows) {
        return installWindowsRh({
          home,
          env: childEnv,
          write: (line) => write(redactInstallerLine(line)),
          downloadBytesFn: (url, maxBytes, headers) =>
            downloadHttpsWithElectronRequest(
              (options) => net.request(options),
              url,
              maxBytes,
              headers,
            ),
          execFileFn: execute,
        })
          .then(() => undefined)
          .catch((error) => {
            if (isWindowsInstallRollbackError(error)) {
              throw error;
            }
            throw new Error(
              "The RivetHub installer failed. Check your network connection or install rh.exe manually.",
              { cause: error },
            );
          });
      }
      return new Promise((resolve, reject) => {
        const child = NodeChildProcess.spawn(
          "bash",
          ["-o", "pipefail", "-c", MEMORY_INSTALL_COMMAND],
          {
            env: childEnv,
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        const fail = () =>
          reject(
            new Error(
              "The RivetHub installer failed. Run the displayed command in a terminal for details.",
            ),
          );
        for (const stream of [child.stdout, child.stderr]) {
          let buffer = "";
          stream.setEncoding("utf8");
          stream.on("data", (chunk: string) => {
            const lines = (buffer + chunk).split(/\r?\n/u);
            buffer = (lines.pop() ?? "").slice(0, 8192);
            for (const line of lines) write(redactInstallerLine(line));
          });
          stream.on("end", () => {
            if (buffer) write(redactInstallerLine(buffer));
          });
        }
        child.once("error", fail);
        child.once("close", (code) => {
          if (code === 0) resolve();
          else fail();
        });
      });
    },
    async start(rh) {
      const service =
        platform === "linux" &&
        (await run("systemctl", [
          "--user",
          "show",
          "--property=LoadState",
          "--value",
          "rivethub.service",
        ]).then(
          (output) => output.trim() === "loaded",
          () => false,
        ));
      const args = service ? ["service", "start"] : ["local", "--ensure", "--wait", "30"];
      await run(rh, args, 40_000).catch(() => {
        throw new Error(
          `RivetHub could not start. Run rh ${args.join(" ")} in a terminal for details.`,
        );
      });
    },
  });
}

function redactInstallerLine(line: string): string {
  return (
    line
      .replace(/\r?\n$/u, "")
      .replace(
        /(?:https?:\/\/\S*#code=|\b(?:token|password|secret)\s*[:=]\s*)\S+/giu,
        "[redacted]",
      ) + "\n"
  );
}

export function prepareMemoryWebview(contents: Electron.WebContents, origin: string) {
  const appearance = () => (nativeTheme.shouldUseDarkColors ? "dark" : "light");
  contents.ipc.on(MEMORY_APPEARANCE_CHANNEL, (event) => {
    event.returnValue = event.senderFrame === contents.mainFrame ? appearance() : null;
  });
  const updateAppearance = () => {
    if (!contents.isDestroyed()) contents.send(MEMORY_APPEARANCE_CHANGED_CHANNEL, appearance());
  };
  nativeTheme.on("updated", updateAppearance);
  contents.once("destroyed", () => nativeTheme.removeListener("updated", updateAppearance));

  const leaveOrigin = (url: string) => {
    if (!memoryLinkPath(origin, url) && /^https?:\/\//iu.test(url))
      void shell.openExternal(url).catch(() => {});
  };
  contents.on("will-frame-navigate", (event) => {
    if (memoryLinkPath(origin, event.url) !== null) return;
    event.preventDefault();
    if (event.isMainFrame) leaveOrigin(event.url);
  });
  contents.on("will-redirect", (event) => {
    if (memoryLinkPath(origin, event.url) !== null) return;
    event.preventDefault();
    if (event.isMainFrame) leaveOrigin(event.url);
  });
  contents.setWindowOpenHandler(({ url }) => {
    if (memoryLinkPath(origin, url) === null) leaveOrigin(url);
    else void contents.loadURL(url).catch(() => {});
    return { action: "deny" };
  });
}

export function isMemoryWebview(contents: Electron.WebContents): boolean {
  return session.fromPartition(MEMORY_PARTITION) === contents.session;
}
