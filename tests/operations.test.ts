import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveUnixSocket } from "../src/agent.ts";
import { getJobsDir, setJobsDir } from "../src/agent-jobs.ts";
import { loadConfig, type AppConfig } from "../src/config.ts";
import { createVpsMcpApp } from "../src/server.ts";

let dir: string, repo: string, jobs: string, config: AppConfig;
let app: ReturnType<typeof createVpsMcpApp>;
let agent: Awaited<ReturnType<typeof serveUnixSocket>>;
const call = (name: string, input: object) => app.operations.call(name, input, {
  deadline: Date.now() + 15000, images: [],
}) as Promise<any>;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "ops-")));
  repo = join(dir, "source");
  await mkdir(repo);
  jobs = getJobsDir();
  setJobsDir(join(dir, "jobs"));
  const file = join(dir, "suites.json");
  const script = join(dir, "probe.js");
  await writeFile(script, `
    const { items } = await tools.vps.exec({ targets: inputs.nodes, argv: ["printf", "ok"] });
    return [items[0].stdout, typeof tools.ops.script, typeof Bun.version];
  `);
  await writeFile(file, JSON.stringify({ scripts: {
    probe: { file: script, description: "One probe" },
  }, suites: { verify: {
    repo, targets: ["local", "peer"], heavy: false, description: "Check workspace",
    argv: ["sh", "-c", "grep -q candidate file && printf ok || { echo 'ERROR stale'; exit 2; }"],
  } } }));
  const localSocket = join(dir, "agent.sock");
  config = {
    ...loadConfig({ VPS_MCP_AUTH_MODE: "none", VPS_MCP_DATA_DIR: dir,
      VPS_DEFAULT_CWD: repo, VPS_MCP_RECIPES_FILE: file }),
    peers: [{ id: "peer", localSocket, defaultCwd: repo },
      { id: "down", localSocket: join(dir, "no.sock") }],
  };
  agent = await serveUnixSocket(localSocket);
  app = createVpsMcpApp(config);
});
afterEach(async () => {
  await app.close();
  agent.stop(true);
  setJobsDir(jobs);
  await rm(dir, { recursive: true, force: true });
});

function request(body: object, headers: Record<string, string> = {}) {
  return app.handleFetch(new Request("http://127.0.0.1/v1/operations", {
    method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json",
      ...headers },
  }));
}

test("catalog and authenticated operation calls share the MCP implementation", async () => {
  expect((await request({ name: "catalog" }, { origin: "https://other.invalid" })).status).toBe(403);
  await app.close();
  app = createVpsMcpApp({ ...config, authMode: "oauth", adminSecret: "test-secret-private" });
  expect((await request({ name: "catalog" })).status).toBe(401);
  const auth = { authorization: `Bearer ${app.oauth.mintStaticAccessToken()}` };
  const get = async (name: string, input = {}) => (await request({ name, input }, auth)).json();
  const catalog = await get("catalog") as any;
  expect(catalog.tools).toEqual(app.operations.catalog);
  expect(catalog.version).toBe(1);
  expect(await get("hosts")).toEqual({ items: [{ name: "local" }, { name: "peer" },
    { name: "down" }] });
  const input = { targets: ["peer", "local"], argv: ["printf", "通用"] };
  const native = await get("exec", input);
  const result = await app.runner.run("return tools.vps.exec(inputs)", { inputs: input }) as any;
  expect(result.ok).toBe(true);
  expect(result.value).toEqual(native);
  expect(result.value.items.map((v: any) => v.stdout)).toEqual(["通用", "通用"]);
  expect((await request({ name: "__proto__" }, auth)).status).toBe(400);
});

test("saved JS is pinned at startup, callable from both hosts, not recursive", async () => {
  await writeFile(join(dir, "probe.js"), "throw Error('NEW')");
  const args = { name: "probe", args: { nodes: ["peer"] } };
  expect((await call("recipes", {})).scripts).toEqual([{ name: "probe", description: "One probe" }]);
  const result = { value: ["ok", "undefined", "string"] };
  expect(await call("script", args)).toEqual(result);
  expect(await app.runner.run("return tools.ops.script(inputs)", { inputs: args }))
    .toMatchObject({ ok: true, value: result });
  await expect(call("script", { name: "../probe.js" })).rejects.toThrow();
  await expect(call("check", { suite: "verify" })).rejects.toThrow("key");
  expect(() => loadConfig({ VPS_MCP_AUTH_MODE: "none", VPS_MCP_MESH_HOST: "0.0.0.0" }))
    .toThrow("loopback");
});

test("ordered partial results, malformed batch rejected before executing, original job lookup", async () => {
  const argv = ["sh", "-c", "echo marker > forbidden"];
  await expect(call("exec", { targets: ["local", ""], argv })).rejects.toThrow("targets");
  expect(await Bun.file(join(repo, "forbidden")).exists()).toBe(false);
  const { items } = await call("exec", { targets: ["down", "local", "peer"], argv: ["false"] });
  expect(items[0].error).toBeTruthy();
  expect(items.map((r: any) => r.exit_code)).toEqual([null, 1, 1]);
  const input = { target: "peer", key: "k" };
  expect((await call("lookup", input)).found).toBe(false);
  const j = await call("spawn", { ...input, argv: ["printf", "retained"] });
  expect((await call("lookup", input)).id).toBe(j.id);
  await call("wait", { target: "peer", ids: [j.id], timeoutSec: 2 });
  expect(await call("summary", { target: "peer", id: j.id }))
    .toMatchObject({ text: "retained", lossy: false });
});

test("one dirty version, independent runs, no repeat after restart, failure evidence", async () => {
  function git(...args: string[]) {
    return execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=t@example.org",
      "-c", "core.hooksPath=/dev/null", ...args], { cwd: repo, encoding: "utf8" }).trim();
  }
  git("init", "-q");
  const file = join(repo, "file");
  await writeFile(file, "base");
  git("add", "file");
  git("update-ref", "HEAD", git("commit-tree", git("write-tree"), "-m", "baseline"));
  await writeFile(file, "candidate");
  const req = { suite: "verify", key: "check-1" };
  await expect(call("check", { ...req, targets: ["down"] })).rejects.toThrow("Invalid");
  const [started, concurrent] = await Promise.all([call("check", req), call("check", req)]);
  const launch = started.snapshot ? started : concurrent;
  expect(launch.snapshot).toBeTruthy();
  expect(launch.items[0].cwd).not.toEqual(launch.items[1].cwd);
  await writeFile(file, "wrong version");
  await app.close();
  app = createVpsMcpApp(config);
  expect(await call("check", req)).toEqual(launch);
  const success = await call("collect", { key: req.key, timeoutSec: 2 });
  expect(success.ok).toBe(true);
  expect(success.done).toBe(true);
  expect(success.items.every((i: any) => i.exitCode === 0)).toBe(true);
  await expect(call("check", { ...req, targets: ["local"] })).rejects.toThrow("another check");
  const second = await call("check", { ...req, key: "check-2", timeoutSec: 2 });
  expect(second.done).toBe(true);
  expect(second.items[0].summary.text).toContain("ERROR stale");
  const error = await call("collect", { key: second.key, timeoutSec: 2 });
  expect(error.snapshot).not.toBe(launch.snapshot);
  expect(error.ok).toBe(false);
  expect(error.done).toBe(true);
  expect(error.items[0].summary.text).toContain("ERROR stale");
  expect(git("show", ":file")).toBe("base");
  expect(await Bun.file(file).text()).toBe("wrong version");
});
