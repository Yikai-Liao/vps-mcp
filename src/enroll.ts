import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { readFileSync, readdirSync } from "node:fs";
import {
  loadConfig, sha256Hex, writeAtomicFile, jsonRes, bearerToken, safeEqual,
  escapeHtml, type AppConfig,
} from "./config.ts";
import { createLlmGuardHandler } from "./llm-guard.ts";

type Issued = {
  tier: "trusted" | "shared"; nodeId?: string; proxyMode: "direct" | "clash";
  expiresAt: number; claimed?: Record<string, string>;
};
type Deps = { execCmd?: (cmd: string[]) => Promise<string> };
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
    const now = Date.now(), active: Record<string, Issued> = {};
    for (const [k, v] of Object.entries(raw as Record<string, Issued>)) {
      if (v && v.expiresAt > now) active[k] = v;
    }
    return active;
  } catch { return {}; }
};
const saveTokens = (dataDir: string, map: Record<string, Issued>): void =>
  writeAtomicFile(join(dataDir, "tokens.json"), JSON.stringify(map));

const adminCookie = (req: Request): string =>
  req.headers.get("cookie")?.split(";").map((p) => p.trim())
    .find((p) => p.startsWith("VPS_MCP_ADMIN_SECRET="))
    ?.slice("VPS_MCP_ADMIN_SECRET=".length) ?? "";
const isAdmin = (req: Request, secret: string): boolean =>
  safeEqual(bearerToken(req) ?? "", secret) || safeEqual(adminCookie(req), secret);
const parseBody = async (req: Request): Promise<Record<string, string>> =>
  req.headers.get("content-type")?.includes("application/json")
    ? await req.json() as Record<string, string>
    : Object.fromEntries(await req.formData()) as Record<string, string>;
const htmlRes = (html: string, status = 200, headers?: Record<string, string>) =>
  new Response(html, {
    status, headers: { "content-type": "text/html; charset=utf-8", ...headers },
  });
const loginHtml = (failed = false) =>
  "<!doctype html><meta charset=utf-8><title>Fleet Login</title>" +
  "<style>body{background:#0d1117;color:#e7edf7;display:grid;place-items:center;" +
  "height:100vh;margin:0;font:15px sans-serif}.card{background:#161b22;padding:2rem;" +
  "border:1px solid #30363d;border-radius:12px;min-width:320px}input,button{" +
  "width:100%;box-sizing:border-box;padding:.6rem;margin-top:.6rem;background:#21262d;" +
  "color:inherit;border:1px solid #30363d;border-radius:6px}button{background:#238636;" +
  "cursor:pointer;font-weight:600}.err{color:#f85149;font-size:13px}</style>" +
  "<main class=card><h1>Fleet</h1>" + (failed ? "<p class=err>Invalid secret</p>" : "") +
  '<form method="post" action="/fleet/login"><input type="password" name="secret" ' +
  'placeholder="Admin Secret" autofocus><button>Login</button></form></main>';
const cookie = (secret: string, cfg: AppConfig, maxAge = 2592000) =>
  "VPS_MCP_ADMIN_SECRET=" + encodeURIComponent(secret) +
  "; HttpOnly; SameSite=Strict; Path=/; Max-Age=" + maxAge +
  (cfg.publicUrl.startsWith("https:") ? "; Secure" : "");
const jsonOrRedirect = (req: Request, body: unknown) =>
  req.headers.get("accept")?.includes("text/html")
    ? new Response(null, { status: 303, headers: { location: "/fleet" } })
    : jsonRes(body);
const mihomoConfig = (pub: string, url = "", hasGeodata = true) => [
  "mixed-port: 21003", "bind-address: 127.0.0.1", "mode: rule", "ipv6: false",
  "listeners:",
  "  - { name: FLEET_A, type: mixed, port: 21004, listen: 127.0.0.1, proxy: FLEET_A }",
  "  - { name: FLEET_B, type: mixed, port: 21005, listen: 127.0.0.1, proxy: FLEET_B }",
  "geodata-mode: true", "geox-url:",
  "  geoip: " + JSON.stringify(pub + "/enroll/bin/geoip.dat"),
  "  geosite: " + JSON.stringify(pub + "/enroll/bin/geosite.dat"),
  "dns:", "  enable: true", "  ipv6: false",
  "  default-nameserver: [223.5.5.5, 119.29.29.29]",
  "  nameserver: [https://doh.pub/dns-query, https://dns.alidns.com/dns-query]",
  "proxy-providers:", "  sub:", "    type: " + (url ? "http" : "file"), "    path: ./sub.yaml",
  ...(url ? ["    url: " + JSON.stringify(url), "    interval: 3600",
    "    health-check: { enable: true, url: " +
      "https://www.gstatic.com/generate_204 }"] : []),
  "proxy-groups:", "  - { name: PROXY, type: url-test, use: [sub], " +
    "url: https://www.gstatic.com/generate_204, interval: 120 }",
  "  - { name: FLEET_A, type: fallback, use: [sub], " +
    "filter: '(?i)(HK|Hong Kong|CN2|IEPL|香港|深港|港)', " +
    "url: https://www.gstatic.com/generate_204, interval: 30 }",
  "  - { name: FLEET_B, type: fallback, use: [sub], " +
    "filter: '(?i)(JP|Japan|SG|Singapore|US|USA|日本|新加坡|狮城|美国)', " +
    "url: https://www.gstatic.com/generate_204, interval: 30 }",
  "rules:", "  - IP-CIDR,127.0.0.0/8,DIRECT,no-resolve",
  "  - IP-CIDR,10.0.0.0/8,DIRECT,no-resolve", "  - IP-CIDR,100.64.0.0/10,DIRECT,no-resolve",
  "  - IP-CIDR,172.16.0.0/12,DIRECT,no-resolve", "  - IP-CIDR,192.168.0.0/16,DIRECT,no-resolve",
  ...(hasGeodata ? ["  - GEOSITE,private,DIRECT", "  - GEOSITE,category-ads-all,REJECT",
    "  - GEOSITE,bilibili,DIRECT", "  - GEOSITE,steam@cn,DIRECT",
    "  - GEOSITE,microsoft@cn,DIRECT", "  - GEOSITE,apple@cn,DIRECT",
    "  - GEOSITE,geolocation-!cn,PROXY", "  - GEOSITE,cn,DIRECT", "  - GEOIP,CN,DIRECT"] : []),
  "  - MATCH,PROXY",
].join("\n") + "\n";
const readSub = async (dataDir: string) => {
  try {
    return JSON.parse(await readFile(join(dataDir, "clash-sub.json"), "utf8")) as {
      url?: string; raw?: string;
    };
  } catch { return null; }
};
const findNodeByBearer = (dataDir: string, req: Request) => {
  const tok = bearerToken(req);
  if (!tok) return null;
  const expected = sha256Hex(tok);
  return readNodes(dataDir).find((n) => safeEqual(String(n.tokenSha256 ?? ""), expected)) ?? null;
};
const safeUrl = (raw: string) => {
  try {
    const parsed = new URL(raw), host = parsed.hostname.toLowerCase();
    const priv = /^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/;
    return parsed.protocol === "https:" && !priv.test(host);
  } catch { return false; }
};
const fileRes = async (path: string, type: string) => {
  const file = Bun.file(path);
  return await file.exists() ? new Response(file, { headers: { "content-type": type } }) : null;
};
export const verifyNodeGatewayKey = (dataDir: string, token: string): boolean => {
  const expected = sha256Hex(token);
  return readNodes(dataDir).some((n) => safeEqual(String(n.gatewayKeySha256 ?? ""), expected));
};

export function createFleetHubApp(config: AppConfig, deps: Deps = {}) {
  const execCmd = deps.execCmd ?? (async (cmd) => {
    const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
    const output = await new Response(proc.stdout).text();
    if (await proc.exited !== 0) throw new Error("Command failed");
    return output;
  });
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.pathname === "/enroll.sh") {
      const script = await readFile(new URL("./enroll.sh", import.meta.url))
        .catch(() => readFile(new URL("../scripts/enroll.sh", import.meta.url)));
      return new Response(script, { headers: { "content-type": "text/x-shellscript" } });
    }
    if (url.pathname.startsWith("/enroll/bin/") && request.method === "GET") {
      const slug = url.pathname.slice("/enroll/bin/".length);
      if (!/^[a-zA-Z0-9._-]+$/.test(slug)) return new Response("Not found", { status: 404 });
      let path = join(config.dataDir, "deps", slug);
      const fb = /^(rrclone|sing-box)-(linux|darwin)-(amd64|arm64)$/.exec(slug);
      if (fb) path = join(config.dataDir, "deps", fb[2] + "-" + fb[3], fb[1]);
      return await fileRes(path, "application/octet-stream") ??
        new Response("Not found", { status: 404 });
    }
    if (url.pathname === "/enroll/claim" && request.method === "POST") {
      const body = await request.json() as Record<string, string>;
      const tokens = loadTokens(config.dataDir);
      const key = body.enrollmentToken ?? "";
      const issued = tokens[key];
      if (!issued) return jsonRes({ error: "Invalid or expired token" }, 403);
      if (issued.claimed) return jsonRes(issued.claimed);
      const nodeId = issued.nodeId || body.nodeId || randomBytes(8).toString("hex");
      const nodeToken = randomBytes(32).toString("hex");
      const gatewayKey = "flk_" + randomBytes(24).toString("base64url");
      const nodes = readNodes(config.dataDir);
      const subnet = "10." + (issued.tier === "trusted" ? "144" : "145") + ".0.";
      const existing = nodes.find((n) => n.nodeId === nodeId);
      let meshIpv4 = String(existing?.meshIpv4 ?? "");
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
      const manifest = {
        nodeId, hostname: body.hostname || nodeId, os: body.os || "linux",
        arch: body.arch || "amd64", tier: issued.tier, proxyMode: issued.proxyMode,
        noTun: body.noTun === "true", driveMode: body.driveMode || "none",
        initKind: body.initKind || "flock-supervise", meshIpv4,
        defaultCwd: body.defaultCwd || "", heavyBuildCmd: config.heavyBuildCmd || null,
        tokenSha256: sha256Hex(nodeToken), gatewayKeySha256: sha256Hex(gatewayKey),
        easyTierCredId: cred || null, paseoServerId: null, paseoHostRegId: null,
        cliproxyKey: gatewayKey, enrolledAt: new Date().toISOString(),
      };
      writeAtomicFile(join(config.dataDir, "nodes", nodeId + ".json"), JSON.stringify(manifest));
      const claimed = {
        nodeId, nodeToken, gatewayKey, meshIpv4,
        hubWsUrl: config.publicUrl.replace(/^http/, "ws") + "/fleet/ws",
        llmBaseUrl: config.publicUrl + "/fleet/llm/v1",
      };
      issued.claimed = claimed;
      saveTokens(config.dataDir, tokens);
      return jsonRes(claimed);
    }
    if (url.pathname === "/fleet/login" && request.method === "POST") {
      const body = await parseBody(request);
      if (!safeEqual(body.secret ?? "", config.adminSecret)) return htmlRes(loginHtml(true), 403);
      return new Response(null, {
        status: 303, headers: { location: "/fleet", "set-cookie": cookie(body.secret, config) },
      });
    }
    if (url.pathname === "/fleet/logout" && request.method === "POST") {
      return new Response(null, {
        status: 303, headers: { location: "/fleet", "set-cookie": cookie("", config, 0) },
      });
    }
    if (url.pathname === "/fleet/subscription" && request.method === "POST") {
      if (!isAdmin(request, config.adminSecret)) return new Response("Forbidden", { status: 403 });
      const body = await parseBody(request), subUrl = body.url?.trim() ?? "";
      if (subUrl && !safeUrl(subUrl)) {
        return jsonRes({ error: "Only public HTTPS subscription URLs are allowed" }, 400);
      }
      let raw = body.raw ?? "";
      if (subUrl) {
        const res = await fetch(subUrl, {
          headers: { "user-agent": "clash.meta/1.19.35" }, signal: AbortSignal.timeout(15000),
        });
        if (!res.ok) return jsonRes({ error: "Subscription fetch failed" }, 400);
        raw = await res.text();
      }
      const binary = "/opt/vps-mcp/data/deps/mihomo-linux-amd64";
      let tempDir = "";
      try {
        if (await Bun.file(binary).exists()) {
          tempDir = join(config.dataDir, "tmp", "sub-" + randomBytes(8).toString("hex"));
          await mkdir(tempDir, { recursive: true });
          await Bun.write(join(tempDir, "sub.yaml"), raw);
          const cfg = mihomoConfig(config.publicUrl, subUrl, false);
          await Bun.write(join(tempDir, "config.yaml"), cfg);
          await execCmd([binary, "-d", tempDir, "-t", "-f", join(tempDir, "config.yaml")]);
        }
      } catch {
        return jsonRes({ error: "Mihomo rejected the subscription" }, 400);
      } finally {
        if (tempDir) await rm(tempDir, { recursive: true, force: true });
      }
      writeAtomicFile(join(config.dataDir, "clash-sub.json"), JSON.stringify({
        url: subUrl, raw, updatedAt: new Date().toISOString(),
      }));
      return jsonOrRedirect(request, { ok: true, bytes: raw.length });
    }
    if (url.pathname === "/enroll/sub.yaml" && request.method === "GET") {
      const node = findNodeByBearer(config.dataDir, request), sub = await readSub(config.dataDir);
      if (!node || node.proxyMode === "direct" || !sub?.raw) {
        return new Response("Not found", { status: 404 });
      }
      return new Response(sub.raw, { headers: { "content-type": "text/yaml" } });
    }
    if (url.pathname === "/enroll/mihomo.yaml" && request.method === "GET") {
      if (!findNodeByBearer(config.dataDir, request)) {
        return new Response("Not found", { status: 404 });
      }
      return new Response(mihomoConfig(config.publicUrl, (await readSub(config.dataDir))?.url),
        { headers: { "content-type": "text/yaml" } });
    }
    if (url.pathname === "/enroll/rrclone.conf" && request.method === "GET") {
      const node = findNodeByBearer(config.dataDir, request);
      if (!node || node.tier !== "trusted") return new Response("Not found", { status: 404 });
      return await fileRes(join(config.dataDir, "gdrive-rrclone.conf"), "text/plain") ??
        new Response("Not found", { status: 404 });
    }
    if (url.pathname === "/fleet/tokens" && request.method === "POST") {
      if (!isAdmin(request, config.adminSecret)) return new Response("Forbidden", { status: 403 });
      const body = await parseBody(request);
      const tier = body.tier === "trusted" ? "trusted" : "shared";
      const proxyMode = body.proxyMode === "direct" ? "direct" : "clash";
      const token = randomBytes(24).toString("hex");
      const tokens = loadTokens(config.dataDir);
      tokens[token] = {
        tier, nodeId: body.nodeId || undefined, proxyMode, expiresAt: Date.now() + TOKEN_TTL_MS,
      };
      saveTokens(config.dataDir, tokens);
      const pub = config.publicUrl;
      const joinCommand = 'curl -fsSL "' + pub + '/enroll.sh" | FLEET_URL="' + pub +
        '" FLEET_ENROLLMENT_TOKEN="' + token + '" sh';
      return request.headers.get("accept")?.includes("text/html")
        ? fleetPage(config, true, joinCommand)
        : jsonRes({ token, tier, joinCommand });
    }
    if (url.pathname.startsWith("/fleet/revoke/") && request.method === "POST") {
      if (!isAdmin(request, config.adminSecret)) return new Response("Forbidden", { status: 403 });
      const id = url.pathname.split("/").pop() || "";
      if (!/^[a-zA-Z0-9._-]+$/.test(id)) return new Response("Invalid node id", { status: 400 });
      const path = join(config.dataDir, "nodes", id + ".json");
      const manifest = JSON.parse(await readFile(path, "utf8").catch(() => "{}"));
      if (manifest.cliproxyKey) {
        await fetch(config.cliproxyEndpoint + "/v0/management/keys", {
          method: "DELETE",
          headers: { authorization: "Bearer " + config.cliproxyMgmtSecret,
            "content-type": "application/json" },
          body: JSON.stringify({ key: manifest.cliproxyKey }),
        }).catch(() => {});
      }
      if (manifest.paseoHostRegId) await execCmd(["paseo", "host", "rm", manifest.paseoHostRegId]);
      if (manifest.easyTierCredId) {
        await execCmd(["/opt/easytier/easytier-cli", "credential", "revoke",
          manifest.easyTierCredId]);
      }
      await rm(path, { force: true });
      return jsonOrRedirect(request, { revoked: id });
    }
    if (url.pathname === "/fleet" && request.method === "GET") {
      if (!isAdmin(request, config.adminSecret)) {
        return request.headers.get("accept")?.includes("text/html")
          ? htmlRes(loginHtml()) : new Response("Forbidden", { status: 403 });
      }
      return fleetPage(config);
    }
    return new Response("Not found", { status: 404 });
  };
}

const fleetPage = async (cfg: AppConfig, showJoin = false, joinCmd = ""): Promise<Response> => {
  const nodes = readNodes(cfg.dataDir), sub = await readSub(cfg.dataDir);
  const rows = nodes.map((node) => {
    const id = escapeHtml(String(node.nodeId ?? ""));
    return "<li><b>" + escapeHtml(String(node.hostname ?? id)) + "</b> " +
      escapeHtml(String(node.meshIpv4 ?? "")) + " · " +
      escapeHtml(String(node.tier ?? "shared")) + " · " +
      escapeHtml(String(node.proxyMode ?? "clash")) + ' <form method="post" ' +
      'style="display:inline" action="/fleet/revoke/' + encodeURIComponent(id) +
      '"><button>Revoke</button></form></li>';
  });
  const drive = await Bun.file(join(cfg.dataDir, "gdrive-rrclone.conf")).exists()
    ? "Ready" : "Not configured";
  const joinBox = showJoin
    ? "<aside class=join><b>One-Line Join Command (24h Valid, Linux / macOS)</b>" +
      "<textarea id=jcmd readonly>" + escapeHtml(joinCmd) + "</textarea>" +
      '<button type=button onclick="navigator.clipboard.writeText(jcmd.value)">Copy</button>' +
      "</aside>" : "";
  const html = "<!doctype html><meta charset=utf-8><title>Fleet</title>" +
    "<style>body{background:#0d1117;color:#dbe7f5;font:15px sans-serif}" +
    "main{max-width:960px;margin:auto;padding:2rem}section,.join,details{background:#161b22;" +
    "padding:1.1rem;margin:1rem 0;border:1px solid #30363d;border-radius:10px}" +
    "input,textarea,select,button{background:#21262d;color:inherit;padding:.55rem;" +
    "border:1px solid #30363d;border-radius:6px;margin:.25rem .4rem .25rem 0}" +
    "button{background:#238636;cursor:pointer;font-weight:600}textarea{width:100%;" +
    "box-sizing:border-box;min-height:5rem}.kpi{display:flex;gap:1.5rem;flex-wrap:wrap;" +
    "align-items:center}.join{border-color:#58a6ff}.inline{display:inline}</style>" +
    "<main><h1>Fleet</h1><div class=kpi><span>Nodes: " + nodes.length +
    "</span><span>Clash: " + (sub?.raw ? "Configured" : "Not configured") +
    "</span><span>Drive: " + drive + "</span><form class=inline method=post " +
    'action="/fleet/logout"><button>Logout</button></form></div>' + joinBox +
    '<section><h2>1. Clash Subscription (Mihomo Native)</h2><form method=post ' +
    'action="/fleet/subscription"><input name=url style="width:100%;box-sizing:border-box" ' +
    'placeholder="https://... Clash Subscription URL" value="' +
    escapeHtml(sub?.url ?? "") + '"><textarea name=raw placeholder="Or paste Clash YAML">' +
    escapeHtml(sub?.raw ?? "") + '</textarea><button>Validate & Save</button></form></section>' +
    '<details><summary><b>2. Mint One-Line Join Command</b></summary>' +
    '<form method=post action="/fleet/tokens"><input name=nodeId placeholder="Node alias">' +
    '<select name=tier><option value=trusted>Trusted (Full + Drive)</option>' +
    '<option value=shared>Shared (Isolated)</option></select>' +
    '<select name=proxyMode><option value=clash>Domestic CN (Clash Mihomo)</option>' +
    '<option value=direct>Overseas Direct</option></select>' +
    '<button>Generate Command</button></form></details>' +
    '<section><h2>3. Enrolled Nodes</h2><ul>' + rows.join("") + "</ul></section></main>";
  return htmlRes(html);
};

if (import.meta.main) {
  const config = loadConfig();
  const servers = [Bun.serve({
    hostname: config.fleetHost, port: config.fleetPort, fetch: createFleetHubApp(config),
  })];
  const guard = createLlmGuardHandler(config, (key) => verifyNodeGatewayKey(config.dataDir, key));
  for (const hostname of config.llmGuardHosts) {
    try {
      servers.push(Bun.serve({ hostname, port: config.llmGuardPort, fetch: guard }));
    } catch (error) {
      if (hostname === "127.0.0.1" ||
        (error as NodeJS.ErrnoException).code !== "EADDRNOTAVAIL") throw error;
    }
  }
  const stop = (): void => { for (const server of servers) server.stop(true); process.exit(0); };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
