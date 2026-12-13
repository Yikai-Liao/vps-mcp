import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { type AppConfig, resolveTargetPath, sshControlSocketPath } from "./config.ts";
import { type TransportRegistry, shellPathExpr, shellQuote } from "./transport.ts";

/**
 * Google Drive data plane backed by rclone.
 *
 * Security & operational invariants:
 * - Paths are strictly scoped under <rcloneRemote>:<driveRoot> unless allowUnscopedDrive is enabled.
 * - Staging files stay inside appConfig.dataDir/staging (never /tmp) and are removed in finally blocks.
 * - All rclone/scp child processes run with TMPDIR, setsid process-group timeout (SIGTERM -> SIGKILL),
 *   and "--" option terminators.
 */

export interface DriveEntry {
  name: string;
  remotePath: string;
  size: number;
  isDir: boolean;
  fileId: string | null;
  url: string | null;
}

export interface DriveTransferResult {
  remote: string;
  fileId: string | null;
  url: string | null;
  size: number;
  via: "direct" | "hub-relay";
}

interface RcloneLsJsonItem {
  Path: string;
  Name: string;
  Size: number;
  IsDir: boolean;
  ID?: string;
}

function driveUrlFor(id: string | undefined, isDir: boolean): string | null {
  if (!id) return null;
  return isDir
    ? `https://drive.google.com/drive/folders/${id}`
    : `https://drive.google.com/file/d/${id}/view`;
}

async function runBoundedTool(
  argv: string[],
  env: Record<string, string>,
  timeoutMs: number,
  label: string,
): Promise<string> {
  const proc = Bun.spawn(["setsid", "--", ...argv], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  const killGroup = (sig: NodeJS.Signals) => {
    try {
      process.kill(-proc.pid, sig);
    } catch {
      try {
        proc.kill(sig);
      } catch {}
    }
  };
  const timer = setTimeout(() => {
    timedOut = true;
    killGroup("SIGTERM");
    setTimeout(() => killGroup("SIGKILL"), 800).unref?.();
  }, timeoutMs);

  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);

  if (timedOut) {
    throw new Error(`${label} timed out after ${timeoutMs}ms (use spawn for very large transfers)`);
  }
  if (code !== 0) {
    throw new Error(`${label} failed (exit ${code}): ${stderr.trim() || stdout.trim()}`);
  }
  return stdout;
}

export class DriveDataPlane {
  private readonly appConfig: AppConfig;
  private readonly transports: TransportRegistry;

  constructor(appConfig: AppConfig, transports: TransportRegistry) {
    this.appConfig = appConfig;
    this.transports = transports;
  }

  private localEnv(): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) env[k] = v;
    }
    env.TMPDIR = this.appConfig.tmpDir;
    env.SQLITE_TMPDIR = this.appConfig.tmpDir;
    return env;
  }

  resolveRemote(inputPath = ""): string {
    const trimmed = inputPath.trim();
    const prefix = `${this.appConfig.rcloneRemote}:`;
    const root = this.appConfig.driveRoot;

    if (trimmed.startsWith(prefix)) {
      if (!this.appConfig.allowUnscopedDrive) {
        throw new Error(
          `Direct remote prefix "${prefix}" is disabled; pass a relative path under "${root}" (or set VPS_MCP_ALLOW_UNSCOPED_DRIVE=true)`,
        );
      }
      const rest = trimmed.slice(prefix.length).replace(/^\/+/, "");
      const norm = posix.normalize(rest || ".");
      if (norm === ".." || norm.startsWith("../")) {
        throw new Error(`Invalid Drive path "${inputPath}"`);
      }
      return norm === "." ? prefix : `${prefix}${norm}`;
    }

    if (trimmed.includes(":")) {
      throw new Error(`Invalid Drive path "${inputPath}": remote prefixes are not allowed`);
    }
    const cleanRel = trimmed.replace(/^\/+/, "");
    const norm = posix.normalize(cleanRel || ".");
    if (norm === ".." || norm.startsWith("../")) {
      throw new Error(`Invalid relative Drive path "${inputPath}"`);
    }
    return norm === "." ? `${prefix}${root}` : `${prefix}${root}/${norm}`;
  }

  private async runLocalRclone(args: string[], timeoutMs = 15_000): Promise<string> {
    const netFlags = [
      ...(this.appConfig.rcloneIpv4Only ? ["--bind", "0.0.0.0"] : []),
      "--contimeout",
      "5s",
      "--timeout",
      "10s",
      "--retries",
      "1",
      "--low-level-retries",
      "2",
    ];
    return runBoundedTool(["rclone", ...netFlags, ...args], this.localEnv(), timeoutMs, "rclone");
  }

  async ls(remotePath = ""): Promise<DriveEntry[]> {
    const target = this.resolveRemote(remotePath);
    let raw: string;
    try {
      raw = await this.runLocalRclone(["lsjson", "--no-modtime", "--", target]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Treat an uninitialized bridge root as an empty directory rather than a hard failure.
      if (!remotePath.trim() && (msg.includes("directory not found") || msg.includes("exit 3"))) {
        return [];
      }
      throw err;
    }
    const items = JSON.parse(raw || "[]") as RcloneLsJsonItem[];
    return items.map((it) => ({
      name: it.Name,
      remotePath: `${target.replace(/\/+$/, "")}/${it.Path}`,
      size: it.Size,
      isDir: it.IsDir,
      fileId: it.ID ?? null,
      url: driveUrlFor(it.ID, it.IsDir),
    }));
  }

  async readText(remotePath: string, opts?: { maxBytes?: number }): Promise<string> {
    const target = this.resolveRemote(remotePath);
    const maxBytes = Math.max(256, Math.min(128_000, Math.floor(opts?.maxBytes ?? 32_768)));
    return this.runLocalRclone(["cat", "--count", String(maxBytes), "--", target]);
  }

  private async statRemoteFile(remote: string): Promise<{ fileId: string | null; url: string | null; size: number }> {
    try {
      const raw = await this.runLocalRclone(["lsjson", "--stat", "--no-modtime", "--", remote], 10_000);
      const item = JSON.parse(raw) as RcloneLsJsonItem;
      return {
        fileId: item.ID ?? null,
        url: driveUrlFor(item.ID, Boolean(item.IsDir)),
        size: item.Size ?? 0,
      };
    } catch {
      return { fileId: null, url: null, size: 0 };
    }
  }

  private scpBaseArgs(sshHost: string): string[] {
    const ctl = sshControlSocketPath(this.appConfig.sshControlDir, sshHost);
    return [
      "scp",
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=8",
      "-o",
      "ServerAliveInterval=15",
      "-o",
      `ControlPath=${ctl}`,
      "--",
    ];
  }

  async push(targetName: string, localPath: string, remotePath: string): Promise<DriveTransferResult> {
    const transport = this.transports.get(targetName);
    const fullLocal = resolveTargetPath(transport.config, localPath);
    const remote = this.resolveRemote(remotePath);

    if (transport.config.kind === "local") {
      await this.runLocalRclone(["copyto", "--", fullLocal, remote], 18_000);
      const meta = await this.statRemoteFile(remote);
      return { remote, ...meta, via: "direct" };
    }

    if (transport.config.hasRclone) {
      const res = await transport.exec(
        `rclone copyto -- ${shellPathExpr(fullLocal)} ${shellQuote(remote)}`,
        { timeoutSec: 18 },
      );
      if (res.exitCode !== 0) {
        throw new Error(`Remote rclone push failed on ${targetName}: ${res.stderr || res.stdout}`);
      }
      const meta = await this.statRemoteFile(remote);
      return { remote, ...meta, via: "direct" };
    }

    const stagePath = join(this.appConfig.dataDir, "staging", `push-${randomUUID()}`);
    try {
      const sshHost = transport.config.sshHost!;
      await runBoundedTool(
        [...this.scpBaseArgs(sshHost), `${sshHost}:${fullLocal}`, stagePath],
        this.localEnv(),
        18_000,
        `scp pull from ${targetName}`,
      );
      await this.runLocalRclone(["copyto", "--", stagePath, remote], 18_000);
      const meta = await this.statRemoteFile(remote);
      return { remote, ...meta, via: "hub-relay" };
    } finally {
      rmSync(stagePath, { force: true });
    }
  }

  async pull(targetName: string, remotePath: string, localPath: string): Promise<{ remote: string; localPath: string; via: "direct" | "hub-relay" }> {
    const transport = this.transports.get(targetName);
    const fullLocal = resolveTargetPath(transport.config, localPath);
    const remote = this.resolveRemote(remotePath);

    if (transport.config.kind === "local") {
      await this.runLocalRclone(["copyto", "--", remote, fullLocal], 18_000);
      return { remote, localPath: fullLocal, via: "direct" };
    }

    if (transport.config.hasRclone) {
      const res = await transport.exec(
        `rclone copyto -- ${shellQuote(remote)} ${shellPathExpr(fullLocal)}`,
        { timeoutSec: 18 },
      );
      if (res.exitCode !== 0) {
        throw new Error(`Remote rclone pull failed on ${targetName}: ${res.stderr || res.stdout}`);
      }
      return { remote, localPath: fullLocal, via: "direct" };
    }

    const stagePath = join(this.appConfig.dataDir, "staging", `pull-${randomUUID()}`);
    try {
      await this.runLocalRclone(["copyto", "--", remote, stagePath], 18_000);
      const sshHost = transport.config.sshHost!;
      const mkRes = await transport.exec(
        `p=${shellPathExpr(fullLocal)}; mkdir -p -- "$(dirname -- "$p")"`,
        { timeoutSec: 8 },
      );
      if (mkRes.exitCode !== 0) {
        throw new Error(`Remote mkdir failed on ${targetName}: ${mkRes.stderr || mkRes.stdout}`);
      }
      await runBoundedTool(
        [...this.scpBaseArgs(sshHost), stagePath, `${sshHost}:${fullLocal}`],
        this.localEnv(),
        18_000,
        `scp push to ${targetName}`,
      );
      return { remote, localPath: fullLocal, via: "hub-relay" };
    } finally {
      rmSync(stagePath, { force: true });
    }
  }

  async publishManifest(
    runId: string,
    payload: Record<string, unknown>,
  ): Promise<DriveTransferResult> {
    if (!runId || !/^[a-zA-Z0-9._-]+$/.test(runId)) {
      throw new Error(`Invalid runId "${runId}"`);
    }
    const stagePath = join(this.appConfig.dataDir, "staging", `manifest-${randomUUID()}.json`);
    const remote = this.resolveRemote(`${runId}/manifest.json`);
    try {
      writeFileSync(
        stagePath,
        JSON.stringify({ runId, publishedAt: new Date().toISOString(), ...payload }, null, 2) + "\n",
        "utf8",
      );
      await this.runLocalRclone(["copyto", "--", stagePath, remote], 15_000);
      const meta = await this.statRemoteFile(remote);
      return { remote, ...meta, via: "direct" };
    } finally {
      rmSync(stagePath, { force: true });
    }
  }
}
