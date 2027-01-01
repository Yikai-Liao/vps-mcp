import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchAgentRpc, runEdgeUplinks, serveHttpRpc, serveUnixSocket } from "../src/agent.ts";
import { setJobsDir } from "../src/agent-jobs.ts";
import { sha256Hex, type AppConfig } from "../src/config.ts";
import { RpcHub } from "../src/rpc-hub.ts";

const cleanupDirs: string[] = [];
afterEach(async () => {
  while (cleanupDirs.length) {
    await rm(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

async function tempDir(prefix: string): Promise<string> {
  const base = join(tmpdir(), "vps-mcp-next-tmp");
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(join(base, prefix));
  cleanupDirs.push(dir);
  return dir;
}

function hubConfig(dir: string, overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    host: "127.0.0.1", mcpHosts: ["127.0.0.1"], port: 0, fleetHost: "127.0.0.1", fleetPort: 0,
    llmGuardHosts: [], llmGuardPort: 0, publicUrl: "http://127.0.0.1", dataDir: dir,
    localAgentSocket: join(dir, "agent.sock"), defaultCwd: dir, heavyBuildCmd: "", maxJobs: 8,
    authMode: "none", adminSecret: "test-admin-secret", extraRedirectOrigins: [],
    paseoEndpoint: "", cliproxyEndpoint: "", cliproxyMgmtSecret: "", maxOutputChars: 100000,
    ...overrides,
  };
}

describe("Bun agent runtime, Scheme A HTTP RPC, and Mihomo transactional net driver", () => {
  test("dispatches concurrent Unix socket RPCs without head-of-line blocking", async () => {
    const dir = await tempDir("agent-sock-");
    setJobsDir(join(dir, "jobs"));
    const ac = new AbortController();
    const sockPath = join(dir, "agent.sock");
    await serveUnixSocket(sockPath, ac.signal);
    const hub = new RpcHub(hubConfig(dir, { localAgentSocket: sockPath }));
    try {
      const slow = hub.call<{ stdout: string }>("local", "proc.exec", {
        argv: ["sh", "-c", "sleep 0.4; printf SLOW"], cwd: dir,
      });
      const started = Date.now();
      const fast = await hub.call<{ ok: boolean }>("local", "sys.probe");
      const { stat } = await import("node:fs/promises");
      expect(((await stat(sockPath)).mode & 0o777)).toBe(0o600);
      expect(fast.ok).toBe(true);
      await expect(hub.call("local", "job.logs", { id: "../../etc/passwd" }))
        .rejects.toThrow("invalid job id");
      await expect(hub.call("local", "job.cancel", { id: "../escape" }))
        .rejects.toThrow("invalid job id");
      // Atomic replacement over an already-existing socketPath leaves zero ENOENT gap
      const ac2 = new AbortController();
      await serveUnixSocket(sockPath, ac2.signal);
      expect(((await stat(sockPath)).mode & 0o777)).toBe(0o600);
      ac2.abort();
      await serveUnixSocket(sockPath, ac.signal);
      expect(Date.now() - started).toBeLessThan(200);
      expect((await slow).stdout).toBe("SLOW");
      const stubborn = await hub.call<{ id: string; pid: number }>("local", "job.spawn", {
        cmd: "trap '' TERM; sleep 30", cwd: dir,
      });
      await Bun.sleep(80);
      const cancelled = await hub.call<{ status: string }>("local", "job.cancel", {
        id: stubborn.id,
      });
      expect(cancelled.status).toBe("cancelled");
      let stillAlive = true;
      try { process.kill(stubborn.pid, 0); } catch { stillAlive = false; }
      expect(stillAlive).toBe(false);
    } finally {
      hub.close();
      ac.abort();
    }
  });

  test("wraps heavy=true for both argv arrays and string commands", async () => {
    const dir = await tempDir("agent-heavy-");
    setJobsDir(join(dir, "jobs"));
    const wrapper = join(dir, "heavy-wrapper.sh");
    await Bun.write(wrapper, '#!/bin/sh\nshift\nprintf "HEAVY:%s" "$*"\n');
    await chmod(wrapper, 0o755);
    const prev = process.env.VPS_HEAVY_BUILD_CMD;
    process.env.VPS_HEAVY_BUILD_CMD = wrapper;
    try {
      const byArgv = (await dispatchAgentRpc("proc.exec", {
        argv: ["echo", "alpha"], cwd: dir, heavy: true,
      })) as { stdout: string };
      expect(byArgv.stdout).toBe("HEAVY:echo alpha");

      const byCmd = (await dispatchAgentRpc("proc.exec", {
        cmd: "echo beta", cwd: dir, heavy: true,
      })) as { stdout: string };
      expect(byCmd.stdout).toContain("HEAVY:bash -lc echo beta");

      const job = (await dispatchAgentRpc("job.spawn", {
        argv: ["echo", "gamma"], cwd: dir, heavy: true,
      })) as { id: string };
      await dispatchAgentRpc("job.wait", { id: job.id, timeoutSec: 3 });
      const logs = (await dispatchAgentRpc("job.logs", { id: job.id })) as { text: string };
      expect(logs.text).toBe("HEAVY:echo gamma");
    } finally {
      if (prev === undefined) delete process.env.VPS_HEAVY_BUILD_CMD;
      else process.env.VPS_HEAVY_BUILD_CMD = prev;
    }
  });

  test("pushes fs.find limit down to the agent and enforces pre-return listJobs limit", async () => {
    const dir = await tempDir("agent-find-");
    setJobsDir(join(dir, "jobs"));
    const filesDir = join(dir, "many");
    await mkdir(filesDir, { recursive: true });
    await Promise.all(
      Array.from({ length: 210 }, (_, i) => Bun.write(join(filesDir, `f-${i}.txt`), "x")),
    );
    await expect(dispatchAgentRpc("fs.find", { cwd: filesDir, glob: "*.txt" }))
      .rejects.toThrow("exceed default limit 200");
    const bounded = (await dispatchAgentRpc("fs.find", {
      cwd: filesDir, glob: "*.txt", limit: 5,
    })) as string[];
    expect(bounded).toHaveLength(5);

    for (let i = 0; i < 4; i++) {
      await dispatchAgentRpc("job.spawn", { argv: ["true"], cwd: dir });
    }
    const listed = (await dispatchAgentRpc("job.list", { limit: 2 })) as unknown[];
    expect(listed).toHaveLength(2);
  });

  test("serves Scheme A direct authenticated HTTP /rpc without SSH or WebSocket", async () => {
    const dir = await tempDir("agent-http-rpc-");
    setJobsDir(join(dir, "jobs"));
    const ac = new AbortController();
    const servers = serveHttpRpc("127.0.0.1:0", "peer-mesh-token", ac.signal);
    const port = servers[0]!.port;
    const hub = new RpcHub(hubConfig(dir, {
      peers: [{ id: "nas-01", endpoints: [`http://127.0.0.1:${port}/rpc`], token: "peer-mesh-token" }],
    }));
    try {
      const unauth = await fetch(`http://127.0.0.1:${port}/rpc`, {
        method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "sys.probe" }),
      });
      expect(unauth.status).toBe(401);

      await hub.call("nas-01", "fs.write", { path: "mesh.txt", content: "scheme-a", cwd: dir });
      const read = await hub.call<{ content: string }>("nas-01", "fs.read", {
        path: "mesh.txt", cwd: dir,
      });
      expect(read.content).toBe("scheme-a");
    } finally {
      hub.close();
      ac.abort();
    }
  });

  test("handles outbound WebSocket uplinks with ping/pong and failover", async () => {
    const dir = await tempDir("agent-ws-");
    setJobsDir(join(dir, "jobs"));
    await mkdir(join(dir, "nodes"), { recursive: true });
    const token = "ws-edge-token";
    await Bun.write(join(dir, "nodes", "edge-ws.json"), JSON.stringify({
      nodeId: "edge-ws", tokenSha256: sha256Hex(token), tier: "trusted", defaultCwd: dir,
    }));
    const hub = new RpcHub(hubConfig(dir), 500);
    const srv = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch: (req, s) => hub.handleEdgeUpgrade(
        req, s as Bun.Server<{ nodeId: string; laneId: string }>,
        req.headers.get("x-fleet-lane") ?? "default",
      ) ?? new Response("Not found", { status: 404 }),
      websocket: hub.websocket,
    });
    const ac = new AbortController();
    const wsUrl = `ws://127.0.0.1:${srv.port}/fleet/ws`;
    const loop = runEdgeUplinks(ac.signal, wsUrl, "edge-ws", token, `a=@${wsUrl},b=@${wsUrl}`);
    try {
      const res = await hub.call<{ ok: boolean }>("edge-ws", "sys.probe");
      expect(res.ok).toBe(true);
    } finally {
      ac.abort();
      await loop;
      srv.stop(true);
      hub.close();
    }
  });

  test("drives Mihomo controller APIs and rolls back mihomo.yaml on reload failure", async () => {
    const dir = await tempDir("agent-mihomo-");
    const cfgPath = join(dir, "mihomo.yaml");
    await Bun.write(cfgPath, 'external-controller: 127.0.0.1:9090\nsecret: "alpha beta #1"\nmode: rule\n');
    let currentMode = "rule", selectedProxy = "深港专线3[倍率:2]", failReload = false;
    const mock = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch: async (req) => {
        if (req.headers.get("authorization") !== "Bearer alpha beta #1") {
          return new Response("Unauthorized", { status: 401 });
        }
        const u = new URL(req.url);
        if (u.pathname === "/version") return Response.json({ version: "v1.19.35" });
        if (u.pathname === "/configs" && req.method === "GET") {
          return Response.json({ mode: currentMode, "mixed-port": 21003, tun: { enable: false } });
        }
        if (u.pathname === "/configs" && req.method === "PATCH") {
          const b = (await req.json()) as { mode?: string };
          if (b.mode) currentMode = b.mode;
          return new Response(null, { status: 204 });
        }
        if (u.pathname === "/configs" && req.method === "PUT") {
          return failReload
            ? new Response("bad config", { status: 500 }) : new Response(null, { status: 204 });
        }
        if (u.pathname === "/proxies" && req.method === "GET") {
          return Response.json({
            proxies: {
              PROXY: {
                type: "Selector", now: selectedProxy,
                all: ["深港专线3[倍率:2]", "日本BGP[倍率:0.6]"],
              },
              AI_US_JP: { type: "URLTest", now: "香港BGP[倍率:1]", all: ["香港BGP[倍率:1]"] },
              "日本BGP[倍率:0.6]": { history: [{ delay: 58 }] },
            },
          });
        }
        if (u.pathname === "/proxies/PROXY" && req.method === "PUT") {
          selectedProxy = ((await req.json()) as { name: string }).name;
          return new Response(null, { status: 204 });
        }
        if (u.pathname === "/group/PROXY/delay") {
          return Response.json({ "日本BGP[倍率:0.6]": 54 });
        }
        return new Response("Not found", { status: 404 });
      },
    });
    const prevEnv = {
      api: process.env.MIHOMO_API_URL, cfg: process.env.MIHOMO_CONFIG_PATH,
      bin: process.env.MIHOMO_BIN,
    };
    process.env.MIHOMO_API_URL = `http://127.0.0.1:${mock.port}`;
    process.env.MIHOMO_CONFIG_PATH = cfgPath;
    process.env.MIHOMO_BIN = "none";
    try {
      const status = (await dispatchAgentRpc("net.status", {})) as Record<string, any>;
      expect(status.mihomo.running).toBe(true);
      const codes = (status.findings as Array<{ code: string }>).map((f) => f.code);
      expect(codes).toContain("HIGH_RATE_EXIT");
      expect(codes).toContain("AI_REGION_DRIFT");

      await dispatchAgentRpc("net.switch", { group: "PROXY", name: "日本BGP[倍率:0.6]" });
      expect(selectedProxy).toBe("日本BGP[倍率:0.6]");

      await dispatchAgentRpc("net.mode", { mode: "direct" });
      expect(currentMode).toBe("direct");

      const probe = (await dispatchAgentRpc("net.probe", { group: "PROXY" })) as any;
      expect(probe.delays["日本BGP[倍率:0.6]"]).toBe(54);

      const noSecYaml = "external-controller: 127.0.0.1:9090\nmode: global\n";
      const dry = (await dispatchAgentRpc("net.applyYaml", { yaml: noSecYaml, dryRun: true })) as any;
      expect(dry.dryRun).toBe(true);
      expect(await Bun.file(cfgPath).text()).toContain("mode: rule");

      const applied = (await dispatchAgentRpc("net.applyYaml", { yaml: noSecYaml })) as any;
      expect(applied.reloaded).toBe(true);
      const savedYaml = await Bun.file(cfgPath).text();
      expect(savedYaml).toContain("mode: global");
      expect(savedYaml).toContain('secret: "alpha beta #1"');

      failReload = true;
      await expect(dispatchAgentRpc("net.applyYaml", {
        yaml: "external-controller: 127.0.0.1:9090\nsecret: mihomo-sec\nmode: broken\n",
      })).rejects.toThrow("rolled back");
      expect(await Bun.file(cfgPath).text()).toContain("mode: global");
    } finally {
      mock.stop(true);
      for (const [k, v] of [
        ["MIHOMO_API_URL", prevEnv.api],
        ["MIHOMO_CONFIG_PATH", prevEnv.cfg],
        ["MIHOMO_BIN", prevEnv.bin],
      ] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
