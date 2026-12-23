import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { RpcHub } from "../src/rpc-hub.ts";
import { sha256Hex } from "../src/config.ts";
import type { AppConfig } from "../src/config.ts";

const active: Array<{ server: ReturnType<typeof Bun.serve>; hub: RpcHub; dir: string }> = [];

async function setup(graceMs = 100) {
  const dir = await mkdtemp(join(tmpdir(), "vps-mcp-uplink-"));
  await mkdir(join(dir, "nodes"));
  const token = "uplink-test-token";
  await Bun.write(join(dir, "nodes/node.json"), JSON.stringify({
    nodeId: "node", tokenSha256: sha256Hex(token),
  }));
  const config = {
    host: "127.0.0.1", mcpHosts: ["127.0.0.1"], port: 0,
    fleetHost: "127.0.0.1", fleetPort: 0, llmGuardHosts: [],
    llmGuardPort: 0, publicUrl: "http://127.0.0.1", dataDir: dir,
    localAgentSocket: join(dir, "missing.sock"), defaultCwd: dir,
    heavyBuildCmd: "", maxJobs: 4, authMode: "none", adminSecret: "",
    extraRedirectOrigins: [], paseoEndpoint: "", cliproxyEndpoint: "",
    cliproxyMgmtSecret: "", maxOutputChars: 1000,
  } satisfies AppConfig;
  const hub = new RpcHub(config, graceMs);
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: (req, instance) => hub.handleEdgeUpgrade(
      req,
      instance as Bun.Server<{ nodeId: string; laneId: string }>,
      req.headers.get("x-fleet-lane") ?? "default",
    ) ?? new Response("upgrade"),
    websocket: hub.websocket,
  });
  const ctx = { server, hub, dir };
  active.push(ctx);
  return { ...ctx, token, url: `ws://127.0.0.1:${server.port}/fleet/ws` };
}

function waitOpen(ws: WebSocket) {
  return new Promise<void>((resolve) => {
    if (ws.readyState === WebSocket.OPEN) resolve();
    else ws.addEventListener("open", () => resolve(), { once: true });
  });
}

async function waitOnline(hub: RpcHub) {
  for (let i = 0; i < 100 && !hub.isOnline("node"); i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function connect(url: string, token: string, lane: string) {
  const BunWebSocket = WebSocket as unknown as new (
    url: string, options: Bun.WebSocketOptions,
  ) => WebSocket;
  return new BunWebSocket(url, {
    headers: {
      authorization: `Bearer ${token}`,
      "x-fleet-node": "node",
      "x-fleet-lane": lane,
    },
  });
}

afterEach(async () => {
  for (const item of active.splice(0)) {
    item.server.stop(true);
    item.hub.close();
    await rm(item.dir, { recursive: true, force: true });
  }
});

test("read-only call fails over after lane closes in flight", async () => {
  const setupResult = await setup();
  const a = connect(setupResult.url, setupResult.token, "a");
  const b = connect(setupResult.url, setupResult.token, "b");
  await Promise.all([waitOpen(a), waitOpen(b)]);
  a.onmessage = () => {};
  b.onmessage = (event) => {
    const request = JSON.parse(String(event.data));
    b.send(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { ok: true } }));
  };
  const result = setupResult.hub.call("node", "fs.read");
  a.close();
  expect(await result).toEqual({ ok: true });
  b.close();
});

test("mutating call is never resent after send", async () => {
  const s = await setup();
  const a = connect(s.url, s.token, "a"), b = connect(s.url, s.token, "b");
  await Promise.all([waitOpen(a), waitOpen(b)]);
  let count = 0;
  a.onmessage = () => { count++; a.close(); };
  b.onmessage = () => { count++; };
  const result = s.hub.call("node", "proc.exec");
  await expect(result).rejects.toThrow();
  expect(count).toBe(1);
  b.close();
});

test("offline call waits for lane reconnect", async () => {
  const s = await setup(250);
  const result = s.hub.call("node", "sys.probe");
  const ws = connect(s.url, s.token, "back");
  ws.onmessage = (event) => {
    const request = JSON.parse(String(event.data));
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: true }));
  };
  expect(await result).toBe(true);
  ws.close();
});

test("offline call rejects after grace timeout", async () => {
  const s = await setup(25);
  await expect(s.hub.call("node", "sys.probe")).rejects.toThrow("Target offline: node");
});
