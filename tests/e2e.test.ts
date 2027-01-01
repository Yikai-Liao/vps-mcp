import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig } from "../src/config.ts";
import { createLlmGuardHandler } from "../src/llm-guard.ts";
import { createFleetHubApp } from "../src/enroll.ts";
import { createVpsMcpApp } from "../src/server.ts";
import { CodeModeRunner } from "../src/runner.ts";

const repoRoot = join(import.meta.dir, "..");
const testRoot = join(tmpdir(), "vps-mcp-next-tmp");
mkdirSync(testRoot, { recursive: true });

const config = loadConfig({
  VPS_MCP_AUTH_MODE: "none",
  VPS_MCP_DATA_DIR: join(testRoot, "e2e-data"),
  VPS_DEFAULT_CWD: repoRoot,
});

describe("behavioral integration", () => {
  test("worker timeout preempts an infinite loop", async () => {
    const runner = new CodeModeRunner({
      config,
      operations: { catalog: [], call: async () => { throw new Error("unexpected RPC"); } },
    });
    const started = Date.now();
    const result = await runner.run("while (true) {}", { timeoutMs: 300 }) as {
      ok: boolean;
      error?: string;
    };
    expect(result.ok).toBe(false);
    expect(result.error).toBe("Timed out");
    expect(Date.now() - started).toBeLessThan(3000);
  });

  test("LLM guard rejects management and traversal paths", async () => {
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ ok: true }),
    });
    const handler = createLlmGuardHandler(
      { ...config, cliproxyEndpoint: `http://127.0.0.1:${upstream.port}` },
      (key) => key === "gateway-key",
    );
    try {
      for (const path of [
        "/v0/management/api-keys",
        "/v0/%6danagement/api-keys",
        "/v0/%6Danagement/api-keys",
        "/v1/../v0/management",
        "/v8/management/config",
      ]) {
        const response = await handler(new Request(`http://localhost${path}`, {
          headers: { authorization: "Bearer gateway-key" },
        }));
        expect(response.status).toBe(403);
      }
      for (const path of ["/v1/models", "/responses"]) {
        const response = await handler(new Request(`http://localhost${path}`, {
          headers: { authorization: "Bearer gateway-key" },
        }));
        expect(response.status).toBe(200);
      }
    } finally {
      upstream.stop(true);
    }
  });

  test("MCP app proxies enrollment and fleet UI but handles fleet websocket locally", async () => {
    const dataDir = mkdtempSync(join(testRoot, "proxy-"));
    const fleetConfig = { ...config, dataDir, adminSecret: "test-admin-secret" };
    const fleet = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: createFleetHubApp(fleetConfig),
    });
    const app = createVpsMcpApp({ ...fleetConfig, fleetPort: fleet.port ?? 0 }, {
      paseoDriverFactory: () => ({}),
    });
    const mcp = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: app.handleFetch,
    });
    try {
      const base = "http://127.0.0.1:" + mcp.port;
      const enrollment = await fetch(base + "/enroll.sh");
      expect(enrollment.status).toBe(200);
      expect(await enrollment.text()).toContain("FLEET_ENROLLMENT_TOKEN");
      const dashboard = await fetch(base + "/fleet", {
        headers: { authorization: "Bearer test-admin-secret" },
      });
      expect(dashboard.status).toBe(200);
      expect(await dashboard.text()).toContain("<h1>Fleet</h1>");
      const websocket = await fetch(base + "/fleet/ws");
      expect(websocket.status).toBe(401);
    } finally {
      mcp.stop(true);
      await app.close();
      fleet.stop(true);
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("LLM guard accepts flk keys and replaces upstream bearer auth", async () => {
    let upstreamUrl = "";
    let upstreamAuthorization = "";
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => {
        upstreamUrl = request.url;
        upstreamAuthorization = request.headers.get("authorization") ?? "";
        return Response.json({ ok: true });
      },
    });
    const handler = createLlmGuardHandler({
      ...config,
      cliproxyEndpoint: "http://127.0.0.1:" + upstream.port,
      cliproxyApiKey: "cliproxy-secret",
    }, (key) => key.startsWith("flk_"));
    try {
      const headerRequest = await handler(new Request(
        "http://localhost/v1/models?keep=yes",
        { headers: { authorization: "Bearer flk_node-key" } },
      ));
      expect(headerRequest.status).toBe(200);
      expect(upstreamAuthorization).toBe("Bearer cliproxy-secret");
      expect(new URL(upstreamUrl).search).toBe("?keep=yes");
      const queryRequest = await handler(new Request(
        "http://localhost/v1/chat/completions?key=flk_query-key&keep=yes",
      ));
      expect(queryRequest.status).toBe(200);
      expect(new URL(upstreamUrl).search).toBe("?keep=yes");
    } finally {
      upstream.stop(true);
    }
  });

  test("enroll.sh downloads, claims, configures, and stores credentials securely", async () => {
    const root = mkdtempSync(join(testRoot, "enroll-"));
    const home = join(root, "home");
    const dataDir = join(root, "data");
    const depsDir = join(dataDir, "deps");
    const binDir = join(root, "bin");
    mkdirSync(home, { recursive: true });
    mkdirSync(depsDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    for (const command of ["curl", "uname", "sed", "mkdir", "chmod", "grep", "touch", "rm", "mv"]) {
      const path = Bun.which(command);
      if (path) symlinkSync(path, join(binDir, command));
    }
    const executable = join(depsDir, "fleet-agent-linux-amd64");
    writeFileSync(executable, "#!/bin/sh\nexit 0\n");
    chmodSync(executable, 0o700);
    const fleetConfig = { ...config, dataDir, adminSecret: "test-admin-secret" };
    const fleet = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: createFleetHubApp(fleetConfig),
    });
    try {
      const tokenResponse = await fetch("http://127.0.0.1:" + fleet.port + "/fleet/tokens", {
        method: "POST",
        headers: {
          authorization: "Bearer test-admin-secret",
          "content-type": "application/json",
        },
        body: JSON.stringify({ tier: "trusted" }),
      });
      const { token } = await tokenResponse.json() as { token: string };
      const enrollProcess = Bun.spawn(["/bin/sh", "scripts/enroll.sh"], {
        cwd: repoRoot,
        env: {
          ...globalThis.process.env,
          HOME: home,
          FLEET_URL: "http://127.0.0.1:" + fleet.port,
          FLEET_ENROLLMENT_TOKEN: token,
          TMPDIR: tmpdir(),
          PATH: binDir,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exitCode, stdout, stderr] = await Promise.all([
        enrollProcess.exited,
        new Response(enrollProcess.stdout).text(),
        new Response(enrollProcess.stderr).text(),
      ]);
      expect(exitCode, stderr || stdout).toBe(0);
      const configDir = join(home, ".config/vps-fleet");
      const envPath = join(configDir, "node.env");
      const nodeEnv = readFileSync(envPath, "utf8");
      expect(nodeEnv).toMatch(/^NODE_ID=.+$/m);
      expect(nodeEnv).toMatch(/^NODE_TOKEN=.+$/m);
      expect(nodeEnv).toMatch(/^FLEET_HUB_WS=ws:\/\//m);
      expect(nodeEnv).toMatch(/^GATEWAY_KEY=flk_.+$/m);
      expect((await Bun.file(envPath).stat()).mode & 0o777).toBe(0o600);
      expect(await Bun.file(join(configDir, "claim.json")).exists()).toBe(false);
      expect(await Bun.file(join(configDir, "fleet-agent")).exists()).toBe(true);
      expect(readFileSync(join(home, ".codex/config.toml"), "utf8"))
        .toContain("# BEGIN VPS FLEET");
    } finally {
      fleet.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("browser login, Mihomo Clash subscription hosting, and /fleet/llm/v1 proxy", async () => {
    const dataDir = mkdtempSync(join(testRoot, "console-"));
    const upstream = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch: (req) => Response.json({ url: new URL(req.url).pathname, auth: req.headers.get("authorization") }),
    });
    const guardCfg = { ...config, dataDir, adminSecret: "test-admin-secret",
      cliproxyEndpoint: `http://127.0.0.1:${upstream.port}`, cliproxyApiKey: "cpa_live_secret" };
    const guard = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch: createLlmGuardHandler(guardCfg, (key) => key.startsWith("flk_")),
    });
    const fleet = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch: createFleetHubApp(guardCfg),
    });
    const { createVpsMcpApp } = await import("../src/server.ts");
    const mcpApp = createVpsMcpApp({
      ...guardCfg, fleetHost: "127.0.0.1", fleetPort: fleet.port!, llmGuardPort: guard.port!,
    });
    const mcp = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: mcpApp.handleFetch });
    try {
      const base = `http://127.0.0.1:${mcp.port}`;
      const unauthHtml = await fetch(`${base}/fleet`, { headers: { accept: "text/html" } });
      expect(unauthHtml.status).toBe(200);
      expect(await unauthHtml.text()).toContain("action=\"/fleet/login\"");
      const loginRes = await fetch(`${base}/fleet/login`, {
        method: "POST", redirect: "manual",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "secret=test-admin-secret",
      });
      expect(loginRes.status).toBe(303);
      const cookie = loginRes.headers.get("set-cookie") ?? "";
      expect(cookie).toContain("VPS_MCP_ADMIN_SECRET=test-admin-secret");
      const clashYaml = "proxies:\n  - { name: hk1, type: ss, server: 1.2.3.4, port: 8388, cipher: aes-128-gcm, password: pw }\n";
      const subRes = await fetch(`${base}/fleet/subscription`, {
        method: "POST", headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ raw: clashYaml }),
      });
      expect(subRes.status).toBe(200);
      const tokRes = await fetch(`${base}/fleet/tokens`, {
        method: "POST", headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ nodeId: "cn-box", tier: "shared", proxyMode: "clash" }),
      });
      const { token, joinCommand } = await tokRes.json() as { token: string; joinCommand: string };
      expect(joinCommand).toContain("FLEET_ENROLLMENT_TOKEN=");
      const claimRes = await fetch(`${base}/enroll/claim`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ enrollmentToken: token }),
      });
      const claim = await claimRes.json() as { nodeToken: string; gatewayKey: string };
      const mihomoYaml = await fetch(`${base}/enroll/mihomo.yaml`, {
        headers: { authorization: `Bearer ${claim.nodeToken}` },
      }).then((r) => r.text());
      expect(mihomoYaml).toContain("mixed-port: 21003");
      const subOut = await fetch(`${base}/enroll/sub.yaml`, {
        headers: { authorization: `Bearer ${claim.nodeToken}` },
      }).then((r) => r.text());
      expect(subOut).toContain("cipher: aes-128-gcm");
      const llmRes = await fetch(`${base}/fleet/llm/v1/models`, {
        headers: { authorization: `Bearer ${claim.gatewayKey}` },
      });
      expect(llmRes.status).toBe(200);
      expect(await llmRes.json()).toEqual({ url: "/v1/models", auth: "Bearer cpa_live_secret" });
    } finally {
      await mcpApp.close();
      mcp.stop(true);
      fleet.stop(true);
      guard.stop(true);
      upstream.stop(true);
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
