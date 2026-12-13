import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Deferred, QuickJS } from "quickjs-wasi";
import quickjsWasmAsset from "quickjs-wasi/quickjs.wasm" with { type: "file" };
import { type AppConfig } from "./config.ts";
import { type ContextResolver } from "./context.ts";
import { type DriveDataPlane } from "./gdrive.ts";
import { type JobStatus, type JobSupervisor, type SpawnJobOptions } from "./jobs.ts";
import {
  type PiConfigurePatch,
  type PiPermitOptions,
  type PiSendOptions,
  type PiSpawnOptions,
  type PiStatusOptions,
  type PiSupervisor,
  type PiTimelineCursor,
  type PiWaitOptions,
  type PiWorkflowOptions,
} from "./pi.ts";
import { type ImageMimeType, type TextEdit, type TransportRegistry } from "./transport.ts";

/**
 * Isolated QuickJS-WASI Code Mode sandbox.
 *
 * Security & resource invariants:
 * - Fresh QuickJS VM per call with 64 MiB memory cap, 512 KiB stack cap, deadline interruptHandler.
 * - Host bridge hooks are captured inside the bootstrap closure and deleted from globalThis
 *   before user code executes.
 * - Both guest facade and host dispatcher enforce readOnly restrictions.
 * - Per-script caps bound total (64) and in-flight (16) host calls; all deferred handles are disposed.
 */

export interface SandboxDeps {
  config: AppConfig;
  transports: TransportRegistry;
  context: ContextResolver;
  jobs: JobSupervisor;
  drive: DriveDataPlane;
  pi: PiSupervisor;
}

export interface AttachedImage {
  path: string;
  mimeType: ImageMimeType;
  bytes: number;
  dataBase64: string;
}

export interface SandboxResult {
  ok: boolean;
  output: string;
  logs: string[];
  images: AttachedImage[];
  durationMs: number;
  truncated?: boolean;
  fullOutputPath?: string;
  error?: string;
}

const MAX_CALLS_PER_SCRIPT = 96;
const MAX_CONCURRENT_CALLS = 24;
const MAX_IMAGES_PER_SCRIPT = 4;
const MAX_TOTAL_IMAGE_BYTES = 12 * 1024 * 1024;

const READ_ONLY_OPS = new Set([
  "targets.list",
  "target.read",
  "target.image",
  "target.grep",
  "target.find",
  "target.agents",
  "target.skills",
  "target.skill",
  "jobs.list",
  "jobs.wait",
  "jobs.logs",
  "drive.ls",
  "drive.readText",
  "pi.models",
  "pi.list",
  "pi.status",
  "pi.wait",
  "pi.subagent",
  "pi.workflowStep",
]);

let compiledWasmPromise: Promise<WebAssembly.Module> | null = null;

async function getQuickJsModule(): Promise<WebAssembly.Module> {
  if (!compiledWasmPromise) {
    compiledWasmPromise = (async () => {
      const bytes = await Bun.file(quickjsWasmAsset).arrayBuffer();
      return WebAssembly.compile(bytes);
    })().catch((err) => {
      compiledWasmPromise = null;
      throw err;
    });
  }
  return compiledWasmPromise;
}

function buildGuestBootstrap(readOnly: boolean): string {
  const jobsExpr = readOnly
    ? "__jobsBase"
    : "{ ...__jobsBase, spawn: (target, cmd, opts) => __call(\"jobs.spawn\", { target, cmd, ...(opts || {}) }), cancel: (id, opts) => __call(\"jobs.cancel\", { id, ...(opts || {}) }) }";
  const driveExpr = readOnly
    ? "__driveBase"
    : "{ ...__driveBase, push: (target, localPath, remotePath) => __call(\"drive.push\", { target, localPath, remotePath }), pull: (target, remotePath, localPath) => __call(\"drive.pull\", { target, remotePath, localPath }), publishManifest: (runId, payload) => __call(\"drive.publishManifest\", { runId, payload }) }";
  const piExpr = readOnly
    ? "__piBase"
    : "{ ...__piBase, spawn: (opts) => __call(\"pi.spawn\", typeof opts === \"string\" ? { prompt: opts } : (opts || {})), send: (id, prompt, opts) => __call(\"pi.send\", { ...(opts || {}), id, prompt }), steer: (id, prompt, opts) => __call(\"pi.steer\", { ...(opts || {}), id, prompt }), followUp: (id, prompts, opts) => __call(\"pi.followUp\", { ...(opts || {}), id, prompts }), interrupt: (id, prompt, opts) => __call(\"pi.interrupt\", { ...(opts || {}), id, prompt }), configure: (id, patch) => __call(\"pi.configure\", { id, patch: patch || {} }), permit: (id, opts) => __call(\"pi.permit\", { ...(opts || {}), id }), workflow: (opts) => __call(\"pi.workflow\", typeof opts === \"string\" ? { script: opts } : (opts || {})), stop: (id, opts) => __call(\"pi.stop\", { ...(opts || {}), id }) }";

  return [
    "const __hc = globalThis.__hostCall;",
    "const __hl = globalThis.__hostLog;",
    "const __hd = globalThis.__hostDone;",
    "delete globalThis.__hostCall; delete globalThis.__hostLog; delete globalThis.__hostDone;",
    "const __call = (op, args) => __hc(op, JSON.stringify(args === undefined ? {} : args)).then((raw) => JSON.parse(raw));",
    "const console = Object.freeze({",
    "  log: (...a) => __hl(a.map((x) => (typeof x === \"string\" ? x : JSON.stringify(x))).join(\" \")),",
    "  warn: (...a) => __hl(\"[warn] \" + a.map((x) => (typeof x === \"string\" ? x : JSON.stringify(x))).join(\" \")),",
    "  error: (...a) => __hl(\"[error] \" + a.map((x) => (typeof x === \"string\" ? x : JSON.stringify(x))).join(\" \")),",
    "});",
    "const __makeTarget = (name) => {",
    "  const base = {",
    "    name,",
    "    read: (path, opts) => __call(\"target.read\", { target: name, path, ...(opts || {}) }),",
    "    image: (path, opts) => __call(\"target.image\", { target: name, path, ...(opts || {}) }),",
    "    grep: (pattern, path, opts) => __call(\"target.grep\", { target: name, pattern, path, ...(opts || {}) }),",
    "    find: (glob, path, opts) => __call(\"target.find\", { target: name, glob, path, ...(opts || {}) }),",
    "    agents: (cwd) => __call(\"target.agents\", { target: name, cwd }),",
    "    skills: (cwd) => __call(\"target.skills\", { target: name, cwd }),",
    "    skill: (skillName, relPath, cwd) => __call(\"target.skill\", { target: name, name: skillName, relPath, cwd }),",
    "  };",
    readOnly ? "  return Object.freeze(base);" : [
      "  return Object.freeze({",
      "    ...base,",
      "    write: (path, content, opts) => __call(\"target.write\", { target: name, path, content, ...(opts || {}) }),",
      "    edit: (path, edits, opts) => __call(\"target.edit\", { target: name, path, edits, ...(opts || {}) }),",
      "    exec: (cmd, opts) => __call(\"target.exec\", { target: name, cmd, ...(opts || {}) }),",
      "    spawn: (cmd, opts) => __call(\"jobs.spawn\", { target: name, cmd, ...(opts || {}) }),",
      "    worktree: Object.freeze({",
      "      ensure: (repo, lane, baseRef) => __call(\"worktree.ensure\", { target: name, repo, lane, baseRef }),",
      "      remove: (repo, lane) => __call(\"worktree.remove\", { target: name, repo, lane }),",
      "    }),",
      "  });",
    ].join("\n"),
    "};",
    "const __jobsBase = {",
    "  list: (opts) => __call(\"jobs.list\", opts || {}),",
    "  wait: (ids, opts) => __call(\"jobs.wait\", { ids, ...(opts || {}) }),",
    "  logs: (id, opts) => __call(\"jobs.logs\", { id, ...(opts || {}) }),",
    "};",
    "const __driveBase = {",
    "  ls: (remotePath) => __call(\"drive.ls\", { remotePath }),",
    "  readText: (remotePath, opts) => __call(\"drive.readText\", { remotePath, ...(opts || {}) }),",
    "};",
    "const __piBase = {",
    "  models: (opts) => __call(\"pi.models\", opts || {}),",
    "  list: (opts) => __call(\"pi.list\", opts || {}),",
    "  status: (id, opts) => __call(\"pi.status\", { ...(opts || {}), id }),",
    "  wait: (ids, opts) => __call(\"pi.wait\", { ...(opts || {}), ids }),",
    "  subagent: (id, subagentId, opts) => __call(\"pi.subagent\", { ...(opts || {}), id, subagentId }),",
    "  workflowStep: (runId, stepKey, opts) => __call(\"pi.workflowStep\", { ...(opts || {}), runId, stepKey }),",
    "};",
    "const vps = Object.freeze({",
    "  targets: () => __call(\"targets.list\", {}),",
    "  target: (name = \"local\") => __makeTarget(String(name)),",
    `  jobs: Object.freeze(${jobsExpr}),`,
    `  drive: Object.freeze(${driveExpr}),`,
    `  pi: Object.freeze(${piExpr}),`,
    "});",
  ].join("\n");
}

export class CodeModeSandbox {
  private readonly deps: SandboxDeps;

  constructor(deps: SandboxDeps) {
    this.deps = deps;
  }

  private async dispatch(
    op: string,
    args: Record<string, unknown>,
    readOnly: boolean,
    attachedImages: AttachedImage[],
  ): Promise<unknown> {
    if (readOnly && !READ_ONLY_OPS.has(op)) {
      throw new Error(`Operation "${op}" is not permitted in codemode_read (use codemode for mutations/execution)`);
    }

    const targetName = typeof args.target === "string" ? args.target : "local";

    switch (op) {
      case "targets.list":
        return this.deps.transports.listProbes();

      case "target.read":
        return this.deps.transports.get(targetName).readFile(String(args.path ?? ""), {
          offset: typeof args.offset === "number" ? args.offset : undefined,
          limit: typeof args.limit === "number" ? args.limit : undefined,
          cwd: typeof args.cwd === "string" ? args.cwd : undefined,
        });

      case "target.image": {
        if (attachedImages.length >= MAX_IMAGES_PER_SCRIPT) {
          throw new Error(`Exceeded max attached images per script (${MAX_IMAGES_PER_SCRIPT})`);
        }
        const img = await this.deps.transports.get(targetName).readImage(String(args.path ?? ""), {
          cwd: typeof args.cwd === "string" ? args.cwd : undefined,
        });
        const totalBytes = attachedImages.reduce((sum, x) => sum + x.bytes, 0) + img.bytes;
        if (totalBytes > MAX_TOTAL_IMAGE_BYTES) {
          throw new Error(`Exceeded max total image bytes per script (${MAX_TOTAL_IMAGE_BYTES} bytes)`);
        }
        attachedImages.push(img);
        return {
          attached: true,
          index: attachedImages.length - 1,
          path: img.path,
          mimeType: img.mimeType,
          bytes: img.bytes,
        };
      }

      case "target.write":
        return this.deps.transports.get(targetName).writeFile(
          String(args.path ?? ""),
          String(args.content ?? ""),
          { cwd: typeof args.cwd === "string" ? args.cwd : undefined },
        );

      case "target.edit":
        return this.deps.transports.get(targetName).editFile(
          String(args.path ?? ""),
          args.edits as TextEdit[],
          { cwd: typeof args.cwd === "string" ? args.cwd : undefined },
        );

      case "target.grep":
        return this.deps.transports.get(targetName).grep(
          String(args.pattern ?? ""),
          typeof args.path === "string" ? args.path : undefined,
          {
            cwd: typeof args.cwd === "string" ? args.cwd : undefined,
            maxLines: typeof args.maxLines === "number" ? args.maxLines : undefined,
          },
        );

      case "target.find":
        return this.deps.transports.get(targetName).find(
          String(args.glob ?? ""),
          typeof args.path === "string" ? args.path : undefined,
          {
            cwd: typeof args.cwd === "string" ? args.cwd : undefined,
            maxResults: typeof args.maxResults === "number" ? args.maxResults : undefined,
          },
        );

      case "target.exec":
        return this.deps.transports.get(targetName).exec(String(args.cmd ?? ""), {
          cwd: typeof args.cwd === "string" ? args.cwd : undefined,
          timeoutSec: typeof args.timeoutSec === "number" ? args.timeoutSec : undefined,
          heavy: Boolean(args.heavy),
          env:
            args.env && typeof args.env === "object" && !Array.isArray(args.env)
              ? (args.env as Record<string, string>)
              : undefined,
        });

      case "target.agents":
        return this.deps.context.readAgents(
          this.deps.transports.get(targetName),
          typeof args.cwd === "string" ? args.cwd : undefined,
        );

      case "target.skills":
        return this.deps.context.listSkills(
          this.deps.transports.get(targetName),
          typeof args.cwd === "string" ? args.cwd : undefined,
        );

      case "target.skill":
        return this.deps.context.readSkill(
          this.deps.transports.get(targetName),
          String(args.name ?? ""),
          typeof args.relPath === "string" ? args.relPath : undefined,
          typeof args.cwd === "string" ? args.cwd : undefined,
        );

      case "worktree.ensure":
        return this.deps.transports.get(targetName).ensureWorktree(
          String(args.repo ?? ""),
          String(args.lane ?? ""),
          typeof args.baseRef === "string" ? args.baseRef : undefined,
        );

      case "worktree.remove":
        return this.deps.transports.get(targetName).removeWorktree(
          String(args.repo ?? ""),
          String(args.lane ?? ""),
        );

      case "jobs.spawn":
        return this.deps.jobs.spawn(targetName, String(args.cmd ?? ""), {
          cwd: typeof args.cwd === "string" ? args.cwd : undefined,
          worktree: args.worktree as SpawnJobOptions["worktree"],
          key: typeof args.key === "string" ? args.key : undefined,
          heavy: Boolean(args.heavy),
        });

      case "jobs.list":
        return this.deps.jobs.list({
          target: typeof args.target === "string" ? args.target : undefined,
          status: typeof args.status === "string" ? (args.status as JobStatus) : undefined,
          limit: typeof args.limit === "number" ? args.limit : undefined,
        });

      case "jobs.wait":
        return this.deps.jobs.wait(Array.isArray(args.ids) ? args.ids.map(String) : [], {
          mode: args.mode === "all" ? "all" : "any",
          timeoutSec: typeof args.timeoutSec === "number" ? args.timeoutSec : undefined,
          tailLines: typeof args.tailLines === "number" ? args.tailLines : undefined,
        });

      case "jobs.logs":
        return this.deps.jobs.logs(String(args.id ?? ""), {
          offset: typeof args.offset === "number" ? args.offset : undefined,
          limit: typeof args.limit === "number" ? args.limit : undefined,
        });

      case "jobs.cancel":
        return this.deps.jobs.cancel(String(args.id ?? ""), {
          removeWorktree: Boolean(args.removeWorktree),
        });

      case "drive.ls":
        return this.deps.drive.ls(typeof args.remotePath === "string" ? args.remotePath : "");

      case "drive.readText":
        return this.deps.drive.readText(String(args.remotePath ?? ""), {
          maxBytes: typeof args.maxBytes === "number" ? args.maxBytes : undefined,
        });

      case "drive.push":
        return this.deps.drive.push(
          targetName,
          String(args.localPath ?? ""),
          String(args.remotePath ?? ""),
        );

      case "drive.pull":
        return this.deps.drive.pull(
          targetName,
          String(args.remotePath ?? ""),
          String(args.localPath ?? ""),
        );

      case "drive.publishManifest":
        return this.deps.drive.publishManifest(
          String(args.runId ?? ""),
          (args.payload && typeof args.payload === "object" && !Array.isArray(args.payload)
            ? args.payload
            : {}) as Record<string, unknown>,
        );

      case "pi.models":
        return this.deps.pi.models({
          cwd: typeof args.cwd === "string" ? args.cwd : undefined,
          refresh: Boolean(args.refresh),
        });

      case "pi.list":
        return this.deps.pi.list({
          status: typeof args.status === "string" ? args.status : undefined,
          cwd: typeof args.cwd === "string" ? args.cwd : undefined,
          workspaceId: typeof args.workspaceId === "string" ? args.workspaceId : undefined,
          includeArchived: Boolean(args.includeArchived),
          allProviders: Boolean(args.allProviders),
          limit: typeof args.limit === "number" ? args.limit : undefined,
        });

      case "pi.status":
        return this.deps.pi.status(String(args.id ?? ""), {
          tail: typeof args.tail === "number" ? args.tail : undefined,
          cursor: args.cursor as PiStatusOptions["cursor"],
          includeSubagents: typeof args.includeSubagents === "boolean" ? args.includeSubagents : undefined,
          includeWorkflows: typeof args.includeWorkflows === "boolean" ? args.includeWorkflows : undefined,
        });

      case "pi.wait":
        return this.deps.pi.wait(
          Array.isArray(args.ids) ? args.ids.map(String) : String(args.ids ?? ""),
          {
            mode: args.mode === "all" ? "all" : "any",
            timeoutSec: typeof args.timeoutSec === "number" ? args.timeoutSec : undefined,
            tail: typeof args.tail === "number" ? args.tail : undefined,
            includeSubagents: typeof args.includeSubagents === "boolean" ? args.includeSubagents : undefined,
            includeWorkflows: typeof args.includeWorkflows === "boolean" ? args.includeWorkflows : undefined,
          } satisfies PiWaitOptions,
        );

      case "pi.subagent":
        return this.deps.pi.subagent(String(args.id ?? ""), String(args.subagentId ?? ""), {
          tail: typeof args.tail === "number" ? args.tail : undefined,
          cursor: args.cursor as PiTimelineCursor | undefined,
        });

      case "pi.workflowStep":
        return this.deps.pi.workflowStep(String(args.runId ?? ""), String(args.stepKey ?? ""), {
          asyncDir: typeof args.asyncDir === "string" ? args.asyncDir : undefined,
          maxEntries: typeof args.maxEntries === "number" ? args.maxEntries : undefined,
        });

      case "pi.spawn":
        return this.deps.pi.spawn(args as unknown as PiSpawnOptions);

      case "pi.send":
        return this.deps.pi.send(
          String(args.id ?? ""),
          String(args.prompt ?? ""),
          args as unknown as PiSendOptions,
        );

      case "pi.steer":
        return this.deps.pi.steer(
          String(args.id ?? ""),
          String(args.prompt ?? ""),
          args as unknown as Omit<PiSendOptions, "behavior">,
        );

      case "pi.followUp":
        return this.deps.pi.followUp(
          String(args.id ?? ""),
          Array.isArray(args.prompts) ? args.prompts.map(String) : String(args.prompts ?? ""),
          args as unknown as Omit<PiSendOptions, "behavior">,
        );

      case "pi.interrupt":
        return this.deps.pi.interrupt(
          String(args.id ?? ""),
          typeof args.prompt === "string" ? args.prompt : undefined,
          args as unknown as Omit<PiSendOptions, "behavior">,
        );

      case "pi.configure":
        return this.deps.pi.configure(
          String(args.id ?? ""),
          (args.patch && typeof args.patch === "object" ? args.patch : {}) as PiConfigurePatch,
        );

      case "pi.permit":
        return this.deps.pi.permit(String(args.id ?? ""), args as unknown as PiPermitOptions);

      case "pi.workflow":
        return this.deps.pi.workflow(args as unknown as PiWorkflowOptions);

      case "pi.stop":
        return this.deps.pi.stop(String(args.id ?? ""), {
          archive: Boolean(args.archive),
          delete: Boolean(args.delete),
        });

      default:
        throw new Error(`Unknown host operation: "${op}"`);
    }
  }

  async run(
    code: string,
    opts?: { readOnly?: boolean; timeoutMs?: number },
  ): Promise<SandboxResult> {
    const start = Date.now();
    const readOnly = Boolean(opts?.readOnly);
    const timeoutMs = Math.max(
      1_000,
      Math.min(this.deps.config.maxScriptTimeoutMs, opts?.timeoutMs ?? this.deps.config.maxScriptTimeoutMs),
    );
    const deadline = start + timeoutMs;
    const logs: string[] = [];
    const attachedImages: AttachedImage[] = [];

    const wasm = await getQuickJsModule();
    let disposed = false;
    let settled = false;
    let totalCalls = 0;
    let activeCalls = 0;
    const pendingDeferreds = new Set<Deferred>();

    const vm = await QuickJS.create({
      wasm,
      memoryLimit: 64 * 1024 * 1024,
      maxStackSize: 512 * 1024,
      interruptHandler: () => disposed || Date.now() > deadline,
    });

    let resolveOuter!: (res: { ok: boolean; value: string }) => void;
    const outerPromise = new Promise<{ ok: boolean; value: string }>((r) => {
      resolveOuter = r;
    });

    const finish = (ok: boolean, value: string) => {
      if (settled) return;
      settled = true;
      resolveOuter({ ok, value });
    };

    const timer = setTimeout(() => {
      finish(false, `Script timed out after ${timeoutMs}ms (use vps.target(name).spawn(...) for long-running work)`);
    }, timeoutMs + 50);

    const releaseDeferred = (d: Deferred) => {
      pendingDeferreds.delete(d);
      try {
        d.handle.dispose();
      } catch {}
    };

    try {
      const logFn = vm.newFunction("__hostLog", (msgHandle) => {
        if (logs.length < 200) {
          logs.push((msgHandle ? msgHandle.toString() : "").slice(0, 4000));
        }
        return vm.undefined;
      });
      vm.global.setProp("__hostLog", logFn);
      logFn.dispose();

      const doneFn = vm.newFunction("__hostDone", (okHandle, payloadHandle) => {
        const ok = okHandle ? okHandle.toBoolean() : false;
        const payload = payloadHandle ? payloadHandle.toString() : "";
        finish(ok, payload);
        return vm.undefined;
      });
      vm.global.setProp("__hostDone", doneFn);
      doneFn.dispose();

      const callFn = vm.newFunction("__hostCall", (opHandle, argsHandle) => {
        const op = opHandle ? opHandle.toString() : "";
        const argsRaw = argsHandle ? argsHandle.toString() : "{}";
        const deferred = vm.newPromise();
        pendingDeferreds.add(deferred);

        const rejectImmediate = (msg: string) => {
          const e = vm.newError(msg);
          deferred.reject(e);
          e.dispose();
          const out = deferred.handle;
          pendingDeferreds.delete(deferred);
          // Caller (handleHostCall) dups the returned handle; dispose our owned ref next tick.
          queueMicrotask(() => {
            if (!disposed) {
              try { out.dispose(); } catch {}
            }
          });
          return out;
        };

        if (totalCalls >= MAX_CALLS_PER_SCRIPT) {
          return rejectImmediate(`Script exceeded max host calls (${MAX_CALLS_PER_SCRIPT})`);
        }
        if (activeCalls >= MAX_CONCURRENT_CALLS) {
          return rejectImmediate(`Script exceeded max concurrent host calls (${MAX_CONCURRENT_CALLS})`);
        }

        let parsedArgs: Record<string, unknown>;
        try {
          const raw = JSON.parse(argsRaw) as unknown;
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
            return rejectImmediate(`Arguments for "${op}" must be a JSON object`);
          }
          parsedArgs = raw as Record<string, unknown>;
        } catch (err) {
          return rejectImmediate(`Invalid JSON args for ${op}: ${String(err)}`);
        }

        totalCalls++;
        activeCalls++;
        this.dispatch(op, parsedArgs, readOnly, attachedImages).then(
          (val) => {
            activeCalls--;
            if (disposed || settled) {
              releaseDeferred(deferred);
              return;
            }
            try {
              const str = vm.newString(JSON.stringify(val ?? null));
              deferred.resolve(str);
              str.dispose();
              releaseDeferred(deferred);
              vm.executePendingJobs();
            } catch (err) {
              releaseDeferred(deferred);
              finish(false, err instanceof Error ? err.message : String(err));
            }
          },
          (err) => {
            activeCalls--;
            if (disposed || settled) {
              releaseDeferred(deferred);
              return;
            }
            try {
              const msg = err instanceof Error ? err.message : String(err);
              const e = vm.newError(msg);
              deferred.reject(e);
              e.dispose();
              releaseDeferred(deferred);
              vm.executePendingJobs();
            } catch (inner) {
              releaseDeferred(deferred);
              finish(false, inner instanceof Error ? inner.message : String(inner));
            }
          },
        );

        return deferred.handle;
      });
      vm.global.setProp("__hostCall", callFn);
      callFn.dispose();

      const wrappedSource = [
        "(() => {",
        buildGuestBootstrap(readOnly),
        "  (async () => {",
        code,
        "  })().then(",
        "    (v) => {",
        "      let encoded;",
        "      try { encoded = typeof v === \"string\" ? v : JSON.stringify(v === undefined ? null : v, null, 2); }",
        "      catch (e) { encoded = String(v); }",
        "      __hd(true, encoded);",
        "    },",
        "    (e) => {",
        "      const msg = e && e.stack ? String(e.stack) : String(e);",
        "      __hd(false, msg);",
        "    },",
        "  );",
        "})();",
      ].join("\n");

      const evalHandle = vm.evalCode(wrappedSource, "codemode.js");
      evalHandle.dispose();
      vm.executePendingJobs();

      const result = await outerPromise;
      const durationMs = Date.now() - start;

      if (!result.ok) {
        return {
          ok: false,
          output: "",
          logs,
          images: [],
          durationMs,
          error: result.value,
        };
      }

      const combined =
        logs.length > 0
          ? `--- console ---\n${logs.join("\n")}\n--- result ---\n${result.value}`
          : result.value;

      if (combined.length > this.deps.config.maxOutputChars) {
        const outId = `out-${randomUUID().slice(0, 10)}.txt`;
        const fullOutputPath = join(this.deps.config.dataDir, "outputs", outId);
        writeFileSync(fullOutputPath, combined, "utf8");
        const keep = Math.floor(this.deps.config.maxOutputChars * 0.45);
        const preview = `${combined.slice(0, keep)}\n\n...[output truncated: ${combined.length} chars total; full output saved to ${fullOutputPath}]...\n\n${combined.slice(-keep)}`;
        return {
          ok: true,
          output: preview,
          logs,
          images: attachedImages,
          durationMs,
          truncated: true,
          fullOutputPath,
        };
      }

      return {
        ok: true,
        output: combined,
        logs,
        images: attachedImages,
        durationMs,
      };
    } catch (err) {
      return {
        ok: false,
        output: "",
        logs,
        images: [],
        durationMs: Date.now() - start,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      clearTimeout(timer);
      disposed = true;
      for (const d of pendingDeferreds) {
        try { d.handle.dispose(); } catch {}
      }
      pendingDeferreds.clear();
      try {
        vm.dispose();
      } catch {}
    }
  }
}
