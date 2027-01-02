import { z } from "zod";
import type { AppConfig } from "./config.ts";
import { AgentRuns } from "./agent-runs.ts";
import type { PiSupervisor } from "./pi.ts";
import { argv, checkSchema, fanout, key, nodes, path, Recipes, target } from "./recipes.ts";
import { CodeModeRunner } from "./runner.ts";
import type { RpcHub } from "./rpc-hub.ts";
import type { TargetFacade } from "./target.ts";
import type { ImageResult } from "./types.ts";
import { prepareWorkspace } from "./workspace-hub.ts";

type Context = { deadline: number; images: ImageResult[] };
type Schema = Record<string, unknown>;
export interface Entry {
  name: string;
  namespace: string;
  description: string;
  parameters: Schema;
  outputSchema: Schema;
}
const str = z.string();
const num = z.number();
const bool = z.boolean();
const id = str.min(1).max(256);
const timeoutSec = z.int().min(0).max(24).optional();
const cwd = path.optional();
const file = { target, path, cwd };
const filter = z.enum(["tail", "grep", "pytest", "git-log", "cargo-test"]).optional();
const job = { target, id };
const command = z.strictObject({ target, key, argv, cwd, heavy: bool.optional(),
  stdin: str.optional() });
const local = { target, cwd };
const opaque = z.looseObject({});
const batch = z.looseObject({ items: z.array(opaque) });
const jobOutput = z.looseObject({ id, target, status: str, exitCode: num.nullable() });
const checkOutput = z.looseObject({
  key, done: bool, ok: bool, items: z.array(z.looseObject({
    target, id: id.optional(), cwd, status: str, error: str.optional(),
  })),
});
const agent = z.looseObject({ id, state: str, output: str.optional(), error: str.optional() });
const execution = z.object({ items: z.array(z.object({
  target, exit_code: num.nullable(), stdout: str, stderr: str, timed_out: bool,
  truncated: bool, error: str.optional(),
})) });
const expectedSha256 = str.regex(/^[0-9a-f]{64}$/).optional();
const message = (e: unknown) => e instanceof Error ? e.message : String(e);

function schema(type: z.ZodType): Schema {
  const { $schema, ...json } = z.toJSONSchema(type, { target: "draft-7", io: "input" });
  return json;
}

/** One authority for tool discovery and execution, shared by native Pi and MCP scripts.
 * Invalid input rejects before dispatch. A batch returns one outcome per requested target.
 */
export class Operations {
  readonly catalog: Entry[] = [];
  private readonly handlers = new Map<string, (args: unknown, ctx: Context) => Promise<unknown>>();
  private readonly recipes: Recipes;
  readonly runner: CodeModeRunner;
  private runs?: AgentRuns;

  constructor(private config: AppConfig, private hub: RpcHub, private targets: TargetFacade,
    private pi: PiSupervisor) {
    this.recipes = new Recipes(config, hub);
    this.machines();
    this.files();
    this.jobs();
    this.workspaces();
    this.agents();
    this.runner = new CodeModeRunner({ config, operations: this });
  }

  close() { this.runs?.close(); }

  private add<T extends z.ZodObject>(name: string, description: string, input: T,
    output: z.ZodObject, run: (args: z.output<T>, ctx: Context) => unknown, namespace = "vps") {
    if (this.handlers.has(name)) throw new Error(`Duplicate operation: ${name}`);
    const parameters = schema(input);
    this.catalog.push({ name, namespace, description, parameters, outputSchema: schema(output) });
    this.handlers.set(name, async (args, ctx) => {
      const parsed = input.safeParse(args);
      if (!parsed.success) {
        const allowed = Object.keys(input.shape).join(", ");
        throw new Error(`${namespace}.${name}: ${z.prettifyError(parsed.error)}; keys: ${allowed}`);
      }
      const result = await run(parsed.data, ctx);
      const checked = output.safeParse(result);
      if (!checked.success) {
        throw new Error(`Unexpected ${name} reply; check original request before retrying: ` +
          z.prettifyError(checked.error));
      }
      return checked.data;
    });
  }

  async call(name: string, input: unknown, ctx: Context) {
    const fn = this.handlers.get(name);
    if (!fn) throw new Error(`Unknown operation: ${name}; use api()`);
    if (Date.now() >= ctx.deadline) throw new Error("Deadline expired before dispatch");
    return fn(input, ctx);
  }

  private async execute(names: string[], cmd: string[], opts: object) {
    type Result = { exitCode: number; stdout: string; stderr: string; timedOut: boolean };
    const items = await fanout(names, async target => {
      try {
        const r = await this.targets.on<Result>("proc.exec", { ...opts, target, argv: cmd });
        return { target, stdout: r.stdout, stderr: r.stderr, timed_out: r.timedOut,
          exit_code: r.exitCode,
          truncated: [r.stdout, r.stderr].some(s => s.includes("[TRUNCATED:")) };
      } catch (e) {
        return { target, stdout: "", stderr: "", exit_code: null, timed_out: false,
          truncated: false, error: message(e) };
      }
    });
    return { items };
  }

  private machines() {
    this.add("hosts", "Inventory without connections. Set probe:true for live health.",
      z.strictObject({ probe: bool.optional() }),
      z.object({ items: z.array(z.object({ name: str, online: bool.optional() })) }),
      async a => ({ items: a.probe ? await this.targets.targets() : this.targets.inventory() }));
    this.add("exec", "Run argv on explicit nodes (1–18s); items include partial failures.",
      z.strictObject({ targets: nodes, argv, cwd, timeoutSec: z.int().min(1).max(18).optional(),
        stdin: str.optional(), env: z.record(str, str).optional() }), execution,
      ({ targets, argv, ...opts }) => this.execute(targets, argv, opts));
    this.add("gpu", "Query configured GPU nodes, or supply targets. No fleet probe.",
      z.strictObject({ targets: nodes.optional() }), execution, a => {
        const names = a.targets ?? this.recipes.settings.gpuTargets;
        if (!names) throw new Error("Set gpuTargets in the Hub recipe file or supply targets");
        return this.execute(names, ["nvidia-smi", "-L"], {});
      }, "ops");
    this.add("net", "Network operations; protected Zone-0 CIDRs cannot be rerouted.",
      z.strictObject({ action: z.enum(["status", "proxies", "switch", "probe", "mode", "policy",
        "setPolicy", "upsertLane", "removeLane", "upsertRule", "removeRule", "applyPolicy",
        "audit"]), args: z.array(z.unknown()).optional() }),
      z.object({ value: z.unknown() }), async a => ({
        value: await this.targets.dispatch(`net.${a.action}`, a.args ?? [], []) ?? null,
      }));
  }

  private files() {
    this.add("read", "Read a UTF-8 file, 1-based lines. Check truncated and toLine.",
      z.strictObject({ ...file, offset: z.int().positive().optional(),
        limit: z.int().min(1).max(2000).optional() }),
      z.looseObject({ content: str, sha256: str, toLine: num, truncated: bool }),
      a => this.targets.on("fs.read", a));
    this.add("write", "Write a file; supply expectedSha256 to reject stale writes.",
      z.strictObject({ ...file, content: str, expectedSha256 }), z.looseObject({ sha256: str }),
      a => this.targets.on("fs.write", a));
    this.add("edit", "Apply exact, unique replacements with an optional revision guard.",
      z.strictObject({ ...file, expectedSha256,
        edits: z.array(z.strictObject({ oldText: str.min(1), newText: str })).min(1) }),
      z.looseObject({ sha256: str }),
      a => this.targets.on("fs.edit", a));
    this.add("image", "Attach a remote image (MCP); Pi scripts use image(result.image).",
      z.strictObject(file), opaque, (a, ctx) => this.targets.on("fs.image", a, ctx.images));
    const search = { ...local, path: path.optional(), limit: z.int().nonnegative().optional() };
    this.add("grep", "Search text with ripgrep. Limit is per file.",
      z.strictObject({ ...search, pattern: str, glob: str.optional() }), z.object({ text: str }),
      async a => ({ text: await this.targets.on("fs.grep", a) }));
    this.add("find", "List relative paths matching a glob.", z.strictObject({
      ...search, glob: str, includeHidden: bool.optional(), respectGitignore: bool.optional(),
    }), z.object({ paths: z.array(str) }), async a => ({
      paths: await this.targets.on("fs.find", a),
    }));
    this.add("agents", "Read repository instructions.", z.strictObject(local), opaque,
      a => this.targets.on("fs.agents", a));
    this.add("skills", "List skills on one host.", z.strictObject(local), batch,
      async a => ({ items: await this.targets.on("fs.skills", a) }));
    this.add("skill", "Read a skill.",
      z.strictObject({ ...local, name: str, relPath: path.optional() }), opaque,
      a => this.targets.on("fs.skill", a));
  }

  private jobs() {
    const submit = async (a: z.output<typeof command>) => {
      const node = this.targets.normTarget(a.target);
      const result = await this.hub.call<object>(node, "job.submit", {
        requestId: a.key, argv: a.argv, cwd: a.cwd ?? this.targets.defaultCwdFor(node),
        strictHeavy: a.heavy ?? false, stdin: a.stdin,
      });
      return { ...result, target: node };
    };
    this.add("spawn", "Start a detached job. Reuse key only for identical requests on this node.",
      command, jobOutput, submit);
    this.add("lookup", "Recover a job by its original submission key without dispatch.",
      z.strictObject({ target, key }), opaque, async a => {
        const node = this.targets.normTarget(a.target);
        const found = await this.hub.call<object | null>(node, "job.lookup", { requestId: a.key });
        return { ...found, target: node, found: !!found };
      });
    this.add("run", "Submit and briefly wait; use jobId after waitExpired.",
      command.extend({ timeoutSec: z.int().nonnegative().optional() }),
      z.looseObject({ jobId: id, waitExpired: bool }),
      async ({ timeoutSec, ...a }, ctx) => {
        const seconds = Math.min(24, (ctx.deadline - Date.now()) / 1000 - 0.25);
        if (seconds < 0 || (timeoutSec ?? 0) > seconds) {
          throw new RangeError("run timeoutSec must be below codemode timeout_ms and <=24");
        }
        const j = jobOutput.parse(await submit(a));
        const waited = await this.hub.call<object>(j.target, "job.wait",
          { id: j.id, timeoutSec: timeoutSec ?? Math.floor(seconds), tailLines: 12 });
        return { jobId: j.id, target: j.target, ...waited };
      });
    for (const name of ["job", "cancel"] as const) {
      this.add(name, name === "job" ? "Get one job." : "Cancel the remote process group.",
        z.strictObject(job), opaque, a => this.targets.dispatch(
          name === "job" ? "jobs.get" : "jobs.cancel", [a.id, { target: a.target }], []));
    }
    this.add("jobs", "List jobs on a host; omit target for all online hosts.",
      z.strictObject({ target: target.optional(), status: z.enum(["all", "running"]).optional(),
        limit: z.int().min(1).max(100).optional() }), batch,
      async a => ({ items: await this.targets.dispatch("jobs.list", [a], []) }));
    this.add("wait", "Wait on jobs on ONE host. done does not mean success.",
      z.strictObject({ target, ids: z.array(id).min(1).max(32), timeoutSec,
        mode: z.enum(["any", "all"]).optional(), untilPattern: str.max(1024).optional() }),
      z.looseObject({ done: bool, waitExpired: bool, jobs: z.array(opaque) }),
      ({ ids, ...opts }) => this.targets.dispatch("jobs.wait", [ids, opts], []));
    const limit = z.int().min(1).max(65536).optional();
    this.add("logs", "Read original log bytes; nextOffset=-1 means EOF.",
      z.strictObject({ ...job, limit, offset: z.int().nonnegative().optional() }),
      z.looseObject({ text: str, nextOffset: num, totalBytes: num }),
      ({ target, ...a }) => this.hub.call(this.targets.normTarget(target), "job.logs", a));
    this.add("summary", "Small logs intact; large logs excerpted. RTK filters opt-in only.",
      z.strictObject({ ...job, limit, filter }),
      z.looseObject({ text: str, truncated: bool, lossy: bool }),
      ({ target, ...a }) => this.hub.call(this.targets.normTarget(target), "job.summary", a));
  }

  private workspaces() {
    this.add("worktree", "Ensure or remove a managed clean Git lane on one node.",
      z.strictObject({ target, action: z.enum(["ensure", "remove"]), repo: path, lane: id,
        baseRef: str.optional() }), opaque, ({ target, ...a }) =>
        this.hub.call(this.targets.normTarget(target), "git.worktree", a));
    this.add("prepare", "Capture tracked changes once and verify isolated copies at targets.",
      z.strictObject({ source: target, targets: nodes, repo: path, destRepo: path.optional(),
        include: z.array(path).max(256).optional() }),
      batch.extend({ snapshot: str, base: str }), a => prepareWorkspace(this.hub, a));
    this.add("cleanup", "Release one owned, unchanged snapshot. Never removes a dirty lane.",
      z.strictObject({ target, repo: path, cwd: path, snapshot: id }), opaque,
      ({ target, ...a }) => this.hub.call(target, "workspace.cleanup", a));
    this.add("recipes", "List saved scripts and project suites.",
      z.strictObject({}), z.object({ suites: z.array(opaque), scripts: z.array(opaque) }),
      () => this.recipes.list(), "ops");
    this.add("script", "Run saved Hub JS with args as inputs. Returns {value} or truncation.",
      z.strictObject({ name: key, args: z.record(str, z.unknown()).optional() }), opaque,
      ({ name, args }, ctx) => {
        const code = this.recipes.scripts.get(name);
        if (!code) throw new Error("Unknown script; call tools.ops.recipes({})");
        return this.runner.recipe(code, args ?? {}, ctx.deadline);
      }, "ops");
    this.add("check", "Submit once; timeoutSec also collects. Keep key for recovery.",
      checkSchema.extend({ timeoutSec }), checkOutput, async ({ timeoutSec, ...a }, ctx) => {
        const submission = await this.recipes.check(a);
        if (timeoutSec === undefined) return submission;
        const remaining = Math.max(0, (ctx.deadline - Date.now() - 250) / 1000);
        return this.recipes.collect(a.key, Math.min(timeoutSec, remaining));
      }, "ops");
    this.add("collect", "Reconcile all targets by key; includes failed job excerpts.",
      z.strictObject({ key, timeoutSec }), checkOutput,
      a => this.recipes.collect(a.key, a.timeoutSec ?? 0), "ops");
  }

  private agents() {
    const runs = () => this.runs ??= new AgentRuns(this.pi, this.config);
    const discovery = { ...local, refresh: bool.optional() };
    this.add("providers", "Discover configured agent providers on a node.",
      z.strictObject(discovery), opaque, a => this.pi.dispatch("providers", [a]));
    this.add("models", "Discover a provider's models.",
      z.strictObject({ ...discovery, provider: id }), opaque, a => this.pi.dispatch("models", [a]));
    this.add("agent_start", "Start one background turn with a stable key; no auto-approval. " +
      "Antigravity accepts model '<id>:<effort>' from models[].thinkingOptions.",
      z.strictObject({ ...local, key, provider: id, model: id.optional(), title: str.optional(),
        prompt: str.min(1) }), agent, a => runs().start(a));
    this.add("agent_lookup", "Recover a submitted agent task by key without sending a prompt.",
      z.strictObject({ key }), z.looseObject({ found: bool }), async a => {
        const run = await runs().lookup(a.key);
        return run ? { found: true, id: run.id, state: run.state } : { found: false };
      });
    for (const method of ["status", "result", "stop"] as const) {
      this.add(`agent_${method}`, `${method} for a submitted agent task.`,
        z.strictObject({ id }), agent, async a => {
          const result = await runs()[method](a.id);
          if (method === "result") return result;
          const { output: _, ...status } = result;
          return status;
        });
    }
    this.add("session_list", "List sessions on a host.", z.strictObject({
      ...local, limit: z.int().min(1).max(100).optional(), status: str.optional(),
    }), batch, async a => ({ items: await this.pi.dispatch("list", [a]) }));
    this.add("session_wait", "Wait on existing session IDs; attention or unknown can wake early.",
      z.strictObject({ target, ids: z.array(id).min(1), timeoutSec: z.int().min(0).optional(),
        mode: z.enum(["any", "all"]).optional() }), opaque,
      ({ ids, ...opts }, ctx) => this.pi.dispatch("wait", [ids, opts], ctx.deadline));
  }
}
