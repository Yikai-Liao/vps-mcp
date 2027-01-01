import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import dashboardHtml from "../web/dashboard.html" with { type: "text" };
import fleetHtml from "../web/fleet.html" with { type: "text" };
import loginTemplate from "../web/login.html" with { type: "text" };
import { handleNetRpc } from "./agent-net.ts";
import type { PiSupervisor } from "./pi.ts";
import { bearerToken, escapeHtml, jsonRes, loadConfig, safeEqual, sha256Hex, writeAtomicFile,
  type AppConfig } from "./config.ts";
import { createLlmGuardHandler } from "./llm-guard.ts";
import { compileMihomoYaml, isZone0Host, loadEgressPolicy, PROTECTED_DIRECT_CIDRS,
  saveEgressPolicy } from "./net-policy.ts";
import { OAuthProvider } from "./oauth.ts";
import type { TargetFacade } from "./target.ts";
type Issued = { tier: "trusted" | "shared"; nodeId?: string; proxyMode: "direct" | "clash";
  expiresAt: number; claimed?: Record<string, string> };
type Deps = {
  execCmd?: (c: string[]) => Promise<string>; oauth?: OAuthProvider;
  targets?: Pick<TargetFacade, "targets" | "dispatch">; pi?: Pick<PiSupervisor, "overview">;
};
const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const readNodes = (dataDir: string): Array<Record<string, any>> => {
  try {
    return readdirSync(join(dataDir, "nodes")).filter((n) => n.endsWith(".json")).flatMap((f) => {
      try { return [JSON.parse(readFileSync(join(dataDir, "nodes", f), "utf8"))]; }
      catch { return []; }
    });
  } catch { return []; }
};
const loadTokens = (dataDir: string): Record<string, Issued> => {
  try {
    const raw = JSON.parse(readFileSync(join(dataDir, "tokens.json"), "utf8"));
    return Object.fromEntries(Object.entries(raw as Record<string, Issued>)
      .filter(([, v]) => v && v.expiresAt > Date.now()));
  } catch { return {}; }
};
const saveTokens = (dataDir: string, map: Record<string, Issued>): void =>
  writeAtomicFile(join(dataDir, "tokens.json"), JSON.stringify(map));
const adminCookie = (req: Request): string => {
  const raw = req.headers.get("cookie")?.split(";").map((p) => p.trim())
    .find((p) => p.startsWith("VPS_MCP_ADMIN_SECRET="))
    ?.slice("VPS_MCP_ADMIN_SECRET=".length) ?? "";
  try { return decodeURIComponent(raw); } catch { return raw; }
};
const parseBody = async (req: Request): Promise<Record<string, any>> => {
  try {
    return req.headers.get("content-type")?.includes("application/json")
      ? ((await req.json()) as Record<string, any>)
      : (Object.fromEntries(await req.formData()) as Record<string, any>);
  } catch { return {}; }
};
const htmlRes = (html: string, status = 200, hdr?: Record<string, string>) =>
  new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", ...hdr } });
const dashboardPath = "/fleet/dashboard";
const loginHtml = (next: string, failed = false) => String(loginTemplate)
  .replace("{{next}}", next)
  .replace("{{error}}", failed
    ? '<p class="err" role="alert">Invalid admin / OAuth secret</p>' : "");
const cookie = (secret: string, cfg: AppConfig, maxAge = 2592000) =>
  "VPS_MCP_ADMIN_SECRET=" + encodeURIComponent(secret) +
  "; HttpOnly; SameSite=Strict; Path=/; Max-Age=" + maxAge +
  (cfg.publicUrl.startsWith("https:") ? "; Secure" : "");
const jsonOrRedirect = (req: Request, body: unknown) =>
  req.headers.get("accept")?.includes("text/html")
    ? new Response(null, { status: 303, headers: { location: "/fleet" } }) : jsonRes(body);
const readSub = async (dir: string): Promise<{ url?: string; raw?: string } | null> =>
  readFile(join(dir, "clash-sub.json"), "utf8").then((s) => JSON.parse(s)).catch(() => null);
const findNodeByBearer = (dataDir: string, req: Request) => {
  const tok = bearerToken(req);
  if (!tok) return null;
  const expected = sha256Hex(tok);
  return readNodes(dataDir).find((n) => safeEqual(String(n.tokenSha256 ?? ""), expected)) ?? null;
};
const safeUrl = (raw: string): boolean => {
  const m = /^https:\/\/([^/?#:@\s]+)(?::([1-9]\d{0,4}))?(?:[/?#]|$)/i.exec(raw.trim());
  if (!m || (m[2] && Number(m[2]) > 65535) || isZone0Host(m[1]!)) return false;
  try { const u = new URL(raw); return u.protocol === "https:" && !isZone0Host(u.hostname); }
  catch { return false; }
};
const fileRes = async (path: string, type: string) => {
  const file = Bun.file(path);
  return (await file.exists()) ? new Response(file, { headers: { "content-type": type } }) : null;
};
export const verifyNodeGatewayKey = (dataDir: string, token: string): boolean => {
  const expected = sha256Hex(token);
  return readNodes(dataDir).some((n) => safeEqual(String(n.gatewayKeySha256 ?? ""), expected));
};
const sameOrigin = (req: Request, url: URL): boolean => {
  const orig = req.headers.get("origin"), sfs = req.headers.get("sec-fetch-site");
  if (orig) { try { if (new URL(orig).host !== url.host) return false; } catch { return false; } }
  return !sfs || sfs === "same-origin" || sfs === "none";
};
async function bounded<T>(read: () => Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<null>((done) => { timer = setTimeout(done, ms, null); });
    return await Promise.race([read(), timeout]);
  } catch { return null; }
  finally { clearTimeout(timer); }
}
type AuditNode = {
  target: string; ok: boolean; findings?: { code?: string }[];
  mihomo?: {
    running: boolean; mode?: string; tunEnabled?: boolean; serviceOnly?: boolean;
    groups?: { name?: string; region?: string; delayMs?: number }[];
  };
};
function proxySummary(mh?: AuditNode["mihomo"]) {
  if (typeof mh?.running !== "boolean") return null;
  const { running, tunEnabled, mode } = mh;
  const groups = running && Array.isArray(mh.groups) ? mh.groups : [];
  const region = groups.find(g => g?.name === "AI_US" || g?.name === "AI_US_JP")?.region;
  const delayMs = groups.reduce((max, g) => {
    const d = g?.delayMs;
    return typeof d === "number" && Number.isFinite(d) && d > max ? d : max;
  }, 0) || null;
  return {
    ...(mh.serviceOnly === true ? { serviceOnly: true } : {}),
    ...(region && ["US", "JP", "HK", "SG"].includes(region) ? { region } : {}),
    running, delayMs, tunEnabled: running && typeof tunEnabled === "boolean" ? tunEnabled : null,
    mode: running && (mode === "rule" || mode === "global" || mode === "direct") ? mode : null,
  };
}
export async function dashboard(config: AppConfig, { targets, pi }: Deps) {
  const list = targets && await bounded(() => targets.targets(), 3000);
  // A standalone Fleet process can list configured machines, but cannot probe them.
  const known = list ?? [...new Set<string>([
    "local", ...(config.peers ?? []).map((p) => p.id),
    ...readNodes(config.dataDir).map((n) => n.nodeId),
  ])].map((name) => ({ name, online: null }));
  const nodes = known.filter(({ name }) =>
    typeof name === "string" && /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(name));
  const online = nodes.filter((n) => n.online === true).map((n) => n.name);
  const audit = targets && online.length
    ? bounded(() => targets.dispatch("net.audit", [{ targets: online }], []), 6500) : null;
  const agents = await Promise.all(nodes.map(async ({ name }) => {
    const p = pi && await bounded(() => pi.overview(name), 3500);
    if (!p) return null;
    const { active, attention, total } = p;
    return [active, attention, total].every((v) => Number.isSafeInteger(v) && v >= 0)
      ? { active, attention, total } : null;
  }));
  const result = (await audit) as { nodes?: AuditNode[] } | null;
  const reports = new Map<string, AuditNode>();
  if (Array.isArray(result?.nodes)) {
    for (const n of result.nodes) if (n?.ok === true) reports.set(n.target, n);
  }
  return {
    checkedAt: new Date().toISOString(), inventory: list ? "live" : "unavailable",
    nodes: nodes.map(({ name, online }, i) => {
      const net = online === true ? reports.get(name) : undefined;
      const allowed = ["ET_RPC_EXPOSED", "ET_PEER_LOSS", "ET_MESH_MISSING", "MIHOMO_LAN_OPEN",
        "AI_REGION_DRIFT", "HIGH_RATE_EXIT", "SMALL_UDP_RMEM"];
      const warnings = Array.isArray(net?.findings) ? [...new Set(net.findings.map(f =>
        f?.code && allowed.includes(f.code) ? f.code : "OTHER"))] : [];
      return {
        name, online: typeof online === "boolean" ? online : null,
        ...(warnings.length ? { warnings } : {}),
        mihomo: proxySummary(net?.mihomo), pi: agents[i],
        findings: Array.isArray(net?.findings) ? warnings.length : null,
      };
    }),
  };
}
export function createFleetHubApp(config: AppConfig, deps: Deps = {}) {
  let snapshot: ReturnType<typeof dashboard> | undefined;
  const oauth = deps.oauth ??
    (config.adminSecret.length >= 12 ? new OAuthProvider(config) : undefined);
  const activeSec = (): string => (oauth ? oauth.activeSecret() : config.adminSecret);
  const csrfTok = (): string => sha256Hex("fleet-csrf:" + activeSec()).slice(0, 24);
  const checkSecret = (cand: string): boolean =>
    Boolean(cand && (oauth ? oauth.isAdminSecret(cand) : safeEqual(cand, config.adminSecret)));
  const checkAdmin = (req: Request, url: URL, formCsrf?: string): boolean => {
    if (checkSecret(bearerToken(req) ?? "")) return true;
    if (!checkSecret(adminCookie(req))) return false;
    if (req.method === "GET" || req.method === "HEAD") return true;
    if (!sameOrigin(req, url)) return false;
    const isJson = Boolean(req.headers.get("content-type")?.includes("application/json"));
    return isJson || Boolean(formCsrf && safeEqual(formCsrf, csrfTok()));
  };
  const execCmd = deps.execCmd ?? (async (cmd) => {
    const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
    const output = await new Response(proc.stdout).text();
    if ((await proc.exited) !== 0) throw new Error("Command failed");
    return output;
  });
  const dispatchNodeNet = async (op: string, target: string, payload: Record<string, any>) => {
    const tg = deps.targets;
    if (tg) {
      const args = op === "status" ? [target] : op === "switch"
        ? [payload.group, payload.name, target]
        : op === "applyPolicy" ? [{ dryRun: Boolean(payload.dryRun), target }]
        : [{ ...payload, target }];
      return tg.dispatch("net." + op, args, []);
    }
    if (op === "applyPolicy") {
      const sub = await readSub(config.dataDir);
      const yaml = compileMihomoYaml(loadEgressPolicy(config.dataDir), {
        publicUrl: config.publicUrl, subUrl: sub?.url,
      });
      return handleNetRpc("net.applyYaml", { yaml, dryRun: Boolean(payload.dryRun) });
    }
    return handleNetRpc("net." + op, payload);
  };
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.pathname === "/enroll.sh") {
      const localScript = join(dirname(config.dataDir), "enroll.sh");
      const script = await readFile(localScript, "utf8")
        .catch(() => readFile(join(process.cwd(), "scripts", "enroll.sh"), "utf8"));
      return new Response(script, { headers: { "content-type": "text/x-shellscript" } });
    }
    if (url.pathname.startsWith("/enroll/bin/") && request.method === "GET") {
      const slug = url.pathname.slice("/enroll/bin/".length);
      if (!/^[a-zA-Z0-9._-]+$/.test(slug)) return new Response("Not found", { status: 404 });
      let path = join(config.dataDir, "deps", slug);
      const fb = /^(rrclone|sing-box)-(linux|darwin)-(amd64|arm64)$/.exec(slug);
      if (fb) path = join(config.dataDir, "deps", fb[2] + "-" + fb[3], fb[1]);
      return (await fileRes(path, "application/octet-stream")) ??
        new Response("Not found", { status: 404 });
    }
    if (url.pathname === "/enroll/claim" && request.method === "POST") {
      const body = (await request.json()) as Record<string, string>;
      const tokens = loadTokens(config.dataDir), issued = tokens[body.enrollmentToken ?? ""];
      if (!issued) return jsonRes({ error: "Invalid or expired token" }, 403);
      if (issued.claimed) return jsonRes(issued.claimed);
      const nodeId = issued.nodeId || body.nodeId || randomBytes(8).toString("hex");
      const nodeToken = randomBytes(32).toString("hex");
      const gatewayKey = "flk_" + randomBytes(24).toString("base64url");
      const nodes = readNodes(config.dataDir);
      const subnet = "10." + (issued.tier === "trusted" ? "144" : "145") + ".0.";
      let meshIpv4 = String(nodes.find((n) => n.nodeId === nodeId)?.meshIpv4 ?? "");
      if (!meshIpv4.startsWith(subnet)) {
        const used = new Set(nodes.filter((n) => n.nodeId !== nodeId)
          .map((n) => Number(String(n.meshIpv4 ?? "").split(".").at(-1))));
        let octet = 2;
        while (used.has(octet) && octet <= 254) octet++;
        if (octet > 254) return jsonRes({ error: "Mesh address pool exhausted" }, 503);
        meshIpv4 = subnet + octet;
      }
      const cred = issued.tier === "shared"
        ? await execCmd(["/opt/easytier/easytier-cli", "credential", "generate"]).catch(() => "")
        : "";
      writeAtomicFile(join(config.dataDir, "nodes", nodeId + ".json"), JSON.stringify({
        nodeId, hostname: body.hostname || nodeId, os: body.os || "linux",
        arch: body.arch || "amd64", tier: issued.tier, proxyMode: issued.proxyMode,
        noTun: body.noTun === "true", driveMode: body.driveMode || "none",
        initKind: body.initKind || "flock-supervise", meshIpv4,
        defaultCwd: body.defaultCwd || "", heavyBuildCmd: config.heavyBuildCmd || null,
        tokenSha256: sha256Hex(nodeToken), gatewayKeySha256: sha256Hex(gatewayKey),
        easyTierCredId: cred || null, paseoServerId: null, paseoHostRegId: null,
        cliproxyKey: gatewayKey, enrolledAt: new Date().toISOString(),
      }));
      const claimed = {
        nodeId, nodeToken, gatewayKey, meshIpv4,
        hubWsUrl: config.publicUrl.replace(/^http/, "ws") + "/fleet/ws",
        llmBaseUrl: config.publicUrl + "/fleet/llm/v1",
      };
      issued.claimed = claimed; saveTokens(config.dataDir, tokens);
      return jsonRes(claimed);
    }
    if (url.pathname === "/fleet/login" && request.method === "POST") {
      if (!sameOrigin(request, url)) return new Response("Forbidden", { status: 403 });
      const body = await parseBody(request), sec = String(body.secret ?? "");
      const location = body.next === dashboardPath ? dashboardPath : "/fleet";
      if (!checkSecret(sec)) return htmlRes(loginHtml(location, true), 403);
      return new Response(null, {
        status: 303, headers: { location, "set-cookie": cookie(sec, config) },
      });
    }
    if (url.pathname === "/fleet/logout" && request.method === "POST") {
      if (!checkAdmin(request, url, String((await parseBody(request)).csrf ?? ""))) {
        return new Response("Forbidden", { status: 403 });
      }
      const headers = { location: "/fleet", "set-cookie": cookie("", config, 0) };
      return new Response(null, { status: 303, headers });
    }
    if (url.pathname === "/enroll/sub.yaml" && request.method === "GET") {
      const node = findNodeByBearer(config.dataDir, request), sub = await readSub(config.dataDir);
      return !node || node.proxyMode === "direct" || !sub?.raw
        ? new Response("Not found", { status: 404 })
        : new Response(sub.raw, { headers: { "content-type": "text/yaml" } });
    }
    if (url.pathname === "/enroll/mihomo.yaml" && request.method === "GET") {
      if (!findNodeByBearer(config.dataDir, request)) {
        return new Response("Not found", { status: 404 });
      }
      const yaml = compileMihomoYaml(loadEgressPolicy(config.dataDir), {
        publicUrl: config.publicUrl, subUrl: (await readSub(config.dataDir))?.url,
      });
      return new Response(yaml, { headers: { "content-type": "text/yaml" } });
    }
    if (url.pathname === "/enroll/rrclone.conf" && request.method === "GET") {
      const node = findNodeByBearer(config.dataDir, request);
      if (!node || node.tier !== "trusted") return new Response("Not found", { status: 404 });
      return (await fileRes(join(config.dataDir, "gdrive-rrclone.conf"), "text/plain")) ??
        new Response("Not found", { status: 404 });
    }
    if (url.pathname.startsWith("/fleet/api/")) {
      if (!checkAdmin(request, url)) return jsonRes({ error: "Forbidden" }, 403);
      if (url.pathname === "/fleet/api/dashboard" && request.method === "GET") {
        snapshot ??= dashboard(config, deps).finally(() => { snapshot = undefined; });
        return snapshot.then((data) => jsonRes(data, 200, { "cache-control": "no-store" }))
          .catch(() => jsonRes({ error: "Dashboard unavailable" }, 503));
      }
      try {
        if (url.pathname === "/fleet/api/state" && request.method === "GET") {
          const sel = url.searchParams.get("target") || "local";
          const targets = deps.targets ? await deps.targets.targets()
            : [{ name: "local", online: true, kind: "local", tier: "hub", defaultCwd: "" }];
          const netStatus = await dispatchNodeNet("status", sel, {}).catch((e) => ({
            error: String(e), running: false,
          }));
          const policy = loadEgressPolicy(config.dataDir), sub = await readSub(config.dataDir);
          const yamlPreview = compileMihomoYaml(policy, {
            publicUrl: config.publicUrl, subUrl: sub?.url ? "https://[VAULT-SUB-URL]" : undefined,
          });
          return jsonRes({
            selectedTarget: sel, targets, netStatus, policy, yamlPreview,
            protectedCidrs: PROTECTED_DIRECT_CIDRS,
            oauth: oauth?.authSummary() ?? null, subConfigured: Boolean(sub?.raw || sub?.url),
          });
        }
        if (url.pathname === "/fleet/api/node" && request.method === "POST") {
          const b = await parseBody(request), target = String(b.target || "local");
          const action = String(b.action || "");
          if (!["switch", "probe", "mode", "applyPolicy"].includes(action)) {
            return jsonRes({ error: "Unsupported node action" }, 400);
          }
          const payload: Record<string, any> = {};
          for (const k of ["group", "name", "url", "timeoutMs", "mode", "tun", "dryRun"]) {
            if (b[k] !== undefined) payload[k] = b[k];
          }
          return jsonRes(await dispatchNodeNet(action, target, payload));
        }
        if (url.pathname === "/fleet/api/policy") {
          if (request.method === "GET") return jsonRes(loadEgressPolicy(config.dataDir));
          const b = await parseBody(request), tg = deps.targets;
          const ops: Record<string, unknown[]> = {
            upsertLane: [b.lane], removeLane: [b.id],
            upsertRule: [b.rule], removeRule: [b.match, b.type],
          };
          if (tg && typeof b.op === "string" && ops[b.op]) {
            return jsonRes(await tg.dispatch("net." + b.op, ops[b.op]!, []));
          }
          return jsonRes(saveEgressPolicy(config.dataDir, b.policy ?? b));
        }
        if (url.pathname === "/fleet/api/oauth") {
          if (!oauth) return jsonRes({ error: "OAuth provider unavailable" }, 400);
          if (request.method === "GET") return jsonRes(oauth.authSummary());
          const b = await parseBody(request);
          if (b.mintStatic) {
            const accessToken = oauth.mintStaticAccessToken(Number(b.ttlSec || 2_592_000));
            return jsonRes({ ok: true, accessToken, summary: oauth.authSummary() });
          }
          const rawSec = typeof b.newSecret === "string" ? b.newSecret.trim() : "";
          const newSecret = rawSec || undefined;
          const summary = await oauth.updateSecretCluster({
            newSecret, revokeExisting: Boolean(b.revokeExisting),
          });
          return jsonRes({ ok: true, summary }, 200,
            newSecret ? { "set-cookie": cookie(newSecret, config) } : undefined);
        }
      } catch (e) {
        return jsonRes({ error: e instanceof Error ? e.message : String(e) }, 400);
      }
      return jsonRes({ error: "Not found" }, 404);
    }
    if (url.pathname === "/fleet/subscription" && request.method === "POST") {
      const body = await parseBody(request), subUrl = String(body.url ?? "").trim();
      const ok = checkAdmin(request, url, String(body.csrf ?? ""));
      if (!ok) return new Response("Forbidden", { status: 403 });
      if (subUrl && !safeUrl(subUrl)) {
        return jsonRes({ error: "Only public HTTPS subscription URLs are allowed" }, 400);
      }
      let raw = String(body.raw ?? "");
      if (subUrl) {
        let cur = subUrl, res: Response | null = null;
        for (let hop = 0; hop < 4; hop++) {
          if (!safeUrl(cur)) return jsonRes({ error: "Blocked subscription redirect" }, 400);
          res = await fetch(cur, { redirect: "manual", signal: AbortSignal.timeout(15000),
            headers: { "user-agent": "clash.meta/1.19.35" } }).catch(() => null);
          const loc = res && res.status >= 300 && res.status < 400
            ? res.headers.get("location") : null;
          if (!loc) break;
          try { cur = new URL(loc, cur).toString(); } catch { res = null; break; }
          res = null;
        }
        if (!res?.ok) return jsonRes({ error: "Subscription fetch failed" }, 400);
        raw = await res.text();
      }
      const binary = "/opt/vps-mcp/data/deps/mihomo-linux-amd64";
      let tempDir = "";
      try {
        if (await Bun.file(binary).exists()) {
          tempDir = join(config.dataDir, "tmp", "sub-" + randomBytes(8).toString("hex"));
          await mkdir(tempDir, { recursive: true });
          await Bun.write(join(tempDir, "sub.yaml"), raw);
          const cfg = compileMihomoYaml(loadEgressPolicy(config.dataDir), {
            publicUrl: config.publicUrl, subUrl, hasGeodata: false,
          });
          await Bun.write(join(tempDir, "config.yaml"), cfg);
          await execCmd([binary, "-d", tempDir, "-t", "-f", join(tempDir, "config.yaml")]);
        }
      } catch { return jsonRes({ error: "Mihomo rejected the subscription" }, 400); }
      finally { if (tempDir) await rm(tempDir, { recursive: true, force: true }); }
      writeAtomicFile(join(config.dataDir, "clash-sub.json"), JSON.stringify({
        url: subUrl, raw, updatedAt: new Date().toISOString(),
      }));
      return jsonOrRedirect(request, { ok: true, bytes: raw.length });
    }
    if (url.pathname === "/fleet/tokens" && request.method === "POST") {
      const body = await parseBody(request);
      if (!checkAdmin(request, url, String(body.csrf ?? ""))) {
        return new Response("Forbidden", { status: 403 });
      }
      const tier = body.tier === "trusted" ? "trusted" : "shared";
      const proxyMode = body.proxyMode === "direct" ? "direct" : "clash";
      const token = randomBytes(24).toString("hex"), tokens = loadTokens(config.dataDir);
      tokens[token] = {
        tier, nodeId: body.nodeId || undefined, proxyMode, expiresAt: Date.now() + TOKEN_TTL_MS,
      };
      saveTokens(config.dataDir, tokens);
      const pub = config.publicUrl;
      const joinCommand = `curl -fsSL "${pub}/enroll.sh" | FLEET_URL="${pub}" ` +
        `FLEET_ENROLLMENT_TOKEN="${token}" sh`;
      return request.headers.get("accept")?.includes("text/html")
        ? fleetPage(config, csrfTok(), oauth, true, joinCommand)
        : jsonRes({ token, tier, joinCommand });
    }
    if (url.pathname.startsWith("/fleet/revoke/") && request.method === "POST") {
      const rb = await parseBody(request);
      if (!checkAdmin(request, url, String(rb.csrf ?? ""))) {
        return new Response("Forbidden", { status: 403 });
      }
      const id = url.pathname.split("/").pop() || "";
      if (!/^[a-zA-Z0-9._-]+$/.test(id)) return new Response("Invalid node id", { status: 400 });
      const path = join(config.dataDir, "nodes", id + ".json");
      const manifest = JSON.parse(await readFile(path, "utf8").catch(() => "{}"));
      if (manifest.cliproxyKey) {
        const auth = "Bearer " + config.cliproxyMgmtSecret;
        await fetch(config.cliproxyEndpoint + "/v0/management/keys", {
          method: "DELETE", headers: { authorization: auth, "content-type": "application/json" },
          body: JSON.stringify({ key: manifest.cliproxyKey }),
        }).catch(() => {});
      }
      if (manifest.paseoHostRegId) await execCmd(["paseo", "host", "rm", manifest.paseoHostRegId]);
      if (manifest.easyTierCredId) {
        const etBin = "/opt/easytier/easytier-cli";
        await execCmd([etBin, "credential", "revoke", manifest.easyTierCredId]);
      }
      await rm(path, { force: true });
      return jsonOrRedirect(request, { revoked: id });
    }
    if (request.method === "GET" && ["/fleet", dashboardPath].includes(url.pathname)) {
      if (!checkAdmin(request, url)) {
        return request.headers.get("accept")?.includes("text/html")
          ? htmlRes(loginHtml(url.pathname)) : new Response("Forbidden", { status: 403 });
      }
      return url.pathname === dashboardPath
        ? htmlRes(String(dashboardHtml), 200, { "cache-control": "no-store" })
        : fleetPage(config, csrfTok(), oauth);
    }
    return new Response("Not found", { status: 404 });
  };
}
const fleetPage = async (
  cfg: AppConfig, csrf: string, oauth?: OAuthProvider, showJoin = false, joinCmd = "",
): Promise<Response> => {
  const nodes = readNodes(cfg.dataDir), sub = await readSub(cfg.dataDir);
  const cf = `<input type=hidden name=csrf value="${escapeHtml(csrf)}">`, oa = oauth?.authSummary();
  const rows = nodes.map((n) => {
    const id = escapeHtml(String(n.nodeId ?? "")), host = escapeHtml(String(n.hostname ?? id));
    const act = "/fleet/revoke/" + encodeURIComponent(id);
    return `<li><b>${host}</b> ${escapeHtml(String(n.meshIpv4 ?? ""))} · ` +
      `${escapeHtml(String(n.tier ?? "shared"))} <form method="post" style="display:inline" ` +
      `action="${act}">${cf}<button class=danger>Revoke</button></form></li>`;
  });
  const joinBox = showJoin ? "<aside class=join><b>One-Line Join Command (24h Valid)</b>" +
    `<textarea id=jcmd readonly>${escapeHtml(joinCmd)}</textarea><button type=button ` +
    'onclick="jcmd.select();document.execCommand(\'copy\')">Copy</button></aside>' : "";
  const fields: Record<string, string> = {
    count: String(nodes.length), subscription: sub?.raw || sub?.url ? "Ready" : "Empty",
    csrf: cf, joinBox, rows: rows.join(""), cidrs: PROTECTED_DIRECT_CIDRS.join(", "),
    oauth: oa ? escapeHtml(`Fingerprint: ${oa.secretFingerprint} (${oa.secretSource})`) : "",
  };
  return htmlRes(String(fleetHtml).replace(/{{(\w+)}}/g, (_, key) => fields[key]!));
};
if (import.meta.main) {
  const config = loadConfig();
  const servers = [Bun.serve({
    hostname: config.fleetHost, port: config.fleetPort, fetch: createFleetHubApp(config),
  })];
  const guard = createLlmGuardHandler(config, (key) => verifyNodeGatewayKey(config.dataDir, key));
  for (const h of config.llmGuardHosts) {
    try { servers.push(Bun.serve({ hostname: h, port: config.llmGuardPort, fetch: guard })); }
    catch (e) {
      if (h === "127.0.0.1" || (e as NodeJS.ErrnoException).code !== "EADDRNOTAVAIL") throw e;
    }
  }
  const stop = (): void => { for (const s of servers) s.stop(true); process.exit(0); };
  process.once("SIGINT", stop); process.once("SIGTERM", stop);
}
