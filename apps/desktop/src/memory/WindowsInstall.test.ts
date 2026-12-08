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
  downloadHttpsBytes,
  downloadHttpsWithElectronRequest,
  type ElectronClientRequest,
  type ElectronClientRequestResponse,
  installWindowsRh,
  isWindowsInstallRollbackError,
  joinWindowsPath,
  loginWithWindowsWebRecovery,
  RH_EXIT_NO_WEB_APP,
  selectWindowsRelease,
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

describe("WindowsInstall", () => {
  it("selects the first non-draft release containing the Windows x64 archive and SHA256SUMS", () => {
    const selected = selectWindowsRelease([
      {
        tag_name: "v0.8.21",
        draft: true,
        assets: [
          {
            name: "rh-0.8.21-x86_64-pc-windows-msvc.tar.gz",
            browser_download_url: "https://example.test/draft.tar.gz",
          },
          { name: "SHA256SUMS", browser_download_url: "https://example.test/draft.sums" },
        ],
      },
      {
        tag_name: "v0.8.20",
        draft: false,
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

  it("refuses HTTP downloads and HTTPS-to-HTTP redirects", async () => {
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url === "https://example.test/redirect") {
        return new Response(null, {
          status: 302,
          headers: { location: "http://example.test/downgrade" },
        });
      }
      return new Response("ok", { status: 200 });
    };
    await expect(downloadHttpsBytes("http://example.test/file", 1024, fakeFetch)).rejects.toThrow(
      /non-HTTPS/u,
    );
    await expect(
      downloadHttpsBytes("https://example.test/redirect", 1024, fakeFetch),
    ).rejects.toThrow(/non-HTTPS/u);
  });

  it("downloads, verifies, unpacks rh.exe and rivethub-migrate.exe, and starts the local node", async () => {
    const work = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-win-install-"));
    tempDirs.push(work);
    const src = NodePath.join(work, "src");
    await NodeFSP.mkdir(src, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(src, "rh.exe"), "fake-rh-exe");
    await NodeFSP.writeFile(NodePath.join(src, "rivethub-migrate.exe"), "fake-migrate-exe");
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

    const releasePayload = {
      tag_name: "v0.8.20",
      draft: false,
      assets: [
        { name: assetName, browser_download_url: `https://example.test/${assetName}` },
        { name: "SHA256SUMS", browser_download_url: "https://example.test/SHA256SUMS" },
      ],
    };

    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/releases/latest")) {
        return new Response(JSON.stringify(releasePayload), { status: 200 });
      }
      if (url.endsWith("/SHA256SUMS")) {
        return new Response(`${hash}  ${assetName}\n`, { status: 200 });
      }
      if (url.endsWith(`/${assetName}`)) {
        return new Response(archiveBytes, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const calls: Array<{ file: string; args: readonly string[]; cwd?: string }> = [];
    const logs: string[] = [];
    const rhPath = await installWindowsRh({
      home: NodePath.join(work, "home"),
      env: { SystemRoot: "C:\\Windows" },
      installDir,
      tarExecutable: "tar",
      write: (line) => logs.push(line),
      fetchFn: fakeFetch,
      execFileFn: async (file, args, options) => {
        calls.push({ file, args, ...(options.cwd ? { cwd: options.cwd } : {}) });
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
    expect(calls.slice(1)).toEqual([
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
    const work = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-win-rollback-"));
    tempDirs.push(work);
    const src = NodePath.join(work, "src");
    await NodeFSP.mkdir(src, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(src, "rh.exe"), "new-rh-exe");
    await NodeFSP.writeFile(NodePath.join(src, "rivethub-migrate.exe"), "new-migrate-exe");
    const assetName = "rh-0.8.20-x86_64-pc-windows-msvc.tar.gz";
    const archivePath = NodePath.join(work, assetName);
    await execFileAsync("tar", ["-czf", archivePath, "-C", src, "rh.exe", "rivethub-migrate.exe"]);
    const archiveBytes = await NodeFSP.readFile(archivePath);
    const hash = NodeCrypto.createHash("sha256").update(archiveBytes).digest("hex");
    const installDir = NodePath.join(work, "home", ".local", "bin");
    await NodeFSP.mkdir(installDir, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(installDir, "rh.exe"), "old-rh-exe");
    await NodeFSP.writeFile(NodePath.join(installDir, "rivethub-migrate.exe"), "old-migrate-exe");

    const releasePayload = {
      tag_name: "v0.8.20",
      draft: false,
      assets: [
        { name: assetName, browser_download_url: `https://example.test/${assetName}` },
        { name: "SHA256SUMS", browser_download_url: "https://example.test/SHA256SUMS" },
      ],
    };
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/releases/latest"))
        return new Response(JSON.stringify(releasePayload), { status: 200 });
      if (url.endsWith("/SHA256SUMS"))
        return new Response(`${hash}  ${assetName}\n`, { status: 200 });
      if (url.endsWith(`/${assetName}`)) return new Response(archiveBytes, { status: 200 });
      return new Response("not found", { status: 404 });
    };

    await expect(
      installWindowsRh({
        home: NodePath.join(work, "home"),
        env: { SystemRoot: "C:\\Windows" },
        installDir,
        tarExecutable: "tar",
        write: () => {},
        fetchFn: fakeFetch,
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
    const work = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-win-rollback-fail-"));
    tempDirs.push(work);
    const src = NodePath.join(work, "src");
    await NodeFSP.mkdir(src, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(src, "rh.exe"), "new-rh-exe");
    await NodeFSP.writeFile(NodePath.join(src, "rivethub-migrate.exe"), "new-migrate-exe");
    const assetName = "rh-0.8.20-x86_64-pc-windows-msvc.tar.gz";
    const archivePath = NodePath.join(work, assetName);
    await execFileAsync("tar", ["-czf", archivePath, "-C", src, "rh.exe", "rivethub-migrate.exe"]);
    const archiveBytes = await NodeFSP.readFile(archivePath);
    const hash = NodeCrypto.createHash("sha256").update(archiveBytes).digest("hex");
    const installDir = NodePath.join(work, "home", ".local", "bin");
    await NodeFSP.mkdir(installDir, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(installDir, "rh.exe"), "old-rh-exe");
    await NodeFSP.writeFile(NodePath.join(installDir, "rivethub-migrate.exe"), "old-migrate-exe");

    const releasePayload = {
      tag_name: "v0.8.20",
      draft: false,
      assets: [
        { name: assetName, browser_download_url: `https://example.test/${assetName}` },
        { name: "SHA256SUMS", browser_download_url: "https://example.test/SHA256SUMS" },
      ],
    };
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/releases/latest"))
        return new Response(JSON.stringify(releasePayload), { status: 200 });
      if (url.endsWith("/SHA256SUMS"))
        return new Response(`${hash}  ${assetName}\n`, { status: 200 });
      if (url.endsWith(`/${assetName}`)) return new Response(archiveBytes, { status: 200 });
      return new Response("not found", { status: 404 });
    };

    const thrown = await installWindowsRh({
      home: NodePath.join(work, "home"),
      env: { SystemRoot: "C:\\Windows" },
      installDir,
      tarExecutable: "tar",
      write: () => {},
      fetchFn: fakeFetch,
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
  });

  it("parses and re-quotes Windows PATH entries and resolves System32 tar.exe", () => {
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
    expect(windowsTarExecutable({ SystemRoot: "D:\\Win" })).toBe("D:\\Win\\System32\\tar.exe");
    expect(windowsTarExecutable({})).toBe("C:\\Windows\\System32\\tar.exe");
  });

  it("follows HTTPS redirects and enforces HTTPS-only and byte limits with Electron net.request", async () => {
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
            const res = new NodeEvents.EventEmitter() as NodeEvents.EventEmitter &
              ElectronClientRequestResponse;
            res.statusCode = 200;
            res.headers = { "content-length": "5" };
            queueMicrotask(() => {
              emitter.emit("response", res);
              res.emit("data", Buffer.from("hello"));
              res.emit("end");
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
          res.emit("data", Buffer.from("123456789"));
        }),
        "https://github.com/Rivethub/rivethub-runtime/releases/download/v0.8.20/rh.tar.gz",
        4,
      ),
    ).rejects.toThrow(/exceeds the 4-byte limit/u);
  });
});
