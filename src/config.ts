import { createHash, timingSafeEqual, X509Certificate } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
export interface PeerConfig {
  readonly id: string; readonly endpoints?: readonly string[];
  readonly localSocket?: string; readonly token?: string;
  readonly sshHosts?: readonly string[]; readonly remoteSocket?: string;
  readonly defaultCwd?: string; readonly heavyBuildCmd?: string;
  readonly tier?: "trusted" | "shared"; readonly hostname?: string;
}
export interface MemoryConfig {
  url: string; ca: string; token: string; passphrase?: string;
}
function loadMemory(path: string, oauth: boolean, admin: string): MemoryConfig {
  try {
    if (!isAbsolute(path)) throw Error();
    const file = lstatSync(path);
    if (!file.isFile() || (file.mode & 0o7777) !== 0o600) throw Error();
    const { url, caFile, token, passphrase } = JSON.parse(readFileSync(path, "utf8"));
    const u = new URL(url);
    if (u.protocol !== "https:" || url !== u.origin + "/mcp" || !isAbsolute(caFile) ||
      typeof token !== "string" || !/^\S{40,}$/.test(token) || token === admin) throw Error();
    if (oauth || passphrase !== undefined) {
      if (typeof passphrase !== "string" || !/^\S{32,}$/.test(passphrase) ||
        passphrase === token || passphrase === admin) throw Error();
    }
    const ca = readFileSync(caFile, "utf8");
    if (!new X509Certificate(ca).ca) throw Error();
    return { url, ca, token, passphrase: oauth ? passphrase : undefined };
  } catch { throw Error("Invalid VPS_MCP_MEMORY_FILE or CA"); }
}
export interface AppConfig {
  readonly memory?: MemoryConfig;
  readonly host: string; readonly mcpHosts: readonly string[]; readonly port: number;
  readonly fleetHost: string; readonly fleetPort: number;
  readonly llmGuardHosts: readonly string[]; readonly llmGuardPort: number;
  readonly publicUrl: string; readonly dataDir: string; readonly localAgentSocket: string;
  readonly defaultCwd: string; readonly heavyBuildCmd: string; readonly maxJobs: number;
  readonly authMode: "oauth" | "none"; readonly adminSecret: string;
  readonly extraRedirectOrigins: readonly string[]; readonly paseoEndpoint: string;
  readonly cliproxyEndpoint: string; readonly cliproxyMgmtSecret: string;
  readonly cliproxyApiKey?: string; readonly maxOutputChars: number;
  readonly localNodeId?: string; readonly localAliases?: readonly string[];
  readonly defaultTimeoutMs?: number; readonly maxTimeoutMs?: number;
  readonly accessTokenTtlSec?: number; readonly refreshTokenTtlSec?: number;
  readonly refreshGraceSec?: number; readonly peersFile?: string;
  readonly recipesFile?: string;
  readonly peers?: readonly PeerConfig[]; readonly replicaUrls?: readonly string[];
}
const splitCsv = (raw?: string): string[] =>
  (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean);
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const dataDir = env.VPS_MCP_DATA_DIR?.trim() || "/opt/vps-mcp/data";
  const authMode = env.VPS_MCP_AUTH_MODE === "none" ? "none" : "oauth";
  const adminSecret = env.VPS_MCP_ADMIN_SECRET?.trim() ?? "";
  if (authMode === "oauth" && adminSecret.length < 12) {
    throw new Error("VPS_MCP_ADMIN_SECRET (>=12 chars) is required when authMode=oauth");
  }
  const meshHosts = splitCsv(env.VPS_MCP_MESH_HOST);
  const peersFile = env.VPS_MCP_PEERS_FILE?.trim() || undefined;
  let peers: PeerConfig[] = [];
  if (peersFile) {
    try { peers = JSON.parse(readFileSync(peersFile, "utf8")).peers; }
    catch { throw new Error("Cannot read or parse VPS_MCP_PEERS_FILE"); }
    if (!Array.isArray(peers)) throw new Error("VPS_MCP_PEERS_FILE requires a peers array");
    peers = peers.map((p, i) => {
      const local = typeof p?.localSocket === "string" && p.localSocket.trim() &&
        !p.localSocket.includes("\0");
      const http = Array.isArray(p?.endpoints) && p.endpoints.length && p.endpoints.every(
        (u) => typeof u === "string" && /^https?:\/\//i.test(u) && URL.canParse(u),
      );
      const ssh = typeof p?.remoteSocket === "string" && /^\/[^:\s\0]+$/.test(p.remoteSocket) &&
        Array.isArray(p.sshHosts) && p.sshHosts.length && p.sshHosts.every(
          (h) => typeof h === "string" && /^\w[\w@.:-]*$/.test(h),
        );
      if (typeof p?.id !== "string" || !p.id.trim() || !(local || http || ssh)) {
        throw new Error(`VPS_MCP_PEERS_FILE peers[${i}]: invalid id or no valid route`);
      }
      return { ...p, localSocket: local ? p.localSocket : undefined,
        endpoints: http ? p.endpoints : undefined };
    });
  }
  const host = env.VPS_MCP_HOST?.trim() || "127.0.0.1";
  if (authMode === "none" && [host, ...meshHosts].some(
    name => !["127.0.0.1", "localhost", "::1"].includes(name),
  )) throw new Error("Unauthenticated MCP must bind to loopback only");
  let cliproxyApiKey = env.VPS_MCP_CLIPROXY_API_KEY?.trim() || "";
  if (!cliproxyApiKey) {
    try {
      const yaml = readFileSync("/opt/cliproxyapi/config.yaml", "utf8");
      cliproxyApiKey = /^[ \t]*api-keys:\s*\n[ \t]+-[ \t]*["']?([^"'\s#]+)/m.exec(yaml)?.[1] ?? "";
    } catch {}
  }
  return {
    memory: env.VPS_MCP_MEMORY_FILE
      ? loadMemory(env.VPS_MCP_MEMORY_FILE, authMode === "oauth", adminSecret) : undefined,
    recipesFile: env.VPS_MCP_RECIPES_FILE?.trim() || undefined,
    host, mcpHosts: [...new Set([host, ...meshHosts])], port: Number(env.VPS_MCP_PORT || 8790),
    fleetHost: env.FLEET_HUB_HOST?.trim() || "127.0.0.1",
    fleetPort: Number(env.FLEET_HUB_PORT || 8791),
    llmGuardHosts: [...new Set(["127.0.0.1", ...meshHosts])],
    llmGuardPort: Number(env.FLEET_LLM_GUARD_PORT || 18317),
    publicUrl: (env.VPS_MCP_PUBLIC_URL?.trim() || "http://127.0.0.1:8790").replace(/\/+$/, ""),
    dataDir, localAgentSocket: env.VPS_AGENT_SOCKET?.trim() || join(dataDir, "agent.sock"),
    defaultCwd: env.VPS_DEFAULT_CWD?.trim() || "/root/code",
    heavyBuildCmd: env.VPS_HEAVY_BUILD_CMD?.trim() || "/usr/local/bin/heavy-build",
    maxJobs: Number(env.VPS_MAX_JOBS || 16), authMode, adminSecret,
    extraRedirectOrigins: splitCsv(env.VPS_MCP_EXTRA_REDIRECT_ORIGINS),
    paseoEndpoint: env.PASEO_ENDPOINT?.trim() || "http://127.0.0.1:6767",
    cliproxyEndpoint: (env.VPS_MCP_CLIPROXY_ENDPOINT?.trim() || "http://127.0.0.1:8317")
      .replace(/\/+$/, ""),
    cliproxyMgmtSecret: env.CLIPROXY_MGMT_SECRET?.trim() ?? "", cliproxyApiKey,
    maxOutputChars: Number(env.VPS_MCP_MAX_OUTPUT_CHARS || 120_000),
    localNodeId: env.VPS_MCP_LOCAL_NODE_ID?.trim() || "local",
    localAliases: splitCsv(env.VPS_MCP_LOCAL_ALIASES),
    defaultTimeoutMs: Number(env.VPS_MCP_DEFAULT_TIMEOUT_MS || 30_000),
    maxTimeoutMs: Number(env.VPS_MCP_MAX_TIMEOUT_MS || 120_000),
    accessTokenTtlSec: Number(env.VPS_MCP_ACCESS_TOKEN_TTL_SEC || 2_592_000),
    refreshTokenTtlSec: Number(env.VPS_MCP_REFRESH_TOKEN_TTL_SEC || 31_536_000),
    refreshGraceSec: Number(env.VPS_MCP_REFRESH_GRACE_SEC || 300), peersFile, peers,
    replicaUrls: splitCsv(env.VPS_MCP_REPLICAS).map((u) => u.replace(/\/+$/, "")),
  };
}
export const sha256Hex = (s: string): string => createHash("sha256").update(s).digest("hex");
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a), bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}
export function bearerToken(req: Request): string | null {
  const m = /^Bearer\s+(\S+)$/i.exec((req.headers.get("authorization") ?? "").trim());
  return m ? m[1]! : null;
}
export function writeAtomicFile(path: string, content: string, mode = 0o600): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content, { mode }); renameSync(tmp, path);
}
export const jsonRes = (body: unknown, status = 200, headers?: Record<string, string>): Response =>
  new Response(JSON.stringify(body), {
    status, headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
export const escapeHtml = (raw: string): string => raw.replace(/[&<>"']/g, (c) => (
  { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!
));
