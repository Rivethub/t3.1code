// @effect-diagnostics nodeBuiltinImport:off -- Unit tests for Windows rh archive verification and installation.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { createMemoryNode } from "./Node.ts";
import {
  type DownloadBytesFn,
  downloadHttpsWithElectronRequest,
  type ElectronClientRequest,
  type ElectronClientRequestResponse,
  installWindowsRh,
  isWindowsInstallRollbackError,
  joinWindowsPath,
  loginWithWindowsWebRecovery,
  resolveWindowsHome,
  RH_EXIT_NO_WEB_APP,
  selectWindowsRelease,
  setWindowsPathEnv,
  splitWindowsPath,
  verifyArchiveSha256,
  windowsTarExecutable,
} from "./WindowsInstall.ts";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);
const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await NodeFSP.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function makeWindowsReleaseFixture(
  prefix: string,
  binaries: { rh: string; migrate: string },
): Promise<{
  work: string;
  installDir: string;
  assetName: string;
  downloadBytesFn: DownloadBytesFn;
}> {
  const work = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(work);
  const src = NodePath.join(work, "src");
  await NodeFSP.mkdir(src, { recursive: true });
  await NodeFSP.writeFile(NodePath.join(src, "rh.exe"), binaries.rh);
  await NodeFSP.writeFile(NodePath.join(src, "rivethub-migrate.exe"), binaries.migrate);
  await NodeFSP.writeFile(NodePath.join(src, "LICENSE"), "Apache-2.0");
  const assetName = "rh-0.8.20-x86_64-pc-windows-msvc.tar.gz";
  const archivePath = NodePath.join(work, assetName);
  await execFileAsync("tar", [
    "-czf",
    archivePath,
    "-C",
    src,
    "LICENSE",
    "rh.exe",
    "rivethub-migrate.exe",
  ]);
  const archiveBytes = await NodeFSP.readFile(archivePath);
  const hash = NodeCrypto.createHash("sha256").update(archiveBytes).digest("hex");
  const installDir = NodePath.join(work, "home", ".local", "bin");
  const releasePayload = new TextEncoder().encode(
    JSON.stringify({
      tag_name: "v0.8.20",
      draft: false,
      prerelease: false,
      assets: [
        { name: assetName, browser_download_url: `https://example.test/${assetName}` },
        { name: "SHA256SUMS", browser_download_url: "https://example.test/SHA256SUMS" },
      ],
    }),
  );
  const sumsBytes = new TextEncoder().encode(`${hash}  ${assetName}\n`);
  const downloadBytesFn: DownloadBytesFn = async (url) => {
    if (url.endsWith("/releases/latest")) return releasePayload;
    if (url.endsWith("/SHA256SUMS")) return sumsBytes;
    if (url.endsWith(`/${assetName}`)) return archiveBytes;
    throw new Error(`Unexpected download URL: ${url}`);
  };
  return { work, installDir, assetName, downloadBytesFn };
}

describe("WindowsInstall", () => {
  it("selects the first stable non-draft release containing the Windows x64 archive and SHA256SUMS", () => {
    const selected = selectWindowsRelease([
      {
        tag_name: "v0.8.22",
        draft: true,
        prerelease: false,
        assets: [
          {
            name: "rh-0.8.22-x86_64-pc-windows-msvc.tar.gz",
            browser_download_url: "https://example.test/draft.tar.gz",
          },
          { name: "SHA256SUMS", browser_download_url: "https://example.test/draft.sums" },
        ],
      },
      {
        tag_name: "v0.8.21",
        draft: false,
        prerelease: true,
        assets: [
          {
            name: "rh-0.8.21-x86_64-pc-windows-msvc.tar.gz",
            browser_download_url: "https://example.test/pre.tar.gz",
          },
          { name: "SHA256SUMS", browser_download_url: "https://example.test/pre.sums" },
        ],
      },
      {
        tag_name: "v0.8.20",
        draft: false,
        prerelease: false,
        assets: [
          {
            name: "rh-0.8.20-x86_64-pc-windows-msvc.tar.gz",
            browser_download_url: "https://example.test/rh-0.8.20.tar.gz",
          },
          { name: "SHA256SUMS", browser_download_url: "https://example.test/SHA256SUMS" },
        ],
      },
    ]);
    expect(selected).toEqual({
      version: "0.8.20",
      assetName: "rh-0.8.20-x86_64-pc-windows-msvc.tar.gz",
      archiveUrl: "https://example.test/rh-0.8.20.tar.gz",
      sumsUrl: "https://example.test/SHA256SUMS",
    });
  });

  it("verifies archive SHA-256 against SHA256SUMS and rejects mismatches, missing entries, and duplicates", () => {
    const payload = new TextEncoder().encode("archive-bytes");
    const hash = NodeCrypto.createHash("sha256").update(payload).digest("hex");
    const asset = "rh-0.8.20-x86_64-pc-windows-msvc.tar.gz";

    expect(verifyArchiveSha256(payload, `${hash}  ${asset}\n`, asset)).toBe(hash);
    expect(() => verifyArchiveSha256(payload, `${"0".repeat(64)}  ${asset}\n`, asset)).toThrow(
      /SHA-256 mismatch/u,
    );
    expect(() => verifyArchiveSha256(payload, `${hash}  other.tar.gz\n`, asset)).toThrow(
      /has no entry/u,
    );
    expect(() =>
      verifyArchiveSha256(payload, `${hash}  ${asset}\n${hash}  ${asset}\n`, asset),
    ).toThrow(/more than once/u);
  });

  it("downloads, verifies, unpacks rh.exe and rivethub-migrate.exe, and starts the local node", async () => {
    const { work, installDir, assetName, downloadBytesFn } = await makeWindowsReleaseFixture(
      "t3-win-install-",
      { rh: "fake-rh-exe", migrate: "fake-migrate-exe" },
    );
    const calls: Array<{
      file: string;
      args: readonly string[];
      cwd?: string;
      windowsHide?: boolean;
    }> = [];
    const logs: string[] = [];
    const rhPath = await installWindowsRh({
      home: NodePath.join(work, "home"),
      env: { SystemRoot: "C:\\Windows" },
      installDir,
      tarExecutable: "tar",
      write: (line) => logs.push(line),
      downloadBytesFn,
      execFileFn: async (file, args, options) => {
        calls.push({
          file,
          args,
          ...(options.cwd ? { cwd: options.cwd } : {}),
          ...(options.windowsHide !== undefined ? { windowsHide: options.windowsHide } : {}),
        });
        if (file === "tar") {
          return execFileAsync(file, [...args], options);
        }
        return { stdout: "Started RivetHub local node\n", stderr: "" };
      },
    });

    expect(rhPath).toBe(NodePath.join(installDir, "rh.exe"));
    expect(await NodeFSP.readFile(NodePath.join(installDir, "rh.exe"), "utf8")).toBe("fake-rh-exe");
    expect(await NodeFSP.readFile(NodePath.join(installDir, "rivethub-migrate.exe"), "utf8")).toBe(
      "fake-migrate-exe",
    );
    expect(calls[0]?.args).toEqual([
      "-xzf",
      assetName,
      "-C",
      "extract",
      "rivethub-migrate.exe",
      "rh.exe",
    ]);
    expect(calls[0]?.cwd).toBeTruthy();
    expect(calls.every((call) => call.windowsHide === true)).toBe(true);
    expect(calls.slice(1).map(({ file, args }) => ({ file, args }))).toEqual([
      {
        file: NodePath.join(installDir, "rh.exe"),
        args: ["local", "--ensure", "--wait", "30"],
      },
      {
        file: NodePath.join(installDir, "rh.exe"),
        args: ["update", "--web-only"],
      },
    ]);
    expect(logs.join("")).toContain("Installed rh 0.8.20");
  });

  it("restores the previous rivethub-migrate.exe if publishing rh.exe fails", async () => {
    const { work, installDir, downloadBytesFn } = await makeWindowsReleaseFixture(
      "t3-win-rollback-",
      { rh: "new-rh-exe", migrate: "new-migrate-exe" },
    );
    await NodeFSP.mkdir(installDir, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(installDir, "rh.exe"), "old-rh-exe");
    await NodeFSP.writeFile(NodePath.join(installDir, "rivethub-migrate.exe"), "old-migrate-exe");

    await expect(
      installWindowsRh({
        home: NodePath.join(work, "home"),
        env: { SystemRoot: "C:\\Windows" },
        installDir,
        tarExecutable: "tar",
        write: () => {},
        downloadBytesFn,
        execFileFn: (file, args, options) => execFileAsync(file, [...args], options),
        renameFn: async (from, to) => {
          if (String(to).endsWith("rh.exe")) {
            throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
          }
          await NodeFSP.rename(from, to);
        },
      }),
    ).rejects.toThrow(/EBUSY/u);

    expect(await NodeFSP.readFile(NodePath.join(installDir, "rh.exe"), "utf8")).toBe("old-rh-exe");
    expect(await NodeFSP.readFile(NodePath.join(installDir, "rivethub-migrate.exe"), "utf8")).toBe(
      "old-migrate-exe",
    );
  });

  it("keeps the previous migrator backup and surfaces rollback failure if restore also fails", async () => {
    const { work, installDir, downloadBytesFn } = await makeWindowsReleaseFixture(
      "t3-win-rollback-fail-",
      { rh: "new-rh-exe", migrate: "new-migrate-exe" },
    );
    await NodeFSP.mkdir(installDir, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(installDir, "rh.exe"), "old-rh-exe");
    await NodeFSP.writeFile(NodePath.join(installDir, "rivethub-migrate.exe"), "old-migrate-exe");

    const thrown = await installWindowsRh({
      home: NodePath.join(work, "home"),
      env: { SystemRoot: "C:\\Windows" },
      installDir,
      tarExecutable: "tar",
      write: () => {},
      downloadBytesFn,
      execFileFn: (file, args, options) => execFileAsync(file, [...args], options),
      renameFn: async (from, to) => {
        if (String(to).endsWith("rh.exe")) {
          throw Object.assign(new Error("EBUSY rh"), { code: "EBUSY" });
        }
        if (String(from).endsWith(".bak")) {
          throw Object.assign(new Error("EBUSY restore"), { code: "EBUSY" });
        }
        await NodeFSP.rename(from, to);
      },
    }).catch((error: unknown) => error);
    expect(isWindowsInstallRollbackError(thrown)).toBe(true);
    expect((thrown as Error).message).toMatch(
      /failed to restore rivethub-migrate\.exe.*backup kept/u,
    );

    const entries = await NodeFSP.readdir(installDir);
    const backup = entries.find((name) => name.endsWith(".bak"));
    expect(backup).toBeTruthy();
    expect(await NodeFSP.readFile(NodePath.join(installDir, backup!), "utf8")).toBe(
      "old-migrate-exe",
    );
  });

  it("recovers from a failed web bundle download on explicit open, not passive link lookups", async () => {
    let webInstalled = false;
    const calls: Array<readonly string[]> = [];
    const run = async (_binary: string, args: readonly string[]) => {
      calls.push(args);
      if (args[0] === "open" && !webInstalled) {
        throw Object.assign(new Error("no web app installed"), { code: RH_EXIT_NO_WEB_APP });
      }
      if (args[0] === "update" && args[1] === "--web-only") {
        webInstalled = true;
        return "Web: Installed\n";
      }
      return "http://127.0.0.1:4100/login#code=abc_123\n";
    };
    const node = createMemoryNode({
      supported: true,
      find: async () => "C:\\Users\\phil\\.local\\bin\\rh.exe",
      status: async () => "running",
      login: (rh, options) =>
        options?.recoverWebApp
          ? loginWithWindowsWebRecovery(rh, run)
          : run(rh, ["open", "--no-browser"]),
      probe: async () => 200,
      install: async () => {},
      start: async () => {},
    });

    expect(await node.link("http://localhost:3000/")).toBeNull();
    expect(calls).toEqual([["open", "--no-browser"]]);
    expect(webInstalled).toBe(false);

    const state = await node.act("open");
    expect(state).toEqual({
      _tag: "ready",
      origin: "http://127.0.0.1:4100",
      signedInUrl: "http://127.0.0.1:4100/login#code=abc_123",
    });
    expect(calls).toEqual([
      ["open", "--no-browser"],
      ["open", "--no-browser"],
      ["update", "--web-only"],
      ["open", "--no-browser"],
    ]);

    await expect(
      loginWithWindowsWebRecovery("rh.exe", async (_binary, args) => {
        if (args[0] === "update") return "Web: No compatible release found.\n";
        throw Object.assign(new Error("no web app installed"), { code: RH_EXIT_NO_WEB_APP });
      }),
    ).rejects.toThrow(/web app is not installed/u);
  });

  it("parses, re-quotes, and deduplicates Windows PATH and resolves runtime home and tar.exe", () => {
    const parsed = splitWindowsPath(
      `"C:\\Program Files\\RivetHub";C:\\Tools;"D:\\Apps;v2\\bin";relative`,
    );
    expect(parsed).toEqual([
      "C:\\Program Files\\RivetHub",
      "C:\\Tools",
      "D:\\Apps;v2\\bin",
      "relative",
    ]);
    const rebuilt = joinWindowsPath(parsed);
    expect(rebuilt).toBe(`C:\\Program Files\\RivetHub;C:\\Tools;"D:\\Apps;v2\\bin";relative`);
    expect(splitWindowsPath(rebuilt)).toEqual(parsed);

    const env: NodeJS.ProcessEnv = { Path: "C:\\Windows", PATH: "C:\\Stale" };
    setWindowsPathEnv(env, ["C:\\Tools", "D:\\Apps;v2\\bin"]);
    expect(Object.keys(env).filter((key) => key.toLowerCase() === "path")).toEqual(["Path"]);
    expect(env.Path).toBe(`C:\\Tools;"D:\\Apps;v2\\bin"`);

    expect(
      resolveWindowsHome("C:\\Fallback", { HOME: "C:\\CustomHome", USERPROFILE: "C:\\User" }),
    ).toBe("C:\\CustomHome");
    expect(resolveWindowsHome("C:\\Fallback", { USERPROFILE: "C:\\User" })).toBe("C:\\User");
    expect(windowsTarExecutable({ SystemRoot: "D:\\Win" })).toBe("D:\\Win\\System32\\tar.exe");
    expect(windowsTarExecutable({})).toBe("C:\\Windows\\System32\\tar.exe");
  });

  it("follows HTTPS redirects, registers end before data, and enforces HTTPS-only, abort, and byte limits", async () => {
    const makeFakeRequest = (
      behavior: (
        req: NodeEvents.EventEmitter,
        actions: { followed: number; aborted: boolean },
      ) => void,
    ) => {
      return () => {
        const emitter = new NodeEvents.EventEmitter();
        const actions = { followed: 0, aborted: false };
        const req: ElectronClientRequest = {
          setHeader: () => {},
          followRedirect: () => {
            actions.followed += 1;
            const resEmitter = new NodeEvents.EventEmitter();
            const res: ElectronClientRequestResponse = {
              statusCode: 200,
              headers: { "content-length": "5" },
              on: (event: string, listener: (...args: any[]) => void) => {
                resEmitter.on(event, listener);
                // Simulate Electron draining small buffered responses synchronously when 'data' is attached.
                if (event === "data") {
                  resEmitter.emit("data", Buffer.from("hello"));
                  resEmitter.emit("end");
                }
                return res;
              },
            };
            queueMicrotask(() => {
              emitter.emit("response", res);
            });
          },
          abort: () => {
            actions.aborted = true;
          },
          end: () => {
            queueMicrotask(() => behavior(emitter, actions));
          },
          on: (event: string, listener: (...args: any[]) => void) => emitter.on(event, listener),
        };
        return req;
      };
    };

    const bytes = await downloadHttpsWithElectronRequest(
      makeFakeRequest((emitter) => {
        emitter.emit(
          "redirect",
          302,
          "GET",
          "https://objects.githubusercontent.com/asset.tar.gz",
          {},
        );
      }),
      "https://github.com/Rivethub/rivethub-runtime/releases/download/v0.8.20/rh.tar.gz",
      16,
    );
    expect(new TextDecoder().decode(bytes)).toBe("hello");

    await expect(
      downloadHttpsWithElectronRequest(
        makeFakeRequest((emitter) => {
          emitter.emit("redirect", 302, "GET", "http://insecure.example.test/asset.tar.gz", {});
        }),
        "https://github.com/Rivethub/rivethub-runtime/releases/download/v0.8.20/rh.tar.gz",
        16,
      ),
    ).rejects.toThrow(/non-HTTPS/u);

    await expect(
      downloadHttpsWithElectronRequest(
        makeFakeRequest((emitter) => {
          const res = new NodeEvents.EventEmitter() as NodeEvents.EventEmitter &
            ElectronClientRequestResponse;
          res.statusCode = 200;
          res.headers = {};
          emitter.emit("response", res);
          res.emit("aborted");
        }),
        "https://github.com/Rivethub/rivethub-runtime/releases/download/v0.8.20/rh.tar.gz",
        16,
      ),
    ).rejects.toThrow(/aborted/u);

    await expect(
      downloadHttpsWithElectronRequest(
        makeFakeRequest((emitter) => {
          const res = new NodeEvents.EventEmitter() as NodeEvents.EventEmitter &
            ElectronClientRequestResponse;
          res.statusCode = 200;
          res.headers = {};
          emitter.emit("response", res);
          res.emit("data", Buffer.from("123456789"));
        }),
        "https://github.com/Rivethub/rivethub-runtime/releases/download/v0.8.20/rh.tar.gz",
        4,
      ),
    ).rejects.toThrow(/exceeds the 4-byte limit/u);
  });
});
