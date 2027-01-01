import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, type AppConfig } from "../src/config.ts";
import { createVpsMcpApp } from "../src/server.ts";

const admin = "test-admin-secret", passphrase = "random-test-passphrase-".repeat(2);
const token = "memory-role-test-token".repeat(2), base = "http://127.0.0.1:8790";
const uri = "http://127.0.0.1/cb", verifier = "v".repeat(43);
const memory = { url: "https://127.0.0.1:18796/mcp", ca: "unused", token, passphrase };
const names = ["memory_search", "memory_get", "memory_put"];
const env = { VPS_MCP_ADMIN_SECRET: admin, VPS_MCP_CLIPROXY_API_KEY: "test",
  VPS_MCP_EXTRA_REDIRECT_ORIGINS: "http://127.0.0.1", FLEET_HUB_PORT: "0" };
type App = ReturnType<typeof createVpsMcpApp>;
const apps: App[] = [];
let root: string;
beforeEach(() => { root = mkdtempSync(join(process.env.TMPDIR!, "fleet-memory-")); });
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  rmSync(root, { recursive: true, force: true });
});
function start(overrides: Partial<AppConfig> = {}) {
  const app = createVpsMcpApp({ ...loadConfig(env), dataDir: join(root, String(apps.length)),
    memory, ...overrides }, { paseoDriverFactory: () => ({ close() {} }) });
  apps.push(app);
  return app;
}
const headers = (access: string) => ({ authorization: `Bearer ${access}`,
  accept: "application/json, text/event-stream", "content-type": "application/json",
  cookie: "do-not-forward", "x-test": "do-not-forward" });
function post(app: App, path: string, body: Record<string, string>) {
  return app.handleFetch(new Request(base + path, { method: "POST", body: new URLSearchParams(body) }));
}
function rpc(app: App, access: string, method = "tools/list", params = {}, path = "/mcp") {
  return app.handleFetch(new Request(base + path, { method: "POST", headers: headers(access),
    body: JSON.stringify({ jsonrpc: "2.0", id: 33, method, params }) }));
}
const list = async (app: App, access: string) =>
  (await (await rpc(app, access)).json()).result.tools.map((t: any) => t.name);
async function grant(app: App, secret = passphrase) {
  const registration = await app.handleFetch(new Request(base + "/oauth/register", {
    method: "POST", body: JSON.stringify({ redirect_uris: [uri] }) }));
  const { client_id } = await registration.json();
  const auth = await post(app, "/oauth/authorize", { client_id, redirect_uri: uri,
    code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier)
      .digest("base64url"), passphrase: secret, scope: "fleet admin codemode" });
  expect(auth.status).toBe(302);
  const code = new URL(auth.headers.get("location")).searchParams.get("code")!;
  return { grant_type: "authorization_code", code, client_id, redirect_uri: uri,
    code_verifier: verifier, scope: "fleet" };
}
const kind = (raw: string) => JSON.parse(Buffer.from(raw.slice(3).split(".")[0]!, "base64url").toString()).k;

test("discovery, credential-selected OAuth, old Fleet bearer and no memory privilege escalation", async () => {
  const old = start({ memory: undefined }), app = start();
  const legacy = old.oauth.mintStaticAccessToken(600, "memory");
  expect(await list(old, legacy)).toEqual(["codemode"]);
  expect(await list(app, legacy)).toEqual(["codemode", ...names]);
  const unauth = await rpc(app, "invalid");
  expect(unauth.status).toBe(401);
  const metadata = unauth.headers.get("www-authenticate").split('"')[1];
  expect(await (await app.handleFetch(new Request(metadata))).json()).toMatchObject({
    resource: base + "/mcp", authorization_servers: [base] });
  const page = await (await app.handleFetch(new Request(base + "/oauth/authorize"))).text();
  expect(page).toContain('type="password"');
  expect(page).toContain("memory-only");
  expect(page).not.toContain(passphrase);
  expect((await post(app, "/oauth/authorize", { passphrase: "bad", scope: "memory" })).status).toBe(403);
  const fleet = await (await post(app, "/oauth/token", await grant(app, admin))).json();
  expect(kind(fleet.access_token)).toBe("access");
  expect(await list(app, fleet.access_token)).toEqual(["codemode", ...names]);
  const code = await grant(app);
  expect(kind(code.code)).toBe("memory-code");
  expect((await post(old, "/oauth/token", code)).status).toBe(400);
  expect((await post(app, "/oauth/token", { ...code, code_verifier: "bad" })).status).toBe(400);
  const issued = await (await post(app, "/oauth/token", code)).json();
  expect((await post(app, "/oauth/token", code)).status).toBe(400);
  const refresh = { grant_type: "refresh_token", refresh_token: issued.refresh_token,
    client_id: code.client_id, scope: "fleet" };
  expect((await post(old, "/oauth/token", refresh)).status).toBe(400);
  expect((await post(app, "/oauth/token", { ...refresh, client_id: "other" })).status).toBe(400);
  const renewed = await (await post(app, "/oauth/token", refresh)).json();
  for (const { access_token: access, refresh_token, scope } of [issued, renewed]) {
    expect(kind(access)).toBe("memory-access");
    expect(kind(refresh_token)).toBe("memory-refresh");
    expect(scope).toBe("memory");
    expect(await list(app, access)).toEqual(names);
    expect((await rpc(old, access)).status).toBe(401);
    expect((await rpc(app, refresh_token)).status).toBe(401);
    expect(app.oauth.verifyBearer(new Request(base, { headers: headers(access) }))).toBeFalse();
    for (const path of ["/", "/v1/operations"]) {
      expect((await rpc(app, access, "tools/list", {}, path)).status).toBe(401);
    }
    const dashboard = await app.handleFetch(new Request(base + "/fleet/api/dashboard", { headers: headers(access) }));
    expect([401, 403]).toContain(dashboard.status);
    for (const name of ["codemode", "task", "memory_forget", "memory_history", "constructor"]) {
      expect((await (await rpc(app, access, "tools/call", { name, arguments: { code: "return 1" } })).json()).error).toBeDefined();
    }
    expect((await (await rpc(app, access, "tasks/list")).json()).error).toBeDefined();
  }
  expect((await post(app, "/fleet/login", { secret: passphrase })).status).toBe(403);
  await post(app, "/oauth/revoke", { token: issued.refresh_token });
  expect((await post(app, "/oauth/token", refresh)).status).toBe(400);
  await post(app, "/oauth/revoke", { token: issued.access_token });
  expect((await rpc(app, issued.access_token)).status).toBe(401);
  app.oauth.updateSecret({ revokeExisting: true });
  expect((await rpc(app, renewed.access_token)).status).toBe(401);
  expect((await post(app, "/oauth/token", { ...refresh, refresh_token: renewed.refresh_token })).status).toBe(400);
});

test("replica pull checks memory access and refresh revocations before use", async () => {
  const primary = start({ localNodeId: "primary" });
  const peer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: primary.handleFetch });
  try {
    const replica = start({ localNodeId: "replica", replicaUrls: [`http://127.0.0.1:${peer.port}`] });
    const code = await grant(primary);
    const pair = await (await post(replica, "/oauth/token", code)).json();
    expect((await post(primary, "/oauth/token", code)).status).toBe(400);
    expect(await list(replica, pair.access_token)).toEqual(names);
    await post(primary, "/oauth/revoke", { token: pair.access_token });
    await post(primary, "/oauth/revoke", { token: pair.refresh_token });
    expect((await rpc(replica, pair.access_token)).status).toBe(401);
    expect((await post(replica, "/oauth/token", { grant_type: "refresh_token",
      client_id: code.client_id, refresh_token: pair.refresh_token })).status).toBe(400);
  } finally { await peer.stop(true); }
});

test("expired memory access and refresh are rejected", async () => {
  const app = start({ accessTokenTtlSec: -1, refreshTokenTtlSec: -1 });
  const code = await grant(app);
  const pair = await (await post(app, "/oauth/token", code)).json();
  expect((await rpc(app, pair.access_token)).status).toBe(401);
  expect((await post(app, "/oauth/token", { grant_type: "refresh_token",
    client_id: code.client_id, refresh_token: pair.refresh_token })).status).toBe(400);
});

function certificate(name: string) {
  const caFile = join(root, name + ".pem"), key = join(root, name + ".key");
  const proc = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt",
    "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", "/CN=localhost",
    "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", caFile]);
  expect(proc.exitCode).toBe(0);
  return { caFile, cert: readFileSync(caFile, "utf8"), key: readFileSync(key, "utf8") };
}
test("private CA, isolated POST, strict allowlist, backend failures and trusted loopback", async () => {
  const { caFile, cert, key } = certificate("test");
  const seen: any[] = [];
  let mode = "ok";
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: { cert, key },
    async fetch(req) {
      seen.push({ headers: req.headers, path: new URL(req.url).pathname, body: await req.json() });
      if (mode === "redirect") return Response.redirect(req.url + "/unexpected", 307);
      if (mode === "bad") return new Response(token, { status: 502 });
      return Response.json({ jsonrpc: "2.0", id: 1, result: { structuredContent: { ok: true, data: 42 } } });
    } });
  try {
    const file = join(root, "memory.json"), url = `https://127.0.0.1:${server.port}/mcp`;
    const config = { ...env, VPS_MCP_MEMORY_FILE: file };
    const save = (extra = {}) => writeFileSync(file, JSON.stringify({ url, caFile, token, ...extra }), { mode: 0o600 });
    save();
    expect(() => loadConfig(config)).toThrow("VPS_MCP_MEMORY_FILE");
    const local = start({ memory: loadConfig({ ...config, VPS_MCP_AUTH_MODE: "none" }).memory, authMode: "none" });
    expect(await list(local, "")).toEqual(["codemode", ...names]);
    for (const bad of [url.replace("https:", "http:"), url + "?x", url + "/rpc"]) {
      save({ url: bad, passphrase });
      expect(() => loadConfig(config)).toThrow("VPS_MCP_MEMORY_FILE");
    }
    save({ passphrase });
    chmodSync(file, 0o644);
    expect(() => loadConfig(config)).toThrow("VPS_MCP_MEMORY_FILE");
    chmodSync(file, 0o600);
    const app = start({ memory: loadConfig(config).memory });
    const access = (await (await post(app, "/oauth/token", await grant(app))).json()).access_token;
    const call = async (params: any, target = app) => (await (await rpc(target, access, "tools/call", params)).json());
    for (const params of [{ name: "memory_search", task: {} }, { name: "memory_search", arguments: { source: "evil" } },
      { name: "memory_get", arguments: {} }, { name: "memory_put", arguments: { id: "bad", base: -1 } }]) {
      expect((await call(params)).error).toBeDefined();
    }
    expect(seen).toHaveLength(0);
    for (const [index, args] of [{}, { id: "x" }, { id: "x", text: "text", base: 0, topics: ["test"] }].entries()) {
      const params = { name: names[index], arguments: args };
      expect((await call({ ...params, _meta: { test: "private" } })).result.structuredContent).toEqual({ ok: true, data: 42 });
      const last = seen.at(-1);
      expect(last.path).toBe("/mcp");
      expect(last.body).toEqual({ jsonrpc: "2.0", id: 1, method: "tools/call", params });
      expect(last.headers.get("authorization")).toBe(`Bearer ${token}`);
      expect(last.headers.has("cookie")).toBeFalse();
      expect(last.headers.has("x-test")).toBeFalse();
    }
    const params = { name: "memory_search" };
    const wrongCA = start({ memory: { ...app.config.memory!, ca: certificate("other").cert } });
    expect((await call(params, wrongCA)).result.isError).toBeTrue();
    expect(seen).toHaveLength(3);
    for (mode of ["bad", "redirect"]) {
      const failure = await call(params);
      expect(failure.result.isError).toBeTrue();
      expect(JSON.stringify(failure)).not.toContain(token);
    }
    expect(seen).toHaveLength(5);
    expect(await list(local, "")).toEqual(["codemode", ...names]);
    expect((await (await rpc(local, "", "tools/call", { name: "codemode", arguments: { code: "return 42" } })).json()).result.content[0].text).toBe("42");
    expect(seen).toHaveLength(5);
  } finally { await server.stop(true); }
});
