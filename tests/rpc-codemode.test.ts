import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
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

async function callRaw(code: string, maxOutputBytes?: number) {
  const response = await fetch(`http://127.0.0.1:${http.port}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "codemode", arguments: { code, max_output_bytes: maxOutputBytes } } }),
  });
  return await response.json() as any;
}

async function call(code: string, maxOutputBytes?: number) {
  const body = await callRaw(code, maxOutputBytes);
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
      cwd: workspace,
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

  test("codemode validates options, supports recursive find and separates logs", async () => {
    await mkdir(join(workspace, "deep/a/b"), { recursive: true });
    await mkdir(join(workspace, ".git/objects"), { recursive: true });
    await Bun.write(join(workspace, "deep/a/b/example.py"), "hello\nworld");
    await Bun.write(join(workspace, ".git/objects/hidden.py"), "hidden");
    const result = await call(`
      const target = vps.target("local", {cwd: ${JSON.stringify(workspace)}});
      const found = await target.find("**/*.py", ".", {includeHidden:true, respectGitignore:false});
      let error;
      try { await target.read("deep/a/b/example.py", {startLine: 2}); } catch (e) { error = e.message; }
      console.log("diagnostic");
      return {found, error, keys: Object.keys(target)};
    `);
    expect(result.ok).toBe(true);
    const parsed = JSON.parse(result.output);
    expect(parsed.logs).toEqual(["diagnostic"]);
    expect(parsed.result.found).toContain("deep/a/b/example.py");
    expect(parsed.result.found).not.toContain(".git/objects/hidden.py");
    expect(parsed.result.error).toContain('unknown option "startLine"');
    expect(parsed.result.keys).toContain("read");
  });

  test("reports the source line for a syntax error", async () => {
    const result = await call("const x = 1;\nconst y = ;\nreturn x;");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("line 2");
  });

  test("grep errors, cwd option types, and execution timeout are explicit", async () => {
    const result = await call(`
      const target = vps.target("local", {cwd: ${JSON.stringify(workspace)}});
      const errors = [];
      for (const action of [() => target.grep("[", "."), () => target.exec("true", 123), () => target.exec("true", {timeoutSec: 60})]) {
        try { await action(); } catch (error) { errors.push(error.message); }
      }
      return errors;
    `);
    expect(result.ok).toBe(true);
    const errors = JSON.parse(result.output);
    expect(errors).toHaveLength(3);
    expect(errors[1]).toContain("options must be an object");
    expect(errors[2]).toContain("1 to 18");
  });

  test("read truncates on line boundaries", async () => {
    const line = "中".repeat(12000);
    await Bun.write(join(workspace, "utf8-lines.txt"), `${line}\n${line}\nend`);
    const result = await call(`return await t.read("utf8-lines.txt");`, 120000);
    const parsed = JSON.parse(result.output);
    expect(parsed.content).toBe(line);
    expect(parsed.toLine).toBe(1);
    expect(parsed.truncated).toBe(true);
  });

  test("bound cwd applies to agents and skills discovery", async () => {
    const folder = join(workspace, "bound");
    await mkdir(join(folder, ".agents", "skills", "sample"), {recursive: true});
    await Bun.write(join(folder, "AGENTS.md"), "BOUND_CWD_TEST");
    await Bun.write(join(folder, ".agents", "skills", "sample", "SKILL.md"), "---\nname: sample\ndescription: sample\n---\n");
    const result = await call(`const target = vps.target("local", {cwd: ${JSON.stringify(folder)}}); return {agents:await target.agents(), skills:await target.skills(), skill:await target.skill("sample")};`);
    expect(result.ok).toBe(true);
    expect(result.output).toContain("BOUND_CWD_TEST");
    expect(result.output).toContain("sample");
  });

  test("search optional path and ignore rules", async () => {
    const folder = join(workspace, "search-ignore");
    await mkdir(folder, {recursive:true});
    Bun.spawnSync(["git", "init", "-q", folder]);
    await Bun.write(join(folder, ".gitignore"), "ignored.txt\n");
    await Bun.write(join(folder, ".hidden"), "needle");
    await Bun.write(join(folder, "ignored.txt"), "needle");
    await Bun.write(join(folder, "visible.py"), "needle\nneedle");
    const result = await call(`const q=vps.target("local",{cwd:${JSON.stringify(folder)}}); return {find:await q.find("*",{limit:2}),grep:await q.grep("needle",{glob:"*.py",limit:1})};`);
    expect(result.ok).toBe(true);
    const parsed=JSON.parse(result.output);
    expect(parsed.find).toEqual(["visible.py"]);
    expect(parsed.grep).toBe("visible.py:1:needle");
  });

  test("job target and elapsed duration remain stable", async () => {
    const result = await call(`const j=await t.spawn(["sh","-c","echo ok"]); await vps.jobs.wait(j.id,{timeoutSec:3}); const a=await vps.jobs.get(j.id); await new Promise(r=>setTimeout(r,1100)); const b=await vps.jobs.get(j.id); return {a,b};`);
    expect(result.ok).toBe(true);
    const {a,b}=JSON.parse(result.output);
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
    const run = await call(`return await t.run(["sh", "-c", "printf READY; sleep 2"], {timeoutSec:1});`);
    expect(run.ok).toBe(true);
    const job=JSON.parse(run.output);
    expect(job.waitExpired).toBe(true);
    expect(job.jobId).toBeTruthy();
    await call(`await vps.jobs.cancel(${JSON.stringify(job.jobId)});`);
    const help = await call(`return vps.help("pi");`);
    expect(help.output).toContain("vps.pi.list");
  });

  test("reports runtime source line", async () => {
    const result = await call("const x = 1;\nthrow new Error('runtime probe');\nreturn x;");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("line 2");
  });

  test("jobs.wait rejects unknown options before waiting", async () => {
    const result = await call(`await vps.jobs.wait("unknown", {timeoutMs: 5});`);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('unknown option "timeoutMs"');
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

  test("enforces t.run timeout headroom, reports logsBytes on truncation, and discovers uncached job targets", async () => {
    const badRun = await call(`return await t.run("echo hi", { timeoutSec: 30 });`);
    expect(badRun.ok).toBe(false);
    expect(badRun.error).toContain("RangeError");
    expect(badRun.error).toContain("below codemode timeout_ms");

    const loud = await call(`console.log("L".repeat(26000)); return { ok: true };`);
    expect(loud.ok).toBe(true);
    const summary = JSON.parse(loud.output);
    expect(summary.truncated).toBe(true);
    expect(summary.logCount).toBe(1);
    expect(summary.logsBytes).toBeGreaterThan(24576);

    // Uncached job target discovery across nodes (simulating Hub restart)
    const spawned = await call(`return await vps.target("edge1").spawn("printf DISCOVER_ME");`);
    expect(spawned.ok).toBe(true);
    const edgeJob = JSON.parse(spawned.output);
    await call(`await vps.jobs.wait(${JSON.stringify(edgeJob.id)}, { target: "edge1", timeoutSec: 4 });`);

    const { TargetFacade } = await import("../src/target.ts");
    const freshFacade = new TargetFacade(app.config, app.hub);
    const discovered = (await freshFacade.dispatch("jobs.get", [edgeJob.id], [])) as any;
    expect(discovered.target).toBe("edge1");
    const discoveredLogs = (await freshFacade.dispatch("jobs.logs", [edgeJob.id], [])) as any;
    expect(discoveredLogs.text).toBe("DISCOVER_ME");
  });

  test("exposes isolated vps.net / t.net policy SDK and blocks Zone-0 LAN/EasyTier hijacking", async () => {
    const res = await call(`
      const help = vps.help("net");
      await vps.net.upsertLane({
        id: "STREAM_JP", strategy: "url-test", filter: "(?i)(JP|日本)", localPort: 21018,
      });
      await vps.net.upsertRule({
        type: "DOMAIN-SUFFIX", match: "netflix.com", target: "STREAM_JP",
      });
      const violations = [];
      for (const fn of [
        () => vps.net.upsertRule({ type: "IP-CIDR", match: "10.146.0.0/24", target: "PROXY" }),
        () => vps.net.upsertRule({ type: "IP-CIDR", match: "100.64.0.0/10", target: "PROXY" }),
        () => vps.net.upsertLane({ id: "BAD_PORT", strategy: "select", localPort: 8790 }),
      ]) {
        try { await fn(); } catch (e) { violations.push(e.message); }
      }
      const policy = await vps.net.policy();
      await vps.net.removeRule("netflix.com", "DOMAIN-SUFFIX");
      await vps.net.removeLane("STREAM_JP");
      return { help, laneIds: policy.lanes.map((l) => l.id), violations };
    `);
    expect(res.ok).toBe(true);
    const parsed = JSON.parse(res.output);
    expect(parsed.help).toContain("Zone-0 CIDRs");
    expect(parsed.laneIds).toContain("STREAM_JP");
    expect(parsed.violations).toHaveLength(3);
    expect(parsed.violations[0]).toContain("Zone-0 violation");
    expect(parsed.violations[1]).toContain("Zone-0 violation");
    expect(parsed.violations[2]).toContain("21000..21099");
  });
});
