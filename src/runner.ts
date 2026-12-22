import { Worker } from "node:worker_threads";
import type { AppConfig } from "./config.ts";
import type { TargetFacade } from "./target.ts";
import type { PiSupervisor } from "./pi.ts";

export class CodeModeRunner {
  constructor(
    private readonly deps: {
      config: AppConfig;
      targets: TargetFacade;
      pi: PiSupervisor;
    },
  ) {}

  async run(code: string, options: { timeoutMs?: number } = {}) {
    const started = Date.now();
    const output: string[] = [];
    const logs: string[] = [];
    const images: unknown[] = [];
    const workerCode = `
      const { parentPort, workerData } = require("node:worker_threads");
      const pending = new Map();
      let next = 0;
      const call = (path, args) => new Promise((resolve, reject) => {
        const id = ++next;
        pending.set(id, { resolve, reject });
        parentPort.postMessage({ id, path, args });
      });
      parentPort.on("message", (m) => {
        if (m.reply) {
          const p = pending.get(m.id);
          if (!p) return;
          pending.delete(m.id);
          m.error ? p.reject(new Error(m.error)) : p.resolve(m.value);
        }
      });
      const formatLog = (value) => {
        if (typeof value === "string") return value;
        try { return JSON.stringify(value); } catch { return String(value); }
      };
      const writeLog = (...values) => parentPort.postMessage({
        log: values.map(formatLog).join(" ")
      });
      globalThis.console = {
        log: writeLog, info: writeLog, warn: writeLog, error: writeLog, debug: writeLog
      };
      globalThis.vps = {
        targets: (...a) => call("targets", a),
        target: (name) => {
          const targetName = name ?? "local";
          return new Proxy({}, {
            get: (_, key) => {
              if (key === "worktree") return {
                ensure: (...args) => call("target", ["ensureWorktree", targetName, ...args]),
                remove: (...args) => call("target", ["removeWorktree", targetName, ...args])
              };
              if (key === "pi") return new Proxy({}, {
                get: (_, m) => (...a) => {
                  if (m === "models" || m === "list" || m === "spawn") {
                    return call("pi." + m, [{ target: targetName, ...(a[0] || {}) }]);
                  }
                  const twoArg = ["subagent", "send", "steer", "followUp"].includes(String(m));
                  const idx = twoArg ? 2 : 1;
                  const next = [...a]; next[idx] = { target: targetName, ...(next[idx] || {}) };
                  return call("pi." + m, next);
                }
              });
              if (key === "spawn") return (...args) =>
                call("jobs.spawn", [targetName, ...args]);
              return (...args) => {
                const methods = { read: "readFile", write: "writeFile", edit: "editFile" };
                return call("target", [methods[key] || key, targetName, ...args]);
              };
            }
          });
        },
        jobs: new Proxy({}, { get: (_, k) => (...a) => call("jobs." + k, a) }),
        pi: new Proxy({}, { get: (_, k) => (...a) => call("pi." + k, a) })
      };
      const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
      Promise.resolve().then(() => (new AsyncFn(workerData.code))())
        .then(value => parentPort.postMessage({ result: value }))
        .catch(error => parentPort.postMessage({ failure: String(error) }));
    `;
    let calls = 0;
    return new Promise((resolve) => {
      const timeout = Math.min(options.timeoutMs ?? 18000, 20000);
      const worker = new Worker(workerCode, { eval: true, workerData: { code } });
      const timer = setTimeout(() => {
        finish({ ok: false, output: "", logs, images, error: "Timed out",
          durationMs: Date.now() - started });
        void worker.terminate();
      }, timeout);
      let settled = false;
      const finish = (result: any): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      worker.on("error", (error) => {
        finish({ ok: false, output: "", logs, images, error: String(error),
          durationMs: Date.now() - started });
      });
      worker.on("exit", (code) => {
        if (code !== 0) {
          finish({ ok: false, output: "", logs, images,
            error: `Worker exited unexpectedly with code ${code}`,
            durationMs: Date.now() - started });
        }
      });
      worker.on("message", async (message) => {
        if (message.log) logs.push(message.log);
        if ("result" in message || message.failure) {
          if (settled) return;
          const formatted = message.result === undefined
            ? ""
            : typeof message.result === "string"
              ? message.result : JSON.stringify(message.result, null, 2);
          const combined = message.result === undefined
            ? logs.join("\\n") || (logs.length ? "(empty result)" : "")
            : [formatted, ...logs].filter(Boolean).join("\\n");
          output.push(combined);
          finish({ ok: !message.failure, value: message.result, output: output.join("").slice(
            0, this.deps.config.maxOutputChars), logs, images,
            ...(message.failure ? { error: message.failure } : {}),
            durationMs: Date.now() - started });
          void worker.terminate();
          return;
        }
        if (!message.path) return;
        if (++calls > 96) {
          worker.postMessage({ reply: true, id: message.id, error: "RPC limit exceeded" });
          return;
        }
        try {
          const [name, method] = message.path.split(".");
          let value: unknown;
          if (name === "target") {
            const [operation, target, ...args] = message.args;
            value = await this.deps.targets.dispatch(
              `target.${operation}`, [target, ...args], images as any,
            );
          } else if (name === "targets") {
            value = await this.deps.targets.dispatch("targets.list", message.args, images as any);
          } else if (name === "jobs") {
            value = await this.deps.targets.dispatch(
              `jobs.${method}`, message.args, images as any,
            );
          } else if (name === "pi") {
            value = await this.deps.pi.dispatch(method, message.args);
          }
          worker.postMessage({ reply: true, id: message.id, value });
        } catch (error) {
          worker.postMessage({ reply: true, id: message.id, error: String(error) });
        }
      });
    });
  }
}
