import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { mkdtemp, readFile, readdir } from "node:fs/promises";
const testRoot = join(tmpdir(), "vps-mcp-next-tmp");
mkdirSync(testRoot, { recursive: true });
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig } from "../src/config.ts";
import { createVpsMcpApp } from "../src/server.ts";
import { PiSupervisor } from "../src/pi.ts";
import { createFleetHubApp, verifyNodeGatewayKey } from "../src/enroll.ts";

const base = loadConfig({
  VPS_MCP_ADMIN_SECRET: "test-admin-secret",
  VPS_MCP_DATA_DIR: join(testRoot, "test-data"),
  VPS_DEFAULT_CWD: process.cwd(),
});

describe("OAuth 2.1 PKCE", () => {
  test("registers, authorizes, exchanges and authenticates MCP requests", async () => {
    const dir = await mkdtemp(join(testRoot, "oauth-"));
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = probe.port;
    probe.stop(true);
    const config = { ...base, dataDir: dir, publicUrl: `http://127.0.0.1:${port}`,
      extraRedirectOrigins: ["http://127.0.0.1"] };
    const app = createVpsMcpApp(config, { paseoDriverFactory: () => ({ close: () => {} }) });
    const server = Bun.serve({ hostname: "127.0.0.1", port, fetch: app.handleFetch });
    try {
      const root = `http://127.0.0.1:${server.port}`;
      expect((await fetch(root + "/mcp", { method: "POST",
        headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(401);
      const redirectUri = "http://127.0.0.1/callback";
      const registered = await fetch(root + "/oauth/register", { method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ redirect_uris: [redirectUri] }) }).then((r) => r.json());
      const verifier = "a".repeat(43);
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      const params = new URLSearchParams({ client_id: registered.client_id,
        redirect_uri: redirectUri, response_type: "code", code_challenge: challenge,
        code_challenge_method: "S256", state: "state" });
      const maliciousState = "\"'><script>alert(1)</script>";
      params.set("state", maliciousState);
      const authorizePage = await fetch(root + "/oauth/authorize?" + params)
        .then((response) => response.text());
      expect(authorizePage).toContain("&quot;&#39;&gt;&lt;script&gt;alert(1)&lt;/script&gt;");
      expect(authorizePage).toContain('name="code_challenge_method" value="S256"');
      expect(authorizePage).not.toContain("<script>alert(1)</script>");
      params.set("state", "state");
      const formPage = new URLSearchParams("client_id=" + encodeURIComponent(registered.client_id) +
        "&redirect_uri=" + encodeURIComponent(redirectUri) + "&code_challenge=" + challenge +
        "&code_challenge_method=S256&state=state");
      const formHtml = await fetch(root + "/oauth/authorize?" + formPage).then((r) => r.text());
      expect(formHtml).toContain('name="code_challenge_method" value="S256"');
      const authorized = await fetch(root + "/oauth/authorize", { method: "POST",
        body: new URLSearchParams({ ...Object.fromEntries(formPage), passphrase: config.adminSecret }),
        redirect: "manual" });
      expect(authorized.status).toBe(302);
      const code = new URL(authorized.headers.get("location")!).searchParams.get("code")!;
      const exchange = (codeVerifier: string) => fetch(root + "/oauth/token", { method: "POST",
        body: new URLSearchParams({ grant_type: "authorization_code", client_id: registered.client_id,
          code, redirect_uri: redirectUri, code_verifier: codeVerifier }) });
      expect((await exchange("wrong")).status).toBe(400);
      const tokenResponse = await exchange(verifier);
      expect(tokenResponse.status).toBe(200);
      const access = (await tokenResponse.json()).access_token;
      const mcp = await fetch(root + "/mcp", { method: "POST",
        headers: { authorization: `Bearer ${access}`, "content-type": "application/json",
          accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
      expect(mcp.status).toBe(200);
    } finally {
      server.stop(true);
      await app.close();
    }
  });
});


test("accepts production OAuth database rows without reauthorization", async () => {
  const dir = await mkdtemp(join(testRoot, "oauth-legacy-"));
  const clientId = "existing-client";
  const access = "existing-access-token";
  const refresh = "existing-refresh-token";
  const expires = Math.floor(Date.now() / 1000) + 3600;
  const db = new Database(join(dir, "oauth.sqlite"));
  db.run("CREATE TABLE oauth_clients (client_id TEXT PRIMARY KEY, client_secret_hash TEXT, " +
    "client_name TEXT, redirect_uris TEXT NOT NULL, created_at INTEGER NOT NULL)");
  db.run("CREATE TABLE oauth_codes (code_hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, " +
    "redirect_uri TEXT NOT NULL, code_challenge TEXT NOT NULL, scope TEXT NOT NULL, " +
    "expires_at INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0)");
  db.run("CREATE TABLE oauth_tokens (token_hash TEXT PRIMARY KEY, kind TEXT NOT NULL, " +
    "client_id TEXT NOT NULL, scope TEXT NOT NULL, expires_at INTEGER NOT NULL, " +
    "revoked INTEGER NOT NULL DEFAULT 0, revoked_at INTEGER)");
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  db.query("INSERT INTO oauth_clients VALUES (?, NULL, ?, ?, ?)")
    .run(clientId, "Existing client", JSON.stringify(["http://127.0.0.1/callback"]), expires);
  db.query("INSERT INTO oauth_tokens VALUES (?, 'access', ?, 'mcp', ?, 0, NULL)")
    .run(hash(access), clientId, expires);
  db.query("INSERT INTO oauth_tokens VALUES (?, 'refresh', ?, 'mcp', ?, 0, NULL)")
    .run(hash(refresh), clientId, expires);
  db.close();

  const config = { ...base, dataDir: dir };
  const app = createVpsMcpApp(config, { paseoDriverFactory: () => ({ close: () => {} }) });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.handleFetch });
  try {
    const root = `http://127.0.0.1:${server.port}`;
    const mcp = await fetch(root + "/mcp", { method: "POST",
      headers: { authorization: `Bearer ${access}`, "content-type": "application/json",
        accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    expect(mcp.status).toBe(200);
    const exchanged = await fetch(root + "/oauth/token", { method: "POST",
      body: new URLSearchParams({ grant_type: "refresh_token", client_id: clientId,
        refresh_token: refresh }) });
    expect(exchanged.status).toBe(200);
    const body = await exchanged.json();
    expect(body.access_token).toBeString();
    expect(body.refresh_token).toBeString();
  } finally {
    server.stop(true);
    await app.close();
  }
});

describe("PiSupervisor", () => {
  test("tracks managed sessions and forwards permission selections", async () => {
    const calls: any[] = [];
    const agent = { id: "managed", status: "running", pendingPermissions: [{ id: "p" }] };
    const driver = {
      ensureConnected: () => {},
      fetchAgent: async () => ({ agent }),
      fetchAgentHistory: async () => ({ entries: [{ agent }] }),
      fetchWorkspaces: async () => ({ entries: [] }),
      createAgent: async () => agent,
      respondToPermission: async (id: string, requestId: string, response: any) =>
        calls.push({ id, requestId, response }),
      respondToPermissionAndWait: async (id: string, requestId: string, response: any) =>
        calls.push({ id, requestId, response }),
      cancelAgent: async (id: string) => calls.push({ action: "stop", id }),
      archiveAgent: async (id: string) => calls.push({ action: "archive", id }),
      deleteAgent: async (id: string) => calls.push({ action: "delete", id }),
      close: () => {},
    };
    const supervisor = new PiSupervisor(base, { driverFactory: () => driver });
    await supervisor.dispatch("spawn", [{}]);
    expect(await supervisor.handlePermissionRequest("managed", { type: "tool", requestId: "r" }))
      .toBe(true);
    expect(await supervisor.handlePermissionRequest("external", { type: "tool" })).toBe(false);
    expect(await supervisor.handlePermissionRequest("managed", { type: "question" })).toBe(false);
    await supervisor.dispatch("permit", ["managed", { requestId: "p", behavior: "allow",
      selectedActionId: "action", updatedInput: { answer: 1 } }]);
    expect(calls[1].response.selectedActionId).toBe("action");
    expect(calls[1].response.updatedInput).toEqual({ answer: 1 });
    await supervisor.dispatch("stop", ["managed"]);
    expect(calls.at(-1)).toEqual({ action: "stop", id: "managed" });
    expect(calls.some((call) => call.action === "archive")).toBe(false);
    await expect(supervisor.dispatch("models", [{ target: "unconfigured-edge" }]))
      .rejects.toThrow("Paseo endpoint not configured for target: unconfigured-edge");
    supervisor.close();
  });
});

describe("Fleet control plane", () => {
  test("claims and revokes node manifests", async () => {
    const dir = await mkdtemp(join(testRoot, "fleet-"));
    const proxyMethods: string[] = [];
    const proxy = Bun.serve({ hostname: "127.0.0.1", port: 0,
      fetch: (request) => {
        proxyMethods.push(request.method);
        return Response.json({ ok: true });
      } });
    const config = { ...base, dataDir: dir, cliproxyEndpoint: `http://127.0.0.1:${proxy.port}` };
    const app = createFleetHubApp(config, { execCmd: async () => "credential" });
    const token = await app(new Request("http://fleet/fleet/tokens", { method: "POST",
      headers: { authorization: `Bearer ${config.adminSecret}`, "content-type": "application/json" },
      body: JSON.stringify({ tier: "trusted" }) })).then((r) => r.json());
    const restartedApp = createFleetHubApp(config, { execCmd: async () => "credential" });
    const claimed = await restartedApp(new Request("http://fleet/enroll/claim", { method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enrollmentToken: token.token, nodeId: "node-a",
        hostname: "<script>alert(1)</script>" }) }))
      .then((r) => r.json());
    expect(await verifyNodeGatewayKey(dir, claimed.gatewayKey)).toBe(true);
    const manifest = await readFile(join(dir, "nodes", "node-a.json"), "utf8");
    expect(JSON.parse(manifest).nodeId).toBe("node-a");
    const page = await app(new Request("http://fleet/fleet", {
      headers: { authorization: `Bearer ${config.adminSecret}` } })).then((r) => r.text());
    expect(page).toContain("<details>");
    expect(page).toContain("<form");
    expect(page).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(page).not.toContain("<script>alert(1)</script>");
    const mint = async () => app(new Request("http://fleet/fleet/tokens", { method: "POST",
      headers: { authorization: `Bearer ${config.adminSecret}`, "content-type": "application/json" },
      body: JSON.stringify({ tier: "trusted" }) })).then((response) => response.json());
    const enroll = async (id: string, enrollmentToken: string) => app(new Request(
      "http://fleet/enroll/claim", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ enrollmentToken, nodeId: id, hostname: id }) }))
      .then((response) => response.json());
    const second = await enroll("node-b", (await mint()).token);
    await app(new Request("http://fleet/fleet/revoke/node-a", { method: "POST",
      headers: { authorization: `Bearer ${config.adminSecret}` } }));
    const third = await enroll("node-c", (await mint()).token);
    expect(third.meshIpv4).not.toBe(second.meshIpv4);
    expect(proxyMethods).toContain("DELETE");
    expect((await app(new Request("http://fleet/fleet/revoke/node-b", { method: "POST",
      headers: { authorization: `Bearer ${config.adminSecret}` } }))).status).toBe(200);
    await app(new Request("http://fleet/fleet/revoke/node-c", { method: "POST",
      headers: { authorization: `Bearer ${config.adminSecret}` } }));
    expect(await verifyNodeGatewayKey(dir, claimed.gatewayKey)).toBe(false);
    expect(await readdir(join(dir, "nodes"))).toEqual([]);
    proxy.stop(true);
  });
});
