import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { sha256Hex } from "../src/config.ts";
import { createVpsMcpApp } from "../src/server.ts";
import type { AppConfig } from "../src/config.ts";

const root = join(tmpdir(), "vps-mcp-next-tmp");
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
  const build = Bun.spawnSync([
    process.execPath, "compile", "--trim", "--trim-locales=en",
    "--no-compile-function-source", "--sourcemap=none", "src/agent.ts", "--outfile", binary,
  ], { cwd: process.cwd(), env: { ...process.env, TMPDIR: root } });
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

type CodeModeOptions = { max_output_bytes?: number; timeout_ms?: number };

async function callRaw(code: string, options: CodeModeOptions = {}) {
  const response = await fetch(`http://127.0.0.1:${http.port}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "codemode", arguments: { code, ...options } } }),
  });
  return await response.json() as any;
}

async function call(code: string, options?: CodeModeOptions) {
  const body = await callRaw(code, options);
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
      await tools.vps.image({ target: "local", cwd: ${JSON.stringify(workspace)}, path: "pixel.png" });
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
      cwd: workspace,
    });
    let online = false;
    for (let i = 0; i < 150; i++) {
      const result = await call("return await tools.vps.hosts({ probe: true });");
      const { items } = JSON.parse(result.output);
      if (items.some((host: { name: string; online: boolean }) => host.name === "edge1" && host.online)) {
        online = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(online).toBe(true);
    const result = await call(`
      const big = "x".repeat(48000);
      await tools.vps.write({ target: "edge1", path: "big.txt", content: big });
      const bigRead = await tools.vps.read({ target: "edge1", path: "big.txt" });
      const exec = await tools.vps.exec({ targets: ["edge1"], argv: ["sh", "-c", "echo edge-ok"] });
      const job = await tools.vps.spawn({
        target: "edge1", key: "rpc-edge-output", argv: ["sh", "-c", "printf EDGEJOB"],
      });
      await tools.vps.wait({ target: "edge1", ids: [job.id], timeoutSec: 5 });
      const logs = await tools.vps.logs({ target: "edge1", id: job.id });
      return { bigLen: bigRead.content.length, exec, job, logs };
    `);
    const parsed = JSON.parse(result.output);
    expect(parsed.bigLen).toBe(48000);
    expect(parsed.exec.items).toHaveLength(1);
    expect(parsed.exec.items[0]).toMatchObject({ target: "edge1", exit_code: 0 });
    expect(parsed.exec.items[0].stdout.trim()).toBe("edge-ok");
    expect(parsed.job.target).toBe("edge1");
    expect(parsed.logs).toMatchObject({
      id: parsed.job.id, text: "EDGEJOB", totalBytes: 7, nextOffset: -1,
    });
  });

  test("exec reaches the explicit local target with its default cwd", async () => {
    const result = await call(`
      return await tools.vps.exec({ targets: ["local"], argv: ["sh", "-c", "echo default-local; pwd"] });
    `);
    expect(result.ok).toBe(true);
    const { items } = JSON.parse(result.output);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      target: "local", exit_code: 0, stderr: "", timed_out: false, truncated: false,
    });
    expect(items[0].stdout.trim().split("\n")).toEqual(["default-local", await realpath(workspace)]);
  });

  test("hosts and filesystem operations", async () => {
    const result = await call(`
      const cwd = ${JSON.stringify(workspace)};
      const local = { target: "local", cwd };
      const hosts = await tools.vps.hosts({ probe: true });
      await tools.vps.write({ ...local, path: "sample.txt", content: "alpha\\nbeta\\n" });
      const read = await tools.vps.read({ ...local, path: "sample.txt" });
      await tools.vps.edit({
        ...local, path: "sample.txt", edits: [{ oldText: "beta", newText: "gamma" }],
      });
      const edited = await tools.vps.read({ ...local, path: "sample.txt" });
      const grep = await tools.vps.grep({ ...local, pattern: "gamma", path: "." });
      await tools.vps.write({ ...local, path: "sub/nested.txt", content: "nested" });
      const find = await tools.vps.find({ ...local, glob: "*.txt", path: "." });
      const exec = await tools.vps.exec({ targets: ["local"], argv: ["sh", "-c", "pwd"], cwd });
      const agents = await tools.vps.agents(local);
      return { hosts, read, edited, grep, find, exec, agents };
    `);
    if (!result.ok) throw new Error(result.error);
    const parsed = JSON.parse(result.output);
    expect(parsed.hosts.items).toContainEqual(expect.objectContaining({ name: "local", online: true }));
    expect(parsed.read.content).toBe("alpha\nbeta\n");
    expect(parsed.edited.content).toBe("alpha\ngamma\n");
    expect(parsed.grep.text).toContain("sample.txt:2:gamma");
    expect(parsed.find.paths).toContain("sub/nested.txt");
    expect(parsed.exec.items[0].stdout.trim()).toBe(await realpath(workspace));
    expect(parsed.agents.cwd).toBe(workspace);
  });

  test("codemode validates options, supports recursive find and separates logs", async () => {
    await mkdir(join(workspace, "deep/a/b"), { recursive: true });
    await mkdir(join(workspace, ".git/objects"), { recursive: true });
    await Bun.write(join(workspace, "deep/a/b/example.py"), "hello\nworld");
    await Bun.write(join(workspace, ".git/objects/hidden.py"), "hidden");
    const result = await call(`
      const local = { target: "local", cwd: ${JSON.stringify(workspace)} };
      const found = await tools.vps.find({
        ...local, glob: "**/*.py", path: ".", includeHidden: true, respectGitignore: false,
      });
      let error;
      try {
        await tools.vps.read({ ...local, path: "deep/a/b/example.py", startLine: 2 });
      } catch (e) {
        error = e.message;
      }
      console.log("diagnostic");
      return { found, error, keys: Object.keys(tools.vps) };
    `);
    expect(result.ok).toBe(true);
    const parsed = JSON.parse(result.output);
    expect(parsed.logs).toEqual(["diagnostic"]);
    expect(parsed.result.found.paths).toContain("deep/a/b/example.py");
    expect(parsed.result.found.paths).not.toContain(".git/objects/hidden.py");
    expect(parsed.result.error).toContain("startLine");
    expect(parsed.result.error).toContain("offset");
    expect(parsed.result.keys).toContain("read");
  });

  test("reports the source line for a syntax error", async () => {
    const result = await call("const x = 1;\nconst y = ;\nreturn x;");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("line 2");
  });

  test("grep errors, cwd option types, and execution timeout are explicit", async () => {
    const result = await call(`
      const cwd = ${JSON.stringify(workspace)};
      const exec = { targets: ["local"], argv: ["sh", "-c", "true"] };
      const errors = [];
      for (const action of [
        () => tools.vps.grep({ target: "local", pattern: "[", path: ".", cwd }),
        () => tools.vps.exec({ ...exec, cwd: 123 }),
        () => tools.vps.exec({ ...exec, cwd, timeoutSec: 0 }),
        () => tools.vps.exec({ ...exec, cwd, timeoutSec: 60 }),
      ]) {
        try { await action(); } catch (error) { errors.push(error.message); }
      }
      return errors;
    `);
    expect(result.ok).toBe(true);
    const errors = JSON.parse(result.output);
    expect(errors).toHaveLength(4);
    expect(errors[0]).toMatch(/regex|unclosed/i);
    expect(errors[1]).toContain("cwd");
    expect(errors[1]).toContain("string");
    expect(errors[2]).toContain("timeoutSec");
    expect(errors[2]).toMatch(/\b1\b/);
    expect(errors[3]).toContain("timeoutSec");
    expect(errors[3]).toMatch(/\b18\b/);
  });

  test("read truncates on line boundaries", async () => {
    const line = "中".repeat(12000);
    await Bun.write(join(workspace, "utf8-lines.txt"), `${line}\n${line}\nend`);
    const result = await call(`
      return await tools.vps.read({ target: "local", path: "utf8-lines.txt" });
    `, { max_output_bytes: 120000 });
    const parsed = JSON.parse(result.output);
    expect(parsed.content).toBe(line);
    expect(parsed.toLine).toBe(1);
    expect(parsed.truncated).toBe(true);
  });

  test("explicit cwd applies to agents and skills discovery", async () => {
    const folder = join(workspace, "bound");
    const skillFile = join(folder, ".agents", "skills", "sample", "SKILL.md");
    await mkdir(join(folder, ".agents", "skills", "sample"), { recursive: true });
    await Bun.write(join(folder, "AGENTS.md"), "BOUND_CWD_TEST");
    await Bun.write(skillFile, "---\nname: sample\ndescription: sample\n---\n");
    const result = await call(`
      const local = { target: "local", cwd: ${JSON.stringify(folder)} };
      const agents = await tools.vps.agents(local);
      const skills = await tools.vps.skills(local);
      const skill = await tools.vps.skill({ ...local, name: "sample" });
      return { agents, skills, skill };
    `);
    expect(result.ok).toBe(true);
    const { agents, skills, skill } = JSON.parse(result.output);
    expect(agents.files).toContainEqual({ path: join(folder, "AGENTS.md"), content: "BOUND_CWD_TEST" });
    expect(skills.items).toContainEqual(expect.objectContaining({ name: "sample", skillFile }));
    expect(skill).toMatchObject({ name: "sample", path: skillFile });
  });

  test("search optional path and ignore rules", async () => {
    const folder = join(workspace, "search-ignore");
    await mkdir(folder, {recursive:true});
    Bun.spawnSync(["git", "init", "-q", folder]);
    await Bun.write(join(folder, ".gitignore"), "ignored.txt\n");
    await Bun.write(join(folder, ".hidden"), "needle");
    await Bun.write(join(folder, "ignored.txt"), "needle");
    await Bun.write(join(folder, "visible.py"), "needle\nneedle");
    const result = await call(`
      const local = { target: "local", cwd: ${JSON.stringify(folder)} };
      const find = await tools.vps.find({ ...local, glob: "*", limit: 2 });
      const grep = await tools.vps.grep({ ...local, pattern: "needle", glob: "*.py", limit: 1 });
      return { find, grep };
    `);
    expect(result.ok).toBe(true);
    const parsed = JSON.parse(result.output);
    expect(parsed.find.paths).toEqual(["visible.py"]);
    expect(parsed.grep.text).toBe("visible.py:1:needle");
  });

  test("job target and elapsed duration remain stable", async () => {
    const result = await call(`
      const job = await tools.vps.spawn({
        target: "local", key: "rpc-stable-duration", argv: ["sh", "-c", "echo ok"],
      });
      await tools.vps.wait({ target: "local", ids: [job.id], timeoutSec: 3 });
      const a = await tools.vps.job({ target: "local", id: job.id });
      await new Promise(r => setTimeout(r, 1100));
      const b = await tools.vps.job({ target: "local", id: job.id });
      return { a, b };
    `);
    expect(result.ok).toBe(true);
    const { a, b } = JSON.parse(result.output);
    expect(a.target).toBe("local");
    expect(b.elapsedMs).toBe(a.elapsedMs);
    expect(b.startedAt).toBeGreaterThan(0);
  });

  test("frozen inputs reject mutation", async () => {
    const result=await call(`inputs.foo = "x";`);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("TypeError");
  });

  test("bounded JSON output and long-running task helper", async () => {
    const oversized = await call(`return {data: "中".repeat(20000)};`);
    const summary = JSON.parse(oversized.output);
    expect(summary.truncated).toBe(true);
    expect(summary.originalBytes).toBeGreaterThan(24576);
    expect(summary.fields[0].key).toBe("data");
    const run = await call(`
      return await tools.vps.run({
        target: "local", key: "rpc-bounded-run", argv: ["sh", "-c", "printf READY; sleep 2"], timeoutSec: 1,
      });
    `);
    expect(run.ok).toBe(true);
    const job = JSON.parse(run.output);
    expect(job.waitExpired).toBe(true);
    expect(job.jobId).toBeTruthy();
    const cancelled = await call(`
      return await tools.vps.cancel({ target: "local", id: ${JSON.stringify(job.jobId)} });
    `);
    expect(cancelled.ok).toBe(true);
    const help = await call("return await api('vps.session_wait')");
    expect(help.ok).toBe(true);
    const signature = help.output.split("\n")[0];
    expect(signature).toMatch(/^tools\.vps\.session_wait\(\{/);
    expect(signature).toContain("ids:string[]");
  });

  test("reports runtime source line", async () => {
    const result = await call("const x = 1;\nthrow new Error('runtime probe');\nreturn x;");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("line 2");
  });

  test("vps.wait rejects unknown parameters before waiting", async () => {
    const result = await call(`
      await tools.vps.wait({ target: "local", ids: ["unknown"], timeoutMs: 5 });
    `);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("timeoutMs");
    expect(result.error).toContain("timeoutSec");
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
      const local = { target: "local", repo: ${JSON.stringify(repo)}, lane: "test-lane" };
      const ensured = await tools.vps.worktree({ ...local, action: "ensure" });
      const removed = await tools.vps.worktree({ ...local, action: "remove" });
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
      const job = await tools.vps.spawn({
        target: "local", key: "rpc-job-ready", argv: ["sh", "-c", "printf READY; sleep 5"],
      });
      const waited = await tools.vps.wait({
        target: "local", ids: [job.id], untilPattern: "READY", timeoutSec: 4,
      });
      const logs = await tools.vps.logs({ target: "local", id: job.id });
      const running = await tools.vps.spawn({
        target: "local", key: "rpc-job-cancel", argv: ["sh", "-c", "sleep 30"],
      });
      const cancelled = await tools.vps.cancel({ target: "local", id: running.id });
      return { job, waited, logs, running, cancelled };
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
    expect(parsed.cancelled).toMatchObject({ id: parsed.running.id, status: "cancelled" });
  });

  test("run timeout headroom, truncated log bytes, and uncached job targets", async () => {
    const badRun = await call(`
      return await tools.vps.run({
        target: "local", key: "rpc-run-range", argv: ["sh", "-c", "echo hi"], timeoutSec: 30,
      });
    `);
    expect(badRun.ok).toBe(false);
    expect(badRun.error).toContain("timeoutSec");
    expect(badRun.error).toMatch(/\b24\b/);

    const noHeadroom = await call(`
      return await tools.vps.run({
        target: "local", key: "rpc-run-headroom", argv: ["sh", "-c", "echo hi"], timeoutSec: 4,
      });
    `, { timeout_ms: 4000 });
    expect(noHeadroom.ok).toBe(false);
    expect(noHeadroom.error).toContain("timeoutSec");

    const loud = await call(`console.log("L".repeat(26000)); return { ok: true };`);
    expect(loud.ok).toBe(true);
    const summary = JSON.parse(loud.output);
    expect(summary.truncated).toBe(true);
    expect(summary.logCount).toBe(1);
    expect(summary.logsBytes).toBeGreaterThan(24576);

    // The internal facade can discover uncached job targets across nodes after a Hub restart.
    const spawned = await call(`
      return await tools.vps.spawn({
        target: "edge1", key: "rpc-uncached-job", argv: ["sh", "-c", "printf DISCOVER_ME"],
      });
    `);
    expect(spawned.ok).toBe(true);
    const edgeJob = JSON.parse(spawned.output);
    const waited = await call(`
      return await tools.vps.wait({ target: "edge1", ids: [${JSON.stringify(edgeJob.id)}], timeoutSec: 4 });
    `);
    expect(waited.ok).toBe(true);

    const { TargetFacade } = await import("../src/target.ts");
    const freshFacade = new TargetFacade(app.config, app.hub);
    const discovered = (await freshFacade.dispatch("jobs.get", [edgeJob.id], [])) as any;
    expect(discovered.target).toBe("edge1");
    const discoveredLogs = (await freshFacade.dispatch("jobs.logs", [edgeJob.id], [])) as any;
    expect(discoveredLogs.text).toBe("DISCOVER_ME");
  });

  test("exposes vps.net policy and blocks Zone-0 LAN/EasyTier hijacking", async () => {
    const help = await call("return await api('vps.net')");
    expect(help.ok).toBe(true);
    const signature = help.output.split("\n")[0];
    expect(signature).toMatch(/^tools\.vps\.net\(\{/);
    expect(signature).toContain("action:");
    expect(signature).toContain('"policy"');
    expect(signature).toContain("args?:unknown[]");
    expect(help.output).toContain("Zone-0 CIDRs");

    const res = await call(`
      await tools.vps.net({
        action: "upsertLane",
        args: [{ id: "STREAM_JP", strategy: "url-test", filter: "(?i)(JP|日本)", localPort: 21018 }],
      });
      await tools.vps.net({
        action: "upsertRule",
        args: [{ type: "DOMAIN-SUFFIX", match: "netflix.com", target: "STREAM_JP" }],
      });
      const violations = [];
      for (const match of ["10.146.0.0/24", "100.64.0.0/10"]) {
        try {
          await tools.vps.net({ action: "upsertRule", args: [{ type: "IP-CIDR", match, target: "PROXY" }] });
        } catch (e) {
          violations.push(e.message);
        }
      }
      try {
        await tools.vps.net({
          action: "upsertLane", args: [{ id: "BAD_PORT", strategy: "select", localPort: 8790 }],
        });
      } catch (e) {
        violations.push(e.message);
      }
      const { value: policy } = await tools.vps.net({ action: "policy", args: [] });
      await tools.vps.net({ action: "removeRule", args: ["netflix.com", "DOMAIN-SUFFIX"] });
      await tools.vps.net({ action: "removeLane", args: ["STREAM_JP"] });
      return { laneIds: policy.lanes.map((l) => l.id), violations };
    `);
    expect(res.ok).toBe(true);
    const parsed = JSON.parse(res.output);
    expect(parsed.laneIds).toContain("STREAM_JP");
    expect(parsed.violations).toHaveLength(3);
    expect(parsed.violations[0]).toContain("Zone-0 violation");
    expect(parsed.violations[1]).toContain("Zone-0 violation");
    expect(parsed.violations[2]).toContain("21000..21099");
  });
});
