import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { RpcHub } from "../src/rpc-hub.ts";

const originalPath = process.env.PATH;
let dir: string, hub: RpcHub | undefined;
const legacy = { id: "node", sshHosts: ["user@edge"], remoteSocket: "/run/agent.sock" };

function config(...peers: unknown[]) {
  const file = join(dir, "peers.json");
  writeFileSync(file, JSON.stringify({ peers }));
  return loadConfig({
    VPS_MCP_PEERS_FILE: file, VPS_MCP_DATA_DIR: dir, VPS_MCP_AUTH_MODE: "none",
    VPS_MCP_CLIPROXY_API_KEY: "test",
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "legacy-"));
  const ssh = join(dir, "ssh");
  writeFileSync(ssh, `#!/bin/sh\nexec "${process.execPath}" "$0.js" "$@"\n`);
  writeFileSync(`${ssh}.js`, `
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2), host = args.at(-1);
const [unix, remote] = args[args.indexOf("-L") + 1].split(":");
function record(data) {
  appendFileSync(import.meta.dir + "/log", JSON.stringify({ host, ...data }) + "\\n");
}
record({ pid: process.pid, args, unix, remote });
if (host === "unreachable") process.exit(255);
if (host === "hang") await Bun.sleep(30000);
let buffer = "";
Bun.listen({ unix, socket: {
  data(sock, data) {
    const rows = (buffer + data.toString()).split("\\n");
    buffer = rows.pop();
    for (const row of rows) {
      const { id, method } = JSON.parse(row);
      record({ method });
      if (host === "broken" || method === "proc.exec") return sock.end();
      sock.write(JSON.stringify({ jsonrpc: "2.0", id, result: method }) + "\\n");
    }
  },
} });
`);
  chmodSync(ssh, 0o700);
  // Never resolve a real SSH client, even if the fake executable fails to launch.
  process.env.PATH = dir;
  expect(Bun.which("ssh", { PATH: process.env.PATH })).toBe(ssh);
});

afterEach(() => {
  hub?.close();
  hub = undefined;
  process.env.PATH = originalPath;
  rmSync(dir, { recursive: true, force: true });
});

function log() {
  const file = join(dir, "log");
  return existsSync(file)
    ? readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
}

async function waitFor(done: () => boolean) {
  for (let i = 0; i < 100 && !done(); i++) await Bun.sleep(10);
  expect(done()).toBe(true);
}

async function checkCleanup() {
  const attempts = log().filter((r) => r.pid);
  expect(attempts.length).toBeGreaterThan(0);
  await waitFor(() => attempts.every(({ pid }) => {
    try { process.kill(pid, 0); return false; } catch { return true; }
  }));
  for (const { unix } of attempts) expect(existsSync(dirname(unix))).toBe(false);
}

test("legacy peers: probe alternatives before writes and reuse one connection", async () => {
  const sshHosts = ["unreachable", "broken", "user@edge"];
  hub = new RpcHub(config({ ...legacy, sshHosts }), 0);
  expect(hub.hasPeerConfig("node")).toBe(true);
  expect(await Promise.all([
    hub.call("node", "fs.write"), hub.call("node", "fs.read"),
  ])).toEqual(["fs.write", "fs.read"]);
  expect(await hub.call("node", "job.list")).toBe("job.list");
  const attempts = log().filter((r) => r.pid);
  expect(attempts.map((r) => r.host)).toEqual(sshHosts);
  for (const { args, remote } of attempts) {
    expect(remote).toBe(legacy.remoteSocket);
    expect(args).toContain("BatchMode=yes");
    expect(args).toContain("ExitOnForwardFailure=yes");
    expect(args).toContain("StrictHostKeyChecking=yes");
    expect(args).toContain("-N");
  }
  expect(log().filter((r) => r.method === "fs.write").map((r) => r.host)).toEqual(["user@edge"]);
  hub.close();
  await checkCleanup();
});

test("never replay a sent mutation if SSH disconnects; the next call reconnects", async () => {
  hub = new RpcHub(config({ ...legacy, sshHosts: ["one", "two"] }), 0);
  await expect(hub.call("node", "proc.exec")).rejects.toThrow();
  expect(log().filter((r) => r.method === "proc.exec")).toHaveLength(1);
  expect(log().filter((r) => r.pid)).toHaveLength(1);
  expect(await hub.call("node", "fs.read")).toBe("fs.read");
  hub.close();
  await checkCleanup();
});

test("hung SSH is bounded by the call deadline and cleaned up", async () => {
  hub = new RpcHub(config({ ...legacy, sshHosts: ["hang", "backup"] }), 0);
  await expect(hub.call("node", "fs.write", {}, 250)).rejects.toThrow("timed out");
  expect(log().map((r) => r.host)).toEqual(["hang"]);
  await checkCleanup();
});

test("closing while connecting stops SSH without spawning another host", async () => {
  hub = new RpcHub(config({ ...legacy, sshHosts: ["hang", "backup"] }), 0);
  const call = hub.call("node", "fs.write");
  await waitFor(() => log().length > 0);
  await expect(hub.call("node", "fs.write", {}, 25)).rejects.toThrow("timed out");
  hub.close();
  await expect(call).rejects.toThrow();
  expect(log().map((r) => r.host)).toEqual(["hang"]);
  await checkCleanup();
});

test("an active WebSocket lane takes priority over legacy SSH", async () => {
  hub = new RpcHub(config(legacy), 0);
  const ws = {
    data: { nodeId: "node", laneId: "lane" },
    send(raw: string) {
      const { id } = JSON.parse(raw);
      hub!.websocket.message!(ws, JSON.stringify({ id, result: "ws" }));
    },
    close() {},
  } as unknown as Bun.ServerWebSocket<{ nodeId: string; laneId: string }>;
  hub.websocket.open!(ws);
  expect(await hub.call("node", "proc.exec")).toBe("ws");
  expect(log()).toEqual([]);
});

test("localSocket and endpoints keep precedence over legacy SSH", async () => {
  const localSocket = join(dir, "local.sock");
  const listener = Bun.listen({ unix: localSocket, socket: {
    data(sock, d) {
      const { id } = JSON.parse(d.toString());
      sock.write(JSON.stringify({ id, result: "unix" }) + "\n");
    },
  } });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () =>
    Response.json({ result: "http" }) });
  try {
    const endpoints = [server.url.href];
    hub = new RpcHub(config({ ...legacy, localSocket, endpoints },
      { ...legacy, id: "http", endpoints }));
    expect(await hub.call("node", "fs.read")).toBe("unix");
    expect(await hub.call("http", "fs.read")).toBe("http");
    expect(log()).toEqual([]);
  } finally {
    listener.stop(true);
    server.stop(true);
  }
});

test("invalid peer routes are diagnosed by position without including credentials", () => {
  for (const invalid of [
    { endpoints: ["bad-secret"] }, { sshHosts: ["-oProxyCommand=secret"] },
    { sshHosts: [] }, { sshHosts: ["-V"], remoteSocket: "/s" },
    { sshHosts: ["alias"], remoteSocket: "host:1234" },
  ]) {
    const parse = () => config(legacy, { id: "bad", token: "secret", ...invalid });
    expect(parse).toThrow(/peers\[1\].*no valid route/);
    expect(parse).not.toThrow(/secret/);
  }
});
