import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { sha256Hex } from "../src/config.ts";
import { createVpsMcpApp } from "../src/server.ts";
import type { AppConfig } from "../src/config.ts";

const root = "/root/code/vps-mcp-next-tmp";
let dir: string;
let workspace: string;
let child: ReturnType<typeof Bun.spawn>;
let edgeChild: ReturnType<typeof Bun.spawn>;
let binary: string;
let http: ReturnType<typeof Bun.serve>;
let app: ReturnType<typeof createVpsMcpApp>;

beforeAll(async () => {
  await mkdir(root, { recursive: true });
  dir = await mkdtemp(join(root, "rpc-codemode-"));
  workspace = join(dir, "workspace");
  await mkdir(workspace);
  const socket = join(dir, "agent.sock");
  const jobs = join(dir, "jobs");
  binary = join(dir, "fleet-agent");
  const build = Bun.spawnSync(["go", "build", "-o", binary, "."], {
    cwd: join(process.cwd(), "agent"), env: { ...process.env, TMPDIR: root },
  });
  if (build.exitCode !== 0) throw new Error(build.stderr.toString());
  child = Bun.spawn([binary, "--socket", socket, "--jobs-dir", jobs]);
  const config = {
    host: "127.0.0.1", mcpHosts: ["127.0.0.1"], port: 0, fleetHost: "127.0.0.1", fleetPort: 0,
    llmGuardHosts: [], llmGuardPort: 0, publicUrl: "http://127.0.0.1",
    dataDir: dir, localAgentSocket: socket, defaultCwd: workspace,
    heavyBuildCmd: "", maxJobs: 8, authMode: "none", adminSecret: "",
    extraRedirectOrigins: [], paseoEndpoint: "http://127.0.0.1:6767", cliproxyEndpoint: "",
    cliproxyMgmtSecret: "", maxOutputChars: 120000,
  } satisfies AppConfig;
  app = createVpsMcpApp(config);
  http = Bun.serve({
    hostname: "127.0.0.1", port: 0, fetch: app.handleFetch,
    websocket: app.hub.websocket,
  });
  for (let i = 0; i < 100 && !(await Bun.file(socket).exists()); i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
});

afterAll(async () => {
  http?.stop();
  await app?.close();
  for (const process of [edgeChild, child]) {
    if (process) {
      process.kill();
      await process.exited;
    }
  }
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function callRaw(code: string) {
  const response = await fetch(`http://127.0.0.1:${http.port}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "codemode", arguments: { code } } }),
  });
  return await response.json() as any;
}

async function call(code: string) {
  const body = await callRaw(code);
  return {
    ok: !body.result.isError,
    error: body.result.isError ? body.result.content[0].text as string : undefined,
    output: body.result.content[0].text as string,
  };
}

describe("real agent codemode RPC", () => {
  test("returns a native MCP image block", async () => {
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j1ioAAAAASUVORK5CYII=",
      "base64",
    );
    await Bun.write(join(workspace, "pixel.png"), png);
    const response = await callRaw(`
      await vps.target("local").image("pixel.png", { cwd: ${JSON.stringify(workspace)} });
      return { ok: true };
    `);
    const image = response.result.content.find((item: any) => item.type === "image");
    expect(image).toBeDefined();
    expect(image.mimeType).toBe("image/png");
    expect(image.data).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(image.data.length).toBeGreaterThan(0);
  });

  test("connects a real Edge agent over outbound WebSocket", async () => {
    const token = "edge-test-token";
    await mkdir(join(dir, "nodes"), { recursive: true });
    await Bun.write(join(dir, "nodes/edge1.json"), JSON.stringify({
      nodeId: "edge1", tokenSha256: sha256Hex(token), tier: "edge",
      defaultCwd: workspace,
    }));
    edgeChild = Bun.spawn([binary, "--hub",
      `ws://127.0.0.1:${http.port}/fleet/ws`, "--node", "edge1", "--token", token], {
      cwd: join(process.cwd(), "agent"),
    });
    let online = false;
    for (let i = 0; i < 150; i++) {
      const result = await call("return { targets: await vps.targets() };");
      if ((JSON.parse(result.output).targets as any[]).some((target: any) => target.name === "edge1" && target.online)) {
        online = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(online).toBe(true);
    const result = await call(`
      const big = "x".repeat(48000);
      await vps.target("edge1").write("big.txt", big);
      const bigRead = await vps.target("edge1").read("big.txt");
      const exec = await vps.target("edge1").exec("echo edge-ok");
      const job = await vps.jobs.spawn("edge1", "printf EDGEJOB");
      await vps.jobs.wait(job.id, { target: "edge1", timeoutSec: 5 });
      const logs = await vps.jobs.logs(job.id);
      return { bigLen: bigRead.content.length, exec, job, logs };
    `);
    const parsed = JSON.parse(result.output);
    expect(parsed.bigLen).toBe(48000);
    expect(parsed.exec.stdout.trim()).toBe("edge-ok");
    expect(parsed.logs).toMatchObject({
      id: parsed.job.id, text: "EDGEJOB", totalBytes: 7, nextOffset: -1,
    });
  });
  test("target defaults to local", async () => {
    const result = await call("return await vps.target().exec('echo default-local');");
    expect(result.ok).toBe(true);
    expect(result.output).toContain("default-local");
  });

  test("targets and filesystem operations", async () => {
    const result = await call(`
      const t = await vps.targets();
      const target = vps.target("local");
      await target.write("sample.txt", "alpha\\nbeta\\n", { cwd: ${JSON.stringify(workspace)} });
      const read = await target.read("sample.txt", { cwd: ${JSON.stringify(workspace)} });
      await target.edit("sample.txt", [{ oldText: "beta", newText: "gamma" }], { cwd: ${JSON.stringify(workspace)} });
      const edited = await target.read("sample.txt", { cwd: ${JSON.stringify(workspace)} });
      const grep = await target.grep("gamma", ".", { cwd: ${JSON.stringify(workspace)} });
      await target.write("sub/nested.txt", "nested", { cwd: ${JSON.stringify(workspace)} });
      const find = await target.find("*.txt", ".", { cwd: ${JSON.stringify(workspace)} });
      const exec = await target.exec("pwd", { cwd: ${JSON.stringify(workspace)} });
      const agents = await target.agents(${JSON.stringify(workspace)});
      return { t, read, edited, grep, find, exec, agents };
    `);
    if (!result.ok) throw new Error(result.error);
    expect(result.output).toContain("gamma");
    expect(result.output).toContain("sub/nested.txt");
  });

  test("worktree ensure and remove", async () => {
    const repo = join(dir, "repo");
    await mkdir(repo);
    const init = Bun.spawnSync(["git", "init", "-q", repo]);
    if (init.exitCode !== 0) throw new Error(init.stderr.toString());
    for (const args of [
      ["-C", repo, "config", "user.email", "test@example.com"],
      ["-C", repo, "config", "user.name", "Test"],
    ]) {
      const result = Bun.spawnSync(["git", ...args]);
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    }
    await Bun.write(join(repo, "tracked.txt"), "base");
    const add = Bun.spawnSync(["git", "-C", repo, "add", "tracked.txt"]);
    const commit = Bun.spawnSync(["git", "-C", repo, "commit", "-qm", "base"]);
    if (add.exitCode !== 0 || commit.exitCode !== 0) {
      throw new Error(add.stderr.toString() + commit.stderr.toString());
    }
    const result = await call(`
      const t = vps.target();
      const ensured = await t.worktree.ensure(${JSON.stringify(repo)}, "test-lane");
      const removed = await t.worktree.remove(${JSON.stringify(repo)}, "test-lane");
      return { ensured, removed };
    `);
    expect(result.ok).toBe(true);
    const parsed = JSON.parse(result.output);
    expect(parsed.ensured).toMatchObject({
      branch: "lane/test-lane", created: true,
    });
    expect(parsed.ensured.path).toBe(join(dir, "repo-wt", "test-lane"));
    expect(parsed.removed.removed).toBe(true);
  });

  test("jobs spawn, wait, logs, and cancel", async () => {
    const result = await call(`
      const t = vps.target();
      const job = await t.spawn("printf READY; sleep 5");
      const waited = await vps.jobs.wait([job.id], { untilPattern: "READY", timeoutSec: 4 });
      const logs = await vps.jobs.logs(job.id);
      const running = await t.spawn("sleep 30");
      const cancelled = await vps.jobs.cancel(running.id);
      return { job, waited, logs, cancelled };
    `);
    expect(result.ok).toBe(true);
    expect(result.output).toContain("READY");
    const parsed = JSON.parse(result.output);
    expect(parsed.logs).toMatchObject({
      id: parsed.job.id, text: "READY", totalBytes: 5,
    });
    expect(parsed.waited).toMatchObject({
      done: true, waitExpired: false, matched: true,
      matchedJobId: parsed.job.id, matchedLine: "READY",
    });
  });
});
