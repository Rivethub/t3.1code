// @effect-diagnostics nodeBuiltinImport:off -- This Electron adapter downloads and unpacks the native Windows rh binaries.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const REPO = "Rivethub/rivethub-runtime";
const WINDOWS_TARGET = "x86_64-pc-windows-msvc";
const MAX_METADATA_BYTES = 2 * 1024 * 1024;
const MAX_SUMS_BYTES = 64 * 1024;
const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const REQUIRED_BINARIES = ["rivethub-migrate.exe", "rh.exe"] as const;

interface GithubAsset {
  name: string;
  browser_download_url: string;
}

interface GithubRelease {
  tag_name: string;
  draft?: boolean;
  assets?: GithubAsset[];
}

export interface WindowsReleaseAssets {
  version: string;
  assetName: string;
  archiveUrl: string;
  sumsUrl: string;
}

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number; maxBuffer?: number },
) => Promise<{ stdout: string; stderr: string }>;

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export type DownloadBytesFn = (
  url: string,
  maxBytes: number,
  headers?: Record<string, string>,
) => Promise<Uint8Array>;

export interface ElectronClientRequestResponse {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  on(event: "data", listener: (chunk: Buffer) => void): unknown;
  on(event: "end", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
}

export interface ElectronClientRequest {
  setHeader(name: string, value: string): void;
  followRedirect(): void;
  abort(): void;
  end(): void;
  on(
    event: "redirect",
    listener: (
      statusCode: number,
      method: string,
      redirectUrl: string,
      responseHeaders: Record<string, string | string[]>,
    ) => void,
  ): unknown;
  on(event: "response", listener: (response: ElectronClientRequestResponse) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
}

export type ElectronRequestFn = (options: {
  method: "GET";
  url: string;
  redirect: "manual";
}) => ElectronClientRequest;

const ROLLBACK_ERROR_TAG = Symbol("WindowsInstallRollbackError");

export function isWindowsInstallRollbackError(error: unknown): error is Error {
  return (
    error instanceof Error &&
    (error as Error & { [ROLLBACK_ERROR_TAG]?: boolean })[ROLLBACK_ERROR_TAG] === true
  );
}

function createRollbackError(message: string, cause: unknown): Error {
  return Object.assign(new Error(message, { cause }), {
    name: "WindowsInstallRollbackError",
    [ROLLBACK_ERROR_TAG]: true,
  });
}

export interface InstallWindowsRhOptions {
  home: string;
  env: NodeJS.ProcessEnv;
  write: (line: string) => void;
  fetchFn?: FetchFn;
  downloadBytesFn?: DownloadBytesFn;
  execFileFn?: ExecFileFn;
  renameFn?: typeof NodeFSP.rename;
  installDir?: string;
  tarExecutable?: string;
}

export const RH_EXIT_NO_WEB_APP = 12;

export function splitWindowsPath(rawPath: string): string[] {
  const entries: string[] = [];
  let current = "";
  let inQuotes = false;
  for (const ch of rawPath) {
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (ch === ";" && !inQuotes) {
      const trimmed = current.trim();
      if (trimmed) entries.push(trimmed);
      current = "";
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail) entries.push(tail);
  return entries;
}

export function joinWindowsPath(entries: readonly string[]): string {
  return entries.map((entry) => (entry.includes(";") ? `"${entry}"` : entry)).join(";");
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isNoWebAppError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; stderr?: unknown; message?: unknown };
  if (candidate.code === RH_EXIT_NO_WEB_APP) return true;
  const text = `${typeof candidate.stderr === "string" ? candidate.stderr : ""}\n${typeof candidate.message === "string" ? candidate.message : ""}`;
  return /no web app installed/iu.test(text);
}

export async function loginWithWindowsWebRecovery(
  rh: string,
  run: (binary: string, args: readonly string[], timeout?: number) => Promise<string>,
): Promise<string> {
  try {
    return await run(rh, ["open", "--no-browser"]);
  } catch (error) {
    if (!isNoWebAppError(error)) {
      throw new Error(
        "RivetHub could not create a sign-in link. Run rh status and check local authentication.",
        { cause: error },
      );
    }
  }
  try {
    await run(rh, ["update", "--web-only"], 120_000);
  } catch (updateError) {
    throw new Error(
      "RivetHub could not install the web app. Check your network connection or run rh update --web-only.",
      { cause: updateError },
    );
  }
  try {
    return await run(rh, ["open", "--no-browser"]);
  } catch (retryError) {
    throw new Error(
      "RivetHub could not create a sign-in link. Run rh status and check local authentication.",
      { cause: retryError },
    );
  }
}

export function windowsTarExecutable(env: NodeJS.ProcessEnv): string {
  const root = env.SystemRoot ?? env.SYSTEMROOT ?? env.windir ?? "C:\\Windows";
  return NodePath.win32.join(root, "System32", "tar.exe");
}

export function selectWindowsRelease(releases: readonly GithubRelease[]): WindowsReleaseAssets {
  for (const release of releases) {
    if (release.draft) continue;
    const version = release.tag_name.replace(/^v/u, "");
    if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(version)) continue;
    const assetName = `rh-${version}-${WINDOWS_TARGET}.tar.gz`;
    const assets = release.assets ?? [];
    const archives = assets.filter((asset) => asset.name === assetName);
    const sums = assets.filter((asset) => asset.name === "SHA256SUMS");
    if (archives.length === 1 && sums.length === 1) {
      return {
        version,
        assetName,
        archiveUrl: archives[0]!.browser_download_url,
        sumsUrl: sums[0]!.browser_download_url,
      };
    }
  }
  throw new Error(`No published ${REPO} release includes ${WINDOWS_TARGET}.`);
}

export function verifyArchiveSha256(
  archiveBytes: Uint8Array,
  sumsText: string,
  assetName: string,
): string {
  const matches: string[] = [];
  for (const rawLine of sumsText.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parsed = /^([0-9a-fA-F]{64})\s+\*?(.+)$/u.exec(line);
    if (!parsed) continue;
    const [, hash, name] = parsed;
    if (name === assetName) matches.push(hash!.toLowerCase());
  }
  if (matches.length === 0) {
    throw new Error(`SHA256SUMS has no entry for ${assetName}.`);
  }
  if (matches.length > 1) {
    throw new Error(`SHA256SUMS lists ${assetName} more than once.`);
  }
  const actual = NodeCrypto.createHash("sha256").update(archiveBytes).digest("hex");
  if (actual !== matches[0]) {
    throw new Error(`SHA-256 mismatch for ${assetName}: expected ${matches[0]}, got ${actual}.`);
  }
  return actual;
}

export async function downloadHttpsBytes(
  initialUrl: string,
  maxBytes: number,
  fetchFn: FetchFn = fetch,
  headers?: Record<string, string>,
): Promise<Uint8Array> {
  let url = initialUrl;
  let response: Response | undefined;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const parsed = URL.parse(url);
    if (!parsed || parsed.protocol !== "https:") {
      throw new Error(`Refusing non-HTTPS download URL: ${url}`);
    }
    response = await fetchFn(url, {
      redirect: "manual",
      headers: { "user-agent": "t3code-memory-installer", ...headers },
      signal: AbortSignal.timeout(120_000),
    });
    const location = response.headers.get("location");
    if (!REDIRECTS.has(response.status) || location === null) break;
    await response.body?.cancel().catch(() => {});
    if (hop === MAX_REDIRECTS) {
      throw new Error(`Too many redirects downloading ${initialUrl}`);
    }
    url = new URL(location, url).href;
  }
  if (!response || !response.ok) {
    throw new Error(`Download failed (${response?.status ?? "no response"}) for ${url}`);
  }
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Response for ${url} exceeds the ${maxBytes}-byte limit.`);
  }
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      throw new Error(`Response for ${url} exceeds the ${maxBytes}-byte limit.`);
    }
    return bytes;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Response for ${url} exceeds the ${maxBytes}-byte limit.`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

export function downloadHttpsWithElectronRequest(
  requestFn: ElectronRequestFn,
  initialUrl: string,
  maxBytes: number,
  headers?: Record<string, string>,
): Promise<Uint8Array> {
  const initialParsed = URL.parse(initialUrl);
  if (!initialParsed || initialParsed.protocol !== "https:") {
    return Promise.reject(new Error(`Refusing non-HTTPS download URL: ${initialUrl}`));
  }
  return new Promise<Uint8Array>((resolve, reject) => {
    let settled = false;
    let hops = 0;
    let currentUrl = initialUrl;
    const req = requestFn({ method: "GET", url: initialUrl, redirect: "manual" });
    const timeoutSignal = AbortSignal.timeout(120_000);
    const onTimeout = () => {
      fail(new Error(`Timed out downloading ${currentUrl}`));
    };
    timeoutSignal.addEventListener("abort", onTimeout, { once: true });

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      timeoutSignal.removeEventListener("abort", onTimeout);
      try {
        req.abort();
      } catch {}
      reject(error);
    };

    const succeed = (bytes: Uint8Array) => {
      if (settled) return;
      settled = true;
      timeoutSignal.removeEventListener("abort", onTimeout);
      resolve(bytes);
    };

    req.setHeader("user-agent", "t3code-memory-installer");
    if (headers) {
      for (const [key, value] of Object.entries(headers)) {
        req.setHeader(key, value);
      }
    }

    req.on("redirect", (_statusCode, _method, redirectUrl) => {
      if (settled) return;
      let resolved: URL;
      try {
        resolved = new URL(redirectUrl, currentUrl);
      } catch {
        fail(new Error(`Invalid redirect URL: ${redirectUrl}`));
        return;
      }
      if (resolved.protocol !== "https:") {
        fail(new Error(`Refusing non-HTTPS download URL: ${resolved.href}`));
        return;
      }
      if (hops >= MAX_REDIRECTS) {
        fail(new Error(`Too many redirects downloading ${initialUrl}`));
        return;
      }
      hops += 1;
      currentUrl = resolved.href;
      req.followRedirect();
    });

    req.on("response", (response) => {
      if (settled) return;
      if (response.statusCode < 200 || response.statusCode >= 300) {
        fail(new Error(`Download failed (${response.statusCode}) for ${currentUrl}`));
        return;
      }
      const rawLength = response.headers["content-length"];
      const declared = Number(Array.isArray(rawLength) ? rawLength[0] : (rawLength ?? "0"));
      if (Number.isFinite(declared) && declared > maxBytes) {
        fail(new Error(`Response for ${currentUrl} exceeds the ${maxBytes}-byte limit.`));
        return;
      }
      const chunks: Uint8Array[] = [];
      let total = 0;
      response.on("data", (chunk) => {
        if (settled) return;
        total += chunk.byteLength;
        if (total > maxBytes) {
          fail(new Error(`Response for ${currentUrl} exceeds the ${maxBytes}-byte limit.`));
          return;
        }
        chunks.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      });
      response.on("end", () => {
        if (settled) return;
        const combined = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          combined.set(chunk, offset);
          offset += chunk.byteLength;
        }
        succeed(combined);
      });
      response.on("error", (error) => fail(error));
    });

    req.on("error", (error) => fail(error));
    req.end();
  });
}

async function fetchLatestWindowsRelease(
  downloadBytes: DownloadBytesFn,
): Promise<WindowsReleaseAssets> {
  const headers = { accept: "application/vnd.github+json" };
  try {
    const latestBytes = await downloadBytes(
      `https://api.github.com/repos/${REPO}/releases/latest`,
      MAX_METADATA_BYTES,
      headers,
    );
    const latest = JSON.parse(new TextDecoder().decode(latestBytes)) as GithubRelease;
    return selectWindowsRelease([latest]);
  } catch {
    const listBytes = await downloadBytes(
      `https://api.github.com/repos/${REPO}/releases?per_page=20`,
      MAX_METADATA_BYTES,
      headers,
    );
    const releases = JSON.parse(new TextDecoder().decode(listBytes)) as GithubRelease[];
    return selectWindowsRelease(releases);
  }
}

export async function installWindowsRh({
  home,
  env,
  write,
  fetchFn = fetch,
  downloadBytesFn = (url, maxBytes, headers) => downloadHttpsBytes(url, maxBytes, fetchFn, headers),
  execFileFn = NodeUtil.promisify(NodeChildProcess.execFile),
  renameFn = NodeFSP.rename,
  installDir,
  tarExecutable = windowsTarExecutable(env),
}: InstallWindowsRhOptions): Promise<string> {
  const targetDir = installDir ?? NodePath.join(home, ".local", "bin");
  write("Looking up the latest Windows RivetHub release...\n");
  const release = await fetchLatestWindowsRelease(downloadBytesFn);
  write(`Downloading ${release.assetName}...\n`);
  const [sumsBytes, archiveBytes] = await Promise.all([
    downloadBytesFn(release.sumsUrl, MAX_SUMS_BYTES),
    downloadBytesFn(release.archiveUrl, MAX_ARCHIVE_BYTES),
  ]);
  write("Verifying SHA-256 checksum...\n");
  verifyArchiveSha256(archiveBytes, new TextDecoder().decode(sumsBytes), release.assetName);

  const stage = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "rivethub-install-"));
  const stagedDest: string[] = [];
  try {
    const archivePath = NodePath.join(stage, release.assetName);
    const extractDir = NodePath.join(stage, "extract");
    await NodeFSP.mkdir(extractDir, { recursive: true });
    await NodeFSP.writeFile(archivePath, archiveBytes);
    write("Unpacking rh.exe and rivethub-migrate.exe...\n");
    await execFileFn(
      tarExecutable,
      ["-xzf", release.assetName, "-C", "extract", ...REQUIRED_BINARIES],
      {
        cwd: stage,
        env,
        timeout: 60_000,
        maxBuffer: 1024 * 1024,
      },
    );
    await NodeFSP.mkdir(targetDir, { recursive: true });
    const nonce = NodeCrypto.randomBytes(6).toString("hex");
    const pairs: Array<{ tmp: string; dest: string }> = [];
    for (const binary of REQUIRED_BINARIES) {
      const source = NodePath.join(extractDir, binary);
      const info = await NodeFSP.lstat(source);
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new Error(`${binary} in ${release.assetName} is not a regular file.`);
      }
      const tmp = NodePath.join(targetDir, `.${binary}.${nonce}.tmp`);
      await NodeFSP.copyFile(source, tmp);
      stagedDest.push(tmp);
      pairs.push({ tmp, dest: NodePath.join(targetDir, binary) });
    }
    // Publish rivethub-migrate.exe before rh.exe and restore the previous migrator if rh.exe fails to publish.
    const [migratePair, rhPair] = pairs;
    const migrateBackup = NodePath.join(targetDir, `.rivethub-migrate.exe.${nonce}.bak`);
    let hadPreviousMigrate = false;
    try {
      await NodeFSP.copyFile(migratePair!.dest, migrateBackup);
      hadPreviousMigrate = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    try {
      await renameFn(migratePair!.tmp, migratePair!.dest);
    } catch (migrateError) {
      if (hadPreviousMigrate) stagedDest.push(migrateBackup);
      throw migrateError;
    }
    try {
      await renameFn(rhPair!.tmp, rhPair!.dest);
      if (hadPreviousMigrate) stagedDest.push(migrateBackup);
    } catch (publishError) {
      if (hadPreviousMigrate) {
        try {
          await renameFn(migrateBackup, migratePair!.dest);
        } catch (rollbackError) {
          throw createRollbackError(
            `Failed to publish rh.exe (${formatError(publishError)}) and failed to restore rivethub-migrate.exe (${formatError(rollbackError)}); previous migrator backup kept at ${migrateBackup}.`,
            rollbackError,
          );
        }
      } else {
        try {
          await NodeFSP.rm(migratePair!.dest, { force: true });
        } catch (rollbackError) {
          throw createRollbackError(
            `Failed to publish rh.exe (${formatError(publishError)}) and failed to remove staged rivethub-migrate.exe (${formatError(rollbackError)}).`,
            rollbackError,
          );
        }
      }
      throw publishError;
    }
  } finally {
    await Promise.all(stagedDest.map((file) => NodeFSP.rm(file, { force: true }).catch(() => {})));
    await NodeFSP.rm(stage, { recursive: true, force: true }).catch((cleanupError: unknown) => {
      write(
        `Warning: could not remove temporary staging directory ${stage}: ${formatError(cleanupError)}\n`,
      );
    });
  }

  const rhPath = NodePath.join(targetDir, "rh.exe");
  write(`Installed rh ${release.version} to ${targetDir}\n`);
  write("Starting local RivetHub node...\n");
  const started = await execFileFn(rhPath, ["local", "--ensure", "--wait", "30"], {
    env,
    timeout: 45_000,
    maxBuffer: 256 * 1024,
  });
  if (started.stdout) write(started.stdout);
  write("Installing the RivetHub web app...\n");
  const web = await execFileFn(rhPath, ["update", "--web-only"], {
    env,
    timeout: 120_000,
    maxBuffer: 256 * 1024,
  });
  if (web.stdout) write(web.stdout);
  return rhPath;
}
