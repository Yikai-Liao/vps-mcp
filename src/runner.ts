import { Worker } from "node:worker_threads";
import type { AppConfig } from "./config.ts";
import type { Entry, Operations } from "./operations.ts";
import type { ImageResult } from "./types.ts";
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
globalThis.inputs = freeze(workerData.inputs || {});
globalThis.tools = Object.create(null);
for (const { name, namespace } of workerData.catalog) {
  const group = tools[namespace] ??= Object.create(null);
  group[name] = input => call(name, input ?? {});
}
freeze(tools);
globalThis.text = log;
globalThis.api = (...names) => {
  const rows = workerData.catalog;
  if (!names.length) {
    return Object.fromEntries(Object.keys(tools).map(ns => [ns, Object.keys(tools[ns])]));
  }
  return names.map(query => {
    const q = String(query).replace(/^tools\\./, "");
    const group = rows.filter(r => r.namespace === q);
    if (group.length) return group.map(r => r.signature).join("\\n");
    const hit = rows.find(r => r.name === q || r.namespace + "." + r.name === q);
    if (!hit) throw new Error("Unknown tool " + q + "; call api() for names");
    return [hit.signature, hit.description, hit.detail].join("\\n");
  }).join("\\n");
};
const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
Promise.resolve().then(() => (new AsyncFn('"use strict";\\n' + workerData.code))())
  .then((value) => {
    if (pending.size) throw new Error("Unawaited tools; check remote work before retrying");
    parentPort.postMessage({ result: value });
  })
  .catch((e) => parentPort.postMessage({
    failure: { name: e.name, message: e.message, stack: e.stack },
  }));
`;
function shape(s: any): string {
  if (s.anyOf) return s.anyOf.map(shape).join("|");
  if (s.enum) return s.enum.map((v: unknown) => JSON.stringify(v)).join("|");
  if (s.type === "array") return shape(s.items ?? {}) + "[]";
  if (s.properties) {
    const args = Object.entries(s.properties).map(([k, v]) =>
      k + (s.required?.includes(k) ? "" : "?") + ":" + shape(v));
    return "{" + args.join(", ") + "}";
  }
  return s.type?.toString().replaceAll(",", "|") ?? "unknown";
}

function signature({ namespace, name, description, parameters, outputSchema }: Entry) {
  return {
    namespace, name, description,
    signature: "tools." + namespace + "." + name + "(" + shape(parameters) + ")",
    detail: "=> " + shape(outputSchema),
  };
}

/** Bun executes with service privileges. Each operation uses the same contract as Pi. */
export class CodeModeRunner {
  private readonly catalog;
  constructor(private readonly deps: {
    config: AppConfig;
    operations: Pick<Operations, "catalog" | "call">;
  }) {
    this.catalog = deps.operations.catalog.map(signature);
  }
  async run(
    code: string,
    opts: {
      timeoutMs?: number; inputs?: Record<string, unknown>;
      maxOutputBytes?: number; recipe?: boolean;
    } = {},
  ) {
    const started = Date.now(), logs: string[] = [], images: ImageResult[] = [];
    const timeout = Math.min(
      Math.max(1, opts.timeoutMs ?? this.deps.config.defaultTimeoutMs ?? 30000),
      this.deps.config.maxTimeoutMs ?? 120000,
    );
    return new Promise((resolve) => {
      let calls = 0, logged = 0, settled = false;
      const worker = new Worker(WORKER_SCRIPT, {
        eval: true,
        workerData: {
          code, inputs: opts.inputs,
          catalog: opts.recipe ? this.catalog.filter(t => t.name !== "script") : this.catalog,
        },
      });
      const finish = (res: unknown): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ durationMs: Date.now() - started, logs, images, ...(res as object) });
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
        if ("log" in m) {
          logged += Buffer.byteLength(m.log);
          if (logged > 2 ** 20 || logs.length >= 10000) {
            finish({ ok: false, error: "Console limit exceeded; filter before logging" });
            void worker.terminate();
          } else logs.push(m.log);
          return;
        }
        if ("result" in m || m.failure) {
          try {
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
              truncated: bytes > max,
              ...(failure ? { error: failure } : {}), durationMs: Date.now() - started });
          } catch {
            finish({ ok: false, error: "Return JSON-serializable data" });
          }
          void worker.terminate(); return;
        }
        if (!m.path) return;
        if (++calls > 96) {
          worker.postMessage({ reply: true, id: m.id, error: "RPC limit exceeded" }); return;
        }
        try {
          const deadline = started + timeout - Math.min(2000, Math.ceil(timeout / 3));
          if (opts.recipe && m.path === "script") throw new Error("Nested recipe");
          const value = await this.deps.operations.call(m.path, m.args, { deadline, images });
          if (!settled) worker.postMessage({ reply: true, id: m.id, value });
        } catch (e) {
          const error = e instanceof Error ? e.message : String(e);
          if (!settled) worker.postMessage({ reply: true, id: m.id, error });
        }
      });
    });
  }
  async recipe(code: string, inputs: Record<string, unknown>, deadline: number) {
    const result = await this.run(code, {
      inputs, recipe: true, timeoutMs: deadline - Date.now(),
    }) as { ok: boolean; error?: string; truncated?: boolean; output: string;
      value: unknown; images: ImageResult[]; logs: string[] };
    if (!result.ok) throw new Error(result.error ?? "Recipe failed");
    if (result.images.length) throw new Error("Return image paths, not attachments, in recipes");
    if (result.truncated) return JSON.parse(result.output);
    return { value: result.value ?? null, ...(result.logs.length ? { logs: result.logs } : {}) };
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
