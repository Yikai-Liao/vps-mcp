import { Worker } from "node:worker_threads";
import piHelp from "../help/pi.txt" with { type: "text" };
import netHelp from "../help/net.txt" with { type: "text" };
import targetHelp from "../help/target.txt" with { type: "text" };
export { piHelp as PI_HELP, netHelp as NET_HELP };
import type { AppConfig } from "./config.ts";
import type { PiSupervisor } from "./pi.ts";
import type { TargetFacade } from "./target.ts";
function sourceError(error: unknown, code: string): string {
  const e = error instanceof Error ? error : new Error(String(error)), name = e.name || "Error";
  const match = e.name === "SyntaxError"
    ? /<parse> \(:(\d+)(?::(\d+))?\)/.exec(e.stack || "")
    : /anonymous \([^\n]*:(\d+):(\d+)\)/.exec(e.stack || "");
  const line = match ? Math.max(1, Number(match[1]) - 3) : undefined;
  const col = match?.[2] ? Number(match[2]) : undefined, lines = code.split("\n");
  const excerpt = line ? lines.slice(Math.max(0, line - 3), Math.min(lines.length, line + 2))
    .map((v, i) => `${Math.max(1, line - 2) + i}: ${v}`).join("\n") : "";
  const loc = line ? ` at line ${line}${col ? `, column ${col}` : ""}` : "";
  return `${name}${loc}: ${e.message}${excerpt ? "\n" + excerpt : ""}`;
}
const WORKER_SCRIPT = `
const { parentPort, workerData } = require("node:worker_threads");
const pending = new Map(); let next = 0;
const call = (path, args) => new Promise((resolve, reject) => {
  const id = ++next; pending.set(id, { resolve, reject });
  parentPort.postMessage({ id, path, args });
});
parentPort.on("message", (m) => {
  if (!m.reply) return; const p = pending.get(m.id); if (!p) return;
  pending.delete(m.id); m.error ? p.reject(new Error(m.error)) : p.resolve(m.value);
});
const freeze = (v) => {
  if (!v || typeof v !== "object" || Object.isFrozen(v)) return v;
  Object.freeze(v); for (const x of Object.values(v)) freeze(x); return v;
};
const fmt = (v) => typeof v === "string" ? v : (() => {
  try { return JSON.stringify(v); } catch { return String(v); }
})();
const log = (...v) => parentPort.postMessage({ log: v.map(fmt).join(" ") });
globalThis.console = { log, info: log, warn: log, error: log, debug: log };
const tMethods = ["read","image","write","edit","grep","find","exec","run","spawn",
  "worktree","pi","net","agents","skills","skill"];
const piMethods = ["models","list","status","subagent","wait","spawn","send","steer",
  "followUp","configure","permit","stop"];
const netMethods = ["status","proxies","switch","probe","mode","policy","setPolicy",
  "upsertLane","removeLane","upsertRule","removeRule","applyPolicy","audit"];
const proxy = (names, get) => new Proxy({}, { get, ownKeys: () => names,
  getOwnPropertyDescriptor: (_, k) => names.includes(k)
    ? { enumerable: true, configurable: true } : undefined });
const isOpts = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const target = (name, defaults = {}) => {
  const tName = name ?? "local";
  const addCwd = (args, i) => {
    const n = [...args];
    if (defaults.cwd !== undefined && (n[i] === undefined || isOpts(n[i]))) {
      n[i] = { cwd: defaults.cwd, ...n[i] };
    }
    return n;
  };
  return proxy(tMethods, (_, key) => {
    if (key === "worktree") return {
      ensure: (...a) => call("target", ["ensureWorktree", tName, ...a]),
      remove: (...a) => call("target", ["removeWorktree", tName, ...a]),
    };
    if (key === "pi") return proxy(piMethods, (_, m) => (...a) => {
      if (m === "models" || m === "list" || m === "spawn") {
        return call("pi." + m, [{ target: tName, ...(a[0] || {}) }]);
      }
      const i = ["subagent","send","steer","followUp"].includes(String(m)) ? 2 : 1;
      const n = [...a]; n[i] = { target: tName, ...(n[i] || {}) }; return call("pi." + m, n);
    });
    if (key === "net") return proxy(netMethods, (_, m) => (...a) => {
      if (m === "status") return call("net.status", [tName]);
      if (m === "proxies") return call("net.proxies", [a[0], tName]);
      if (m === "switch") return call("net.switch", [a[0], a[1], tName]);
      if (m === "probe" || m === "mode" || m === "applyPolicy") {
        return call("net." + m, [{ target: tName, ...(a[0] || {}) }]);
      }
      if (m === "audit") return call("net.audit", [{ targets: [tName], ...(a[0] || {}) }]);
      return call("net." + m, a);
    });
    if (key === "run") return async (cmd, opts = {}) => {
      if (!isOpts(opts)) throw new TypeError("target.run: options must be an object");
      const allowed = ["cwd","env","stdin","timeoutSec","tailLines"];
      for (const k of Object.keys(opts)) if (!allowed.includes(k)) {
        throw new TypeError("target.run: unknown option " + k +
          " (allowed: " + allowed.join(", ") + ")");
      }
      const tailLines = opts.tailLines ?? 80;
      const maxSec = Math.max(1, Math.floor((workerData.timeoutMs - 1500) / 1000));
      const timeout = opts.timeoutSec ?? Math.min(25, maxSec);
      if (!Number.isFinite(timeout) || timeout < 0 ||
        !Number.isInteger(tailLines) || tailLines < 0) {
        throw new TypeError("target.run: invalid timeoutSec or tailLines");
      }
      if (opts.timeoutSec !== undefined && timeout * 1000 >= workerData.timeoutMs) {
        throw new RangeError("target.run: timeoutSec (" + timeout +
          "s) must be below codemode timeout_ms (" + workerData.timeoutMs + "ms)");
      }
      const { timeoutSec: _t, tailLines: _l, ...spawnOpts } = opts;
      const job = await call("jobs.spawn", [tName, cmd, { cwd: defaults.cwd, ...spawnOpts }]);
      const end = Date.now() + timeout * 1000; let waited;
      do {
        const sec = Math.max(0, Math.min(20, Math.ceil((end - Date.now()) / 1000)));
        waited = await call("jobs.wait", [job.id, { target: tName, timeoutSec: sec, tailLines }]);
      } while (!waited.done && Date.now() < end);
      return { jobId: job.id, ...waited };
    };
    if (key === "spawn") return (...a) => call("jobs.spawn", [tName, ...addCwd(a, 1)]);
    return (...a) => {
      if ((key === "find" || key === "grep") && isOpts(a[1])) {
        if (a[2] !== undefined) throw new TypeError("path supplied as options with extra argument");
        a = [a[0], undefined, a[1]];
      }
      if (["agents","skills","skill"].includes(key)) {
        const n = [...a], i = key === "skill" ? 2 : 0;
        n[i] ??= defaults.cwd; return call("target", [key, tName, ...n]);
      }
      const i = key === "write" || key === "grep" || key === "find" ? 2 :
        key === "edit" ? (typeof a[1] === "string" ? 3 : 2) : 1;
      const op = { read: "readFile", write: "writeFile", edit: "editFile" }[key] || key;
      return call("target", [op, tName, ...addCwd(a, i)]);
    };
  });
};
globalThis.inputs = freeze(workerData.inputs || {});
globalThis.vps = {
  help: (topic) => {
    if (Object.hasOwn(workerData.help, topic)) return workerData.help[topic];
    throw new Error("Unknown help topic: " + topic + " (expected target, pi or net)");
  },
  targets: (...a) => call("targets", a), target,
  jobs: proxy(["list","get","wait","logs","cancel","spawn"],
    (_, k) => (...a) => call("jobs." + k, a)),
  pi: proxy(piMethods, (_, k) => (...a) => call("pi." + k, a)),
  net: proxy(netMethods, (_, k) => (...a) => call("net." + k, a)),
};
globalThis.t = target(workerData.target || "local", { cwd: workerData.cwd });
const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
Promise.resolve().then(() => (new AsyncFn('"use strict";\\n' + workerData.code))())
  .then((value) => parentPort.postMessage({ result: value }))
  .catch((e) => parentPort.postMessage({
    failure: { name: e.name, message: e.message, stack: e.stack },
  }));
`;
export class CodeModeRunner {
  constructor(
    private readonly deps: { config: AppConfig; targets: TargetFacade; pi: PiSupervisor },
  ) {}
  async run(
    code: string,
    opts: {
      timeoutMs?: number; inputs?: Record<string, unknown>;
      target?: string; cwd?: string; maxOutputBytes?: number;
    } = {},
  ) {
    const started = Date.now(), logs: string[] = [], images: unknown[] = [];
    const timeout = Math.min(
      Math.max(1, opts.timeoutMs ?? this.deps.config.defaultTimeoutMs ?? 30000),
      this.deps.config.maxTimeoutMs ?? 120000,
    );
    return new Promise((resolve) => {
      let calls = 0, settled = false;
      const worker = new Worker(WORKER_SCRIPT, {
        eval: true,
        workerData: {
          code, inputs: opts.inputs || {}, target: opts.target || "local",
          cwd: opts.cwd, timeoutMs: timeout, help: { pi: piHelp, net: netHelp, target: targetHelp },
        },
      });
      const finish = (res: unknown): void => {
        if (settled) return;
        settled = true; clearTimeout(timer); resolve(res);
      };
      const timer = setTimeout(() => {
        const note = calls
          ? " In-flight remote tool calls may still be executing. Check status before retrying."
          : "";
        finish({ ok: false, output: "", logs, images, error: "Timed out" + note,
          durationMs: Date.now() - started });
        void worker.terminate();
      }, timeout);
      worker.on("error", (e) => finish({ ok: false, output: "", logs, images,
        error: sourceError(e, code), durationMs: Date.now() - started }));
      worker.on("exit", (c) => {
        if (c && !settled) finish({ ok: false, output: "", logs, images,
          error: "Worker exited unexpectedly with code " + c, durationMs: Date.now() - started });
      });
      worker.on("message", async (m) => {
        if (settled) return;
        if (m.log) logs.push(m.log);
        if ("result" in m || m.failure) {
          const errObj = m.failure ? Object.assign(new Error(m.failure.message), {
            name: m.failure.name, stack: m.failure.stack,
          }) : null;
          const failure = errObj ? sourceError(errObj, code) : undefined;
          const fmt = m.result === undefined ? ""
            : typeof m.result === "string" ? m.result : JSON.stringify(m.result);
          const output = logs.length ? JSON.stringify({ result: m.result ?? null, logs }) : fmt;
          const max = Math.min(this.deps.config.maxOutputChars, opts.maxOutputBytes ?? 24576);
          const bytes = Buffer.byteLength(output);
          const finalOutput = bytes > max
            ? this.formatTruncated(m.result, logs, output, bytes, max) : output;
          finish({ ok: !failure, value: m.result, output: finalOutput, logs, images,
            ...(failure ? { error: failure } : {}), durationMs: Date.now() - started });
          void worker.terminate(); return;
        }
        if (!m.path) return;
        if (++calls > 96) {
          worker.postMessage({ reply: true, id: m.id, error: "RPC limit exceeded" }); return;
        }
        try {
          const [name, method] = String(m.path).split(".");
          let value: unknown;
          if (name === "target") {
            const [op, tName, ...args] = m.args;
            value = await this.deps.targets.dispatch(
              "target." + op, [tName, ...args], images as never,
            );
          } else if (name === "targets") {
            value = await this.deps.targets.dispatch("targets.list", m.args, images as never);
          } else if (name === "jobs" || name === "net") {
            value = await this.deps.targets.dispatch(m.path, m.args, images as never);
          } else if (name === "pi") {
            // Reserve time for status retrieval, serialization and the worker round trip.
            const deadline = started + timeout - Math.min(2000, Math.ceil(timeout / 3));
            value = await this.deps.pi.dispatch(method!, m.args, deadline);
          }
          worker.postMessage({ reply: true, id: m.id, value });
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          worker.postMessage({ reply: true, id: m.id, error: msg });
        }
      });
    });
  }
  private formatTruncated(
    res: unknown, logs: string[], out: string, bytes: number, max: number,
  ): string {
    const fields = res && typeof res === "object" && !Array.isArray(res)
      ? Object.entries(res as Record<string, unknown>)
          .map(([k, v]) => ({
            key: k.slice(0, 100), bytes: Buffer.byteLength(JSON.stringify(v) ?? ""),
            ...(Array.isArray(v) ? { length: v.length } : {}),
          }))
          .sort((a, b) => b.bytes - a.bytes).slice(0, 20)
      : [];
    const len = Math.max(0, Math.min(1000, Math.floor(max / 8)));
    const sample = Array.from(out).slice(0, len).join("");
    const logInfo = logs.length
      ? { logCount: logs.length, logsBytes: Buffer.byteLength(JSON.stringify(logs)) } : {};
    const hint = "Filter or slice the result inside the codemode script.";
    const full = JSON.stringify({ truncated: true, originalBytes: bytes, maxOutputBytes: max,
      ...logInfo, fields, sample, hint });
    return Buffer.byteLength(full) <= max ? full : JSON.stringify({
      truncated: true, originalBytes: bytes, maxOutputBytes: max, ...logInfo, hint,
    });
  }
}
