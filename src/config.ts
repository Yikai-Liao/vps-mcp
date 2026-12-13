import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

/**
 * Runtime configuration and target allowlist authority.
 *
 * Sets TMPDIR and SQLITE_TMPDIR to <dataDir>/tmp at load time so neither SQLite nor
 * child processes touch /tmp.
 */
export interface TargetConfig {
  name: string;
  kind: "local" | "ssh";
  /** SSH host alias in ~/.ssh/config or user@host (required when kind === "ssh"). */
  sshHost?: string;
  /** Default working directory when a caller omits cwd. */
  defaultCwd: string;
  /** Maximum concurrent detached jobs allowed on this target. */
  maxJobs: number;
  /** Optional wrapper command for heavy builds (e.g. /usr/local/bin/heavy-build). */
  heavyBuildCmd?: string;
  /** Whether rclone with the configured remote is available directly on this target. */
  hasRclone?: boolean;
  /** Extra skill directories to scan on this target (in addition to defaults). */
  skillDirs?: string[];
}

export interface AppConfig {
  listenHost: string;
  listenPort: number;
  publicUrl: string;
  dataDir: string;
  tmpDir: string;
  sshControlDir: string;
  rcloneRemote: string;
  driveRoot: string;
  allowUnscopedDrive: boolean;
  rcloneIpv4Only: boolean;
  authMode: "oauth" | "none";
  adminSecret: string;
  accessTokenTtlSec: number;
  refreshTokenTtlSec: number;
  refreshGraceSec: number;
  staticClientId?: string;
  staticClientSecret?: string;
  staticClientRedirectUris: string[];
  disableDcr: boolean;
  extraRedirectOrigins: string[];
  singleToolMode: boolean;
  maxScriptTimeoutMs: number;
  maxOutputChars: number;
  paseoEndpoint: string;
  paseoHome: string;
  paseoPassword?: string;
  targets: Map<string, TargetConfig>;
}

interface TargetsFileSchema {
  targets?: Array<Partial<TargetConfig> & { name: string; kind: "local" | "ssh" }>;
}

const DEFAULT_LOCAL_TARGET: TargetConfig = {
  name: "local",
  kind: "local",
  defaultCwd: "/root/code",
  maxJobs: 16,
  heavyBuildCmd: existsSync("/usr/local/bin/heavy-build")
    ? "/usr/local/bin/heavy-build"
    : undefined,
  hasRclone: true,
};

function parseBool(v: string | undefined, fallback: boolean): boolean {
  if (v === undefined) return fallback;
  return v === "1" || v.toLowerCase() === "true";
}

function parseIntClamped(v: string | undefined, fallback: number, min: number, max: number): number {
  if (!v) return fallback;
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function validateSshHost(host: string, targetName: string): string {
  const clean = host.trim();
  if (!clean || clean.startsWith("-") || /[\s\r\n\0]/.test(clean)) {
    throw new Error(`Invalid sshHost "${host}" for target "${targetName}"`);
  }
  return clean;
}

function loadTargets(targetsPath: string): Map<string, TargetConfig> {
  const map = new Map<string, TargetConfig>();
  if (!existsSync(targetsPath)) {
    map.set(DEFAULT_LOCAL_TARGET.name, { ...DEFAULT_LOCAL_TARGET });
    return map;
  }

  const raw = JSON.parse(readFileSync(targetsPath, "utf8")) as TargetsFileSchema;
  if (!Array.isArray(raw.targets) || raw.targets.length === 0) {
    throw new Error(`targets file ${targetsPath} must contain a non-empty "targets" array`);
  }

  for (const item of raw.targets) {
    if (!item.name || !/^[a-zA-Z0-9._-]+$/.test(item.name)) {
      throw new Error(`Invalid target name: ${String(item.name)}`);
    }
    if (item.kind !== "local" && item.kind !== "ssh") {
      throw new Error(`Target ${item.name}: kind must be "local" or "ssh"`);
    }
    const sshHost = item.kind === "ssh" ? validateSshHost(item.sshHost ?? "", item.name) : undefined;
    map.set(item.name, {
      name: item.name,
      kind: item.kind,
      sshHost,
      defaultCwd: item.defaultCwd ?? (item.kind === "local" ? "/root/code" : "/root"),
      maxJobs: Math.max(1, Math.min(64, item.maxJobs ?? 16)),
      heavyBuildCmd: item.heavyBuildCmd,
      hasRclone: item.hasRclone !== undefined ? item.hasRclone : item.kind === "local" ? true : undefined,
      skillDirs: item.skillDirs,
    });
  }
  return map;
}

export function loadConfig(overrides?: Partial<AppConfig> & { targetsPath?: string }): AppConfig {
  const cwd = process.cwd();
  const dataDir = resolve(overrides?.dataDir ?? process.env.VPS_MCP_DATA_DIR ?? join(cwd, ".data"));
  const tmpDir = join(dataDir, "tmp");
  const sshControlDir = join(dataDir, "ctl");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  mkdirSync(sshControlDir, { recursive: true, mode: 0o700 });
  mkdirSync(join(dataDir, "jobs"), { recursive: true, mode: 0o700 });
  mkdirSync(join(dataDir, "outputs"), { recursive: true, mode: 0o700 });
  mkdirSync(join(dataDir, "staging"), { recursive: true, mode: 0o700 });
  mkdirSync(join(dataDir, "pi", "workflows"), { recursive: true, mode: 0o700 });

  // Ensure SQLite temp tables and all spawned tools avoid /tmp.
  process.env.TMPDIR = tmpDir;
  process.env.SQLITE_TMPDIR = tmpDir;

  const listenHost = overrides?.listenHost ?? process.env.VPS_MCP_HOST ?? "127.0.0.1";
  const listenPort =
    overrides?.listenPort ?? parseIntClamped(process.env.VPS_MCP_PORT, 8790, 1, 65535);
  const publicUrl = (
    overrides?.publicUrl ??
    process.env.VPS_MCP_PUBLIC_URL ??
    `http://${listenHost}:${listenPort}`
  ).replace(/\/+$/, "");

  const targetsPath = resolve(
    overrides?.targetsPath ?? process.env.VPS_MCP_TARGETS ?? join(cwd, "targets.json"),
  );
  const targets = overrides?.targets ?? loadTargets(targetsPath);

  const authModeRaw = overrides?.authMode ?? process.env.VPS_MCP_AUTH_MODE ?? "oauth";
  const authMode: "oauth" | "none" = authModeRaw === "none" ? "none" : "oauth";
  const adminSecret = overrides?.adminSecret ?? process.env.VPS_MCP_ADMIN_SECRET ?? "";
  if (authMode === "oauth" && adminSecret.length < 12) {
    throw new Error(
      "VPS_MCP_ADMIN_SECRET must be set (>= 12 chars) when VPS_MCP_AUTH_MODE=oauth (use VPS_MCP_AUTH_MODE=none only for local dev/tests).",
    );
  }

  const splitCsv = (v: string | undefined) =>
    (v ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

  return {
    listenHost,
    listenPort,
    publicUrl,
    dataDir,
    tmpDir,
    sshControlDir,
    rcloneRemote: overrides?.rcloneRemote ?? process.env.VPS_MCP_RCLONE_REMOTE ?? "gdrive",
    driveRoot: (overrides?.driveRoot ?? process.env.VPS_MCP_DRIVE_ROOT ?? "vps-bridge").replace(
      /^\/+|\/+$/g,
      "",
    ),
    allowUnscopedDrive:
      overrides?.allowUnscopedDrive ?? parseBool(process.env.VPS_MCP_ALLOW_UNSCOPED_DRIVE, false),
    rcloneIpv4Only:
      overrides?.rcloneIpv4Only ?? parseBool(process.env.VPS_MCP_RCLONE_IPV4, true),
    authMode,
    adminSecret,
    accessTokenTtlSec:
      overrides?.accessTokenTtlSec ??
      parseIntClamped(process.env.VPS_MCP_ACCESS_TTL_SEC, 7 * 24 * 3600, 60, 30 * 24 * 3600),
    refreshTokenTtlSec:
      overrides?.refreshTokenTtlSec ??
      parseIntClamped(process.env.VPS_MCP_REFRESH_TTL_SEC, 90 * 24 * 3600, 3600, 365 * 24 * 3600),
    refreshGraceSec:
      overrides?.refreshGraceSec ??
      parseIntClamped(process.env.VPS_MCP_REFRESH_GRACE_SEC, 30, 0, 300),
    staticClientId: overrides?.staticClientId ?? process.env.VPS_MCP_OAUTH_CLIENT_ID ?? undefined,
    staticClientSecret:
      overrides?.staticClientSecret ?? process.env.VPS_MCP_OAUTH_CLIENT_SECRET ?? undefined,
    staticClientRedirectUris:
      overrides?.staticClientRedirectUris ?? splitCsv(process.env.VPS_MCP_OAUTH_REDIRECT_URIS),
    disableDcr: overrides?.disableDcr ?? parseBool(process.env.VPS_MCP_DISABLE_DCR, false),
    extraRedirectOrigins:
      overrides?.extraRedirectOrigins ?? splitCsv(process.env.VPS_MCP_EXTRA_REDIRECT_ORIGINS),
    singleToolMode:
      overrides?.singleToolMode ?? parseBool(process.env.VPS_MCP_SINGLE_TOOL, false),
    maxScriptTimeoutMs:
      overrides?.maxScriptTimeoutMs ??
      parseIntClamped(process.env.VPS_MCP_SCRIPT_TIMEOUT_MS, 18_000, 1_000, 20_000),
    maxOutputChars:
      overrides?.maxOutputChars ??
      parseIntClamped(process.env.VPS_MCP_MAX_OUTPUT_CHARS, 24_000, 2_000, 120_000),
    paseoEndpoint: (overrides?.paseoEndpoint ?? process.env.VPS_MCP_PASEO_ENDPOINT ?? "127.0.0.1:6767").trim(),
    paseoHome: resolve(overrides?.paseoHome ?? process.env.VPS_MCP_PASEO_HOME ?? join(homedir(), ".paseo")),
    paseoPassword:
      overrides?.paseoPassword ??
      process.env.VPS_MCP_PASEO_PASSWORD ??
      process.env.PASEO_PASSWORD ??
      undefined,
    targets,
  };
}

export function sshControlSocketPath(sshControlDir: string, sshHost: string): string {
  const hash = createHash("sha256").update(sshHost).digest("hex").slice(0, 12);
  const full = join(sshControlDir, `s-${hash}`);
  // Linux AF_UNIX sun_path max is 108 bytes; OpenSSH appends up to 17 bytes atomically.
  if (Buffer.byteLength(full) + 20 >= 108) {
    throw new Error(`SSH ControlPath too long (${full}); use a shorter VPS_MCP_DATA_DIR`);
  }
  return full;
}

export function resolveTargetPath(target: TargetConfig, inputPath: string, cwd?: string): string {
  const trimmed = inputPath.trim();
  const resolveBase = (p: string): string => {
    const clean = p.trim();
    if (clean === "~") return target.kind === "local" ? homedir() : "~";
    if (clean.startsWith("~/")) {
      return target.kind === "local" ? `${homedir()}/${clean.slice(2)}` : clean;
    }
    if (isAbsolute(clean)) return clean;
    const fallback = target.defaultCwd;
    return `${fallback.replace(/\/+$/, "")}/${clean}`;
  };

  if (!trimmed) return resolveBase(cwd ?? target.defaultCwd);
  if (trimmed === "~") return target.kind === "local" ? homedir() : "~";
  if (trimmed.startsWith("~/")) {
    return target.kind === "local" ? `${homedir()}/${trimmed.slice(2)}` : trimmed;
  }
  if (isAbsolute(trimmed)) return trimmed;
  const base = resolveBase(cwd ?? target.defaultCwd);
  return `${base.replace(/\/+$/, "")}/${trimmed}`;
}
