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
    expect(body.expires_in).toBe(2_592_000);
    // F4: Holding BEGIN IMMEDIATE write lock on oauth.sqlite rejects updateSecret instead of silently swallowing
    const lockDb = new Database(join(dir, "oauth.sqlite"));
    lockDb.exec("BEGIN IMMEDIATE");
    expect(() => app.oauth.updateSecret({ revokeExisting: true })).toThrow();
    lockDb.exec("ROLLBACK");
    lockDb.close();
    // Once unlocked, global revokeExisting invalidates legacy SQLite access & refresh tokens
    app.oauth.updateSecret({ revokeExisting: true });
    expect((await fetch(root + "/mcp", { method: "POST",
      headers: { authorization: `Bearer ${access}`, "content-type": "application/json",
        accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) })).status).toBe(401);
    expect((await fetch(root + "/oauth/token", { method: "POST",
      body: new URLSearchParams({ grant_type: "refresh_token", client_id: clientId,
        refresh_token: refresh }) })).status).toBe(400);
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

describe("Scheme A Stateless HMAC OAuth & LAN-Rescue /fleet APIs", () => {
  test("supports active-active cross-replica code exchange, secret sync, CSRF & SSRF defenses", async () => {
    const dirA = await mkdtemp(join(testRoot, "oauth-rep-a-"));
    const dirB = await mkdtemp(join(testRoot, "oauth-rep-b-"));
    const pA = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const pB = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const portA = pA.port, portB = pB.port;
    pA.stop(true); pB.stop(true);
    const rootA = `http://127.0.0.1:${portA}`, rootB = `http://127.0.0.1:${portB}`;
    const sharedCfg = {
      ...base, adminSecret: "shared-hmac-secret-2026", fleetPort: 0,
      publicUrl: rootA, extraRedirectOrigins: ["http://127.0.0.1"],
    };
    const appA = createVpsMcpApp({
      ...sharedCfg, localNodeId: "us-agent", dataDir: dirA, replicaUrls: [rootB],
    }, { paseoDriverFactory: () => ({ close: () => {} }) });
    const appB = createVpsMcpApp({
      ...sharedCfg, localNodeId: "nas-01", dataDir: dirB, replicaUrls: [rootA],
    }, { paseoDriverFactory: () => ({ close: () => {} }) });
    const srvA = Bun.serve({ hostname: "127.0.0.1", port: portA, fetch: appA.handleFetch });
    const srvB = Bun.serve({ hostname: "127.0.0.1", port: portB, fetch: appB.handleFetch });
    try {
      const redirectUri = "http://127.0.0.1/cb";
      const reg = await fetch(rootA + "/oauth/register", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ redirect_uris: [redirectUri] }),
      }).then((r) => r.json());
      expect(reg.client_id.startsWith("st_")).toBe(true);

      const verifier = "v".repeat(44);
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      const auth = await fetch(rootA + "/oauth/authorize", {
        method: "POST", redirect: "manual",
        body: new URLSearchParams({
          client_id: reg.client_id, redirect_uri: redirectUri,
          code_challenge: challenge, code_challenge_method: "S256",
          passphrase: sharedCfg.adminSecret,
        }),
      });
      const code = new URL(auth.headers.get("location")!).searchParams.get("code")!;

      // Active-active Cloudflare Tunnel: code issued by Replica A is exchanged on Replica B!
      const tokResB = await fetch(rootB + "/oauth/token", {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "authorization_code", client_id: reg.client_id,
          code, redirect_uri: redirectUri, code_verifier: verifier,
        }),
      });
      expect(tokResB.status).toBe(200);
      const tok = await tokResB.json();
      expect(tok.access_token.startsWith("st_")).toBe(true);

      // Replaying the consumed code on EITHER Replica A or Replica B is atomically rejected!
      for (const root of [rootA, rootB]) {
        const replay = await fetch(root + "/oauth/token", {
          method: "POST",
          body: new URLSearchParams({
            grant_type: "authorization_code", client_id: reg.client_id,
            code, redirect_uri: redirectUri, code_verifier: verifier,
          }),
        });
        expect(replay.status).toBe(400);
      }

      // Replica B authenticates & refreshes tokens statelessly
      const mcpB = await fetch(rootB + "/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${tok.access_token}`,
          "content-type": "application/json", accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(mcpB.status).toBe(200);

      const adminHdr = {
        authorization: `Bearer ${sharedCfg.adminSecret}`, "content-type": "application/json",
      };

      // Rotate secret & revoke older tokens on Replica A -> automatically syncs to Replica B!
      const rot = await fetch(rootA + "/fleet/api/oauth", {
        method: "POST", headers: adminHdr,
        body: JSON.stringify({ newSecret: "rotated-vault-secret-2026", revokeExisting: true }),
      });
      expect(rot.status).toBe(200);

      // Old token immediately fails on BOTH Replica A AND Replica B!
      for (const root of [rootA, rootB]) {
        const oldMcp = await fetch(root + "/mcp", {
          method: "POST",
          headers: {
            authorization: `Bearer ${tok.access_token}`,
            "content-type": "application/json", accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
        });
        expect(oldMcp.status).toBe(401);
      }

      // Token minted on Replica A with new secret works on BOTH Replica A and Replica B!
      const minted = await fetch(rootA + "/fleet/api/oauth", {
        method: "POST",
        headers: {
          authorization: "Bearer rotated-vault-secret-2026", "content-type": "application/json",
        },
        body: JSON.stringify({ mintStatic: true }),
      }).then((r) => r.json());
      for (const root of [rootA, rootB]) {
        const okMcp = await fetch(root + "/mcp", {
          method: "POST",
          headers: {
            authorization: `Bearer ${minted.accessToken}`,
            "content-type": "application/json", accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
        });
        expect(okMcp.status).toBe(200);
      }

      // Same-millisecond monotonic revocation
      const tBefore = appA.oauth.mintStaticAccessToken();
      appA.oauth.updateSecret({ revokeExisting: true });
      const tAfter = appA.oauth.mintStaticAccessToken();
      expect(appA.oauth.verifyBearer(new Request("http://x/mcp", {
        headers: { authorization: `Bearer ${tBefore}` },
      }))).toBe(false);
      expect(appA.oauth.verifyBearer(new Request("http://x/mcp", {
        headers: { authorization: `Bearer ${tAfter}` },
      }))).toBe(true);

      // Cross-port & missing-CSRF defenses on /fleet/api/* and all HTML form endpoints
      const cookieHdr = { cookie: "VPS_MCP_ADMIN_SECRET=rotated-vault-secret-2026" };
      for (const ep of [
        "/fleet/api/oauth", "/fleet/subscription", "/fleet/tokens",
        "/fleet/revoke/node-a", "/fleet/logout",
      ]) {
        const noCsrfForm = await fetch(rootA + ep, {
          method: "POST", headers: cookieHdr, body: new URLSearchParams({ tier: "trusted" }),
        });
        expect(noCsrfForm.status).toBe(403);
        const crossPortJson = await fetch(rootA + ep, {
          method: "POST",
          headers: {
            ...cookieHdr, "content-type": "application/json", origin: "http://127.0.0.1:3000",
          },
          body: JSON.stringify({ mintStatic: true }),
        });
        expect(crossPortJson.status).toBe(403);
      }

      // SSRF defense on /fleet/subscription (IPv6 loopback, mapped IPv6, CGNAT, 127.1, nip.io)
      const rotHdr = {
        authorization: "Bearer rotated-vault-secret-2026", "content-type": "application/json",
      };
      for (const ssrfUrl of [
        "https://[::1]/sub.yaml",
        "https://[::ffff:127.0.0.1]/sub.yaml",
        "https://100.64.0.10/sub.yaml",
        "https://127.1/sub.yaml",
        "https://010.146.0.1/sub.yaml",
        "https://012.146.0.1/sub.yaml",
        "https://0x7f000001/sub.yaml",
        "https://example.com:0443/sub.yaml",
        "https://example.com:1e2/sub.yaml",
        "https://127.0.0.1.nip.io/sub.yaml",
      ]) {
        const res = await fetch(rootA + "/fleet/subscription", {
          method: "POST", headers: rotHdr, body: JSON.stringify({ url: ssrfUrl }),
        });
        expect(res.status).toBe(400);
      }

      // Zone-0 bitwise CIDR, non-canonical IPv4, YAML scalar & keyword locks
      const { validateEgressPolicy, defaultEgressPolicy, compileMihomoYaml } = await import(
        "../src/net-policy.ts"
      );
      const basePol = defaultEgressPolicy();
      for (const badRule of [
        { type: "IP-CIDR", match: "0.0.0.0/0", target: "PROXY" },
        { type: "IP-CIDR", match: "128.0.0.0/1", target: "PROXY" },
        { type: "IP-CIDR", match: "169.254.0.0/16", target: "PROXY" },
        { type: "DOMAIN", match: "127.1", target: "PROXY" },
        { type: "DOMAIN", match: "010.146.0.1", target: "PROXY" },
        { type: "DOMAIN", match: "localhost..", target: "PROXY" },
        { type: "DOMAIN", match: "127.0.0.1.nip.io", target: "PROXY" },
        { type: "DOMAIN", match: "x: y", target: "PROXY" },
        { type: "DOMAIN", match: "evil.com # c", target: "PROXY" },
        { type: "DOMAIN-KEYWORD", match: "local", target: "PROXY" },
        { type: "DOMAIN-KEYWORD", match: "nas-01.local", target: "PROXY" },
        { type: "DOMAIN-KEYWORD", match: "lan", target: "PROXY" },
        { type: "DOMAIN-KEYWORD", match: "internal", target: "PROXY" },
        { type: "DOMAIN-KEYWORD", match: "home.arpa", target: "PROXY" },
        { type: "DOMAIN-KEYWORD", match: "router.home.arpa", target: "PROXY" },
        { type: "DOMAIN-KEYWORD", match: "ocalhost", target: "PROXY" },
      ] as const) {
        expect(() => validateEgressPolicy({ ...basePol, rules: [badRule] })).toThrow();
      }
      expect(() => validateEgressPolicy({
        ...basePol,
        lanes: [...basePol.lanes, { id: "fleet_a", strategy: "select" }],
      })).toThrow("duplicate lane id");
      for (const badTun of ["010.146.0.1:8790", "127.1:15888", "23.230.253.198:1e2"]) {
        expect(() => validateEgressPolicy({
          ...basePol,
          lanes: [...basePol.lanes, {
            id: "BAD_T", strategy: "select", localPort: 21020, tunnelTarget: badTun,
          }],
        })).toThrow();
      }
      const okPol = validateEgressPolicy({
        ...basePol,
        rules: [
          ...basePol.rules,
          { type: "DOMAIN-KEYWORD", match: "golang", target: "AI_US_JP" },
          { type: "IP-CIDR", match: "8.8.8.0/24", target: "FLEET_B", noResolve: false },
        ],
      });
      const yaml = compileMihomoYaml(okPol, { publicUrl: rootA });
      expect(yaml).toContain('"IP-CIDR,0.0.0.0/8,DIRECT,no-resolve"');
      expect(yaml).toContain('"IP-CIDR,8.8.8.0/24,FLEET_B"');
      // F1: Leading/trailing & internal ASCII control character rejection in rule match and lane filters
      for (const badM of ["app\u0000name", "\tapp\n", "app\r"]) {
        expect(() => validateEgressPolicy({
          ...basePol, rules: [{ type: "PROCESS-NAME", match: badM, target: "PROXY" }],
        })).toThrow();
      }
      expect(() => validateEgressPolicy({
        ...basePol, lanes: [{ id: "PROXY", strategy: "url-test", filter: "\tfoo\n" }],
      })).toThrow();
      // Astra-2: upsertRule deduplicates trailing-dot domain updates
      await appA.targets.dispatch("net.upsertRule", [{ type: "DOMAIN", match: "a.example.com", target: "FLEET_A" }], []);
      const dedupPol = (await appA.targets.dispatch("net.upsertRule", [{ type: "DOMAIN", match: "a.example.com.", target: "FLEET_B" }], [])) as any;
      expect(dedupPol.rules.filter((r: any) => r.match === "a.example.com").length).toBe(1);
      expect(dedupPol.rules.find((r: any) => r.match === "a.example.com").target).toBe("FLEET_B");
      // F3 & F7: Stateless st_ refresh/access revocation via /oauth/revoke across replicas + expires_in
      const reg2 = await fetch(rootA + "/oauth/register", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ redirect_uris: [redirectUri] }),
      }).then((r) => r.json());
      const auth2 = await fetch(rootA + "/oauth/authorize", {
        method: "POST", redirect: "manual",
        body: new URLSearchParams({
          client_id: reg2.client_id, redirect_uri: redirectUri,
          code_challenge: challenge, code_challenge_method: "S256",
          passphrase: "rotated-vault-secret-2026",
        }),
      });
      const code2 = new URL(auth2.headers.get("location")!).searchParams.get("code")!;
      const tok2 = await fetch(rootA + "/oauth/token", {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "authorization_code", client_id: reg2.client_id,
          code: code2, redirect_uri: redirectUri, code_verifier: verifier,
        }),
      }).then((r) => r.json());
      expect(tok2.expires_in).toBe(2_592_000);
      await fetch(rootA + "/oauth/revoke", {
        method: "POST", body: new URLSearchParams({ token: tok2.refresh_token }),
      });
      for (const root of [rootA, rootB]) {
        const refAfterRev = await fetch(root + "/oauth/token", {
          method: "POST",
          body: new URLSearchParams({
            grant_type: "refresh_token", client_id: reg2.client_id,
            refresh_token: tok2.refresh_token,
          }),
        });
        expect(refAfterRev.status).toBe(400);
      }
      // F5: Subscription fetch blocks 3xx redirect to private/loopback URL
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async (input: any, init?: any) => {
        const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (u === "https://sub.example.com/clash.yaml") {
          return new Response(null, { status: 302, headers: { location: "https://127.0.0.1/evil.yaml" } });
        }
        return origFetch(input, init);
      }) as typeof fetch;
      try {
        const redirRes = await fetch(rootA + "/fleet/subscription", {
          method: "POST", headers: rotHdr,
          body: JSON.stringify({ url: "https://sub.example.com/clash.yaml" }),
        });
        expect(redirRes.status).toBe(400);
      } finally {
        globalThis.fetch = origFetch;
      }
      // F6: Long Unix socket path (>= 92 bytes where parent/.s<pid>/s > 100 bytes) stages atomically via dirfd
      const { serveUnixSocket } = await import("../src/agent.ts");
      const longDir = join(dirA, "d".repeat(Math.max(10, 88 - dirA.length)));
      const longSock = join(longDir, "agent.sock");
      const ac = new AbortController();
      const lsn = await serveUnixSocket(longSock, ac.signal);
      expect(Boolean(lsn)).toBe(true);
      ac.abort();
      // F2a: Concurrent updateSecretCluster across Replica A & Replica B never diverges
      await Promise.allSettled([
        appA.oauth.updateSecretCluster({ newSecret: "conc-secret-alpha-2026" }),
        appB.oauth.updateSecretCluster({ newSecret: "conc-secret-beta-2026" }),
      ]);
      await appA.oauth.pushReconcile();
      await appB.oauth.pushReconcile();
      expect(appA.oauth.activeSecret()).toBe(appB.oauth.activeSecret());
      // F2c: Dropped Phase-2 commit converges actively via pushReconcile() using prior known secret
      const origF2 = globalThis.fetch;
      let dropCommit = true;
      globalThis.fetch = (async (input: any, init?: any) => {
        const bodyStr = typeof init?.body === "string" ? init.body : "";
        if (dropCommit && bodyStr.includes('"op":"commit"')) {
          return new Response("lost", { status: 503 });
        }
        return origF2(input, init);
      }) as typeof fetch;
      try {
        await expect(appA.oauth.updateSecretCluster({ newSecret: "post-lost-commit-sec-2026" }))
          .rejects.toThrow("commit incomplete");
        dropCommit = false;
      } finally {
        globalThis.fetch = origF2;
      }
      expect(await appA.oauth.pushReconcile()).toBe(true);
      expect(appB.oauth.activeSecret()).toBe("post-lost-commit-sec-2026");
      const curSharedSec = appA.oauth.activeSecret();

      // F3b: Access token /oauth/revoke returns 503 when peer sync fails, then converges on recovery
      const accToRev = appA.oauth.mintStaticAccessToken();
      const savedF = globalThis.fetch;
      let blockSync = true;
      globalThis.fetch = (async (input: any, init?: any) => {
        const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (blockSync && u.includes("/oauth/internal-sync")) return new Response("err", { status: 503 });
        return savedF(input, init);
      }) as typeof fetch;
      try {
        const rev503 = await appA.handleFetch(new Request(rootA + "/oauth/revoke", {
          method: "POST", body: new URLSearchParams({ token: accToRev }),
        }));
        expect(rev503.status).toBe(503);
        blockSync = false;
      } finally {
        globalThis.fetch = savedF;
      }
      const mcpAfterRecover = await fetch(rootB + "/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${accToRev}`,
          "content-type": "application/json", accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" }),
      });
      expect(mcpAfterRecover.status).toBe(401);

      // F2b: Unreachable replica fails prepare with zero side effects & preserves prior secret
      srvB.stop(true);
      const failRot = await fetch(rootA + "/fleet/api/oauth", {
        method: "POST",
        headers: { authorization: `Bearer ${curSharedSec}`, "content-type": "application/json" },
        body: JSON.stringify({ newSecret: "should-not-commit-secret", revokeExisting: true }),
      });
      expect(failRot.status).toBe(400);
      expect(appA.oauth.activeSecret()).toBe(curSharedSec);
    } finally {
      srvA.stop(true); srvB.stop(true);
      await appA.close(); await appB.close();
    }
  });
});
