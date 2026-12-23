import { Worker } from "node:worker_threads";
import type { AppConfig } from "./config.ts";
import type { TargetFacade } from "./target.ts";
import type { PiSupervisor } from "./pi.ts";

function sourceError(error: unknown, code: string): string {
  const e = error instanceof Error ? error : new Error(String(error));
  const name = e.name || "Error";
  const match = e.name === "SyntaxError"
    ? /<parse> \(:(\d+)(?::(\d+))?\)/.exec(e.stack || "")
    : /anonymous \([^\n]*:(\d+):(\d+)\)/.exec(e.stack || "");
  const line = match ? Math.max(1, Number(match[1]) - 3) : undefined;
  const col = match?.[2] ? Number(match[2]) : undefined;
  const lines = code.split("\n");
  const excerpt = line ? lines.slice(Math.max(0, line - 3), Math.min(lines.length, line + 2))
    .map((v, i) => `${Math.max(1, line - 2) + i}: ${v}`).join("\n") : "";
  return `${name}${line ? ` at line ${line}${col ? `, column ${col}` : ""}` : ""}: ${e.message}${excerpt ? "\n" + excerpt : ""}`;
}

const PI_HELP = "type PiOpts = {target?:string,tail?:number,includeSubagents?:boolean};\nvps.pi.models(opts?:{target?:string,cwd?:string,refresh?:boolean}):Promise<unknown>;\nvps.pi.list(opts?:{target?:string,cwd?:string,status?:string,limit?:number,includeArchived?:boolean,verbose?:boolean}):Promise<unknown[]>;\nvps.pi.status(id:string,opts?:PiOpts):Promise<unknown>; vps.pi.subagent(id:string,subagentId:string,opts?:PiOpts):Promise<unknown>;\nvps.pi.wait(ids:string|string[],opts?:PiOpts & {timeoutSec?:number,mode?:\"any\"|\"all\"}):Promise<unknown>;\nvps.pi.spawn(opts:{prompt:string,target?:string,cwd?:string,model?:string,thinking?:string,title?:string,key?:string,wait?:boolean,timeoutSec?:number,worktree?:boolean|object,background?:boolean,autoApprove?:boolean,workspaceId?:string,labels?:Record<string,string>}):Promise<unknown>;\nvps.pi.send(id:string,prompt:string,opts?:PiOpts & {behavior?:string,wait?:boolean,timeoutSec?:number,mode?:\"any\"|\"all\"}):Promise<unknown>; vps.pi.steer/followUp use the same signature;\nvps.pi.configure(id:string,opts:{target?:string,model?:string,thinking?:string,title?:string,labels?:Record<string,string>,autoApprove?:boolean}):Promise<unknown>;\nvps.pi.permit(id:string,opts:{target?:string,all?:boolean,requestId?:string,behavior?:string,selectedActionId?:string,updatedInput?:object,message?:string}):Promise<unknown>;\nvps.pi.stop(id:string,opts?:{target?:string,delete?:boolean,archive?:boolean}):Promise<unknown>.\n";

export class CodeModeRunner {
  constructor(private readonly deps: { config: AppConfig; targets: TargetFacade; pi: PiSupervisor }) {}

  async run(code: string, options: { timeoutMs?: number; inputs?: Record<string, unknown>; target?: string; cwd?: string; maxOutputBytes?: number } = {}) {
    const started = Date.now(), logs: string[] = [], images: unknown[] = [];
    const workerCode = `
      const { parentPort, workerData } = require("node:worker_threads");
      const pending = new Map(); let next = 0;
      const call = (path, args) => new Promise((resolve, reject) => {
        const id = ++next; pending.set(id, {resolve, reject});
        parentPort.postMessage({id, path, args});
      });
      parentPort.on("message", m => { if (!m.reply) return; const p = pending.get(m.id);
        if (!p) return; pending.delete(m.id); m.error ? p.reject(new Error(m.error)) : p.resolve(m.value); });
      const freeze = v => { if (!v || typeof v !== "object" || Object.isFrozen(v)) return v;
        Object.freeze(v); for (const x of Object.values(v)) freeze(x); return v; };
      const format = v => typeof v === "string" ? v : (() => { try { return JSON.stringify(v); } catch { return String(v); } })();
      const log = (...v) => parentPort.postMessage({log: v.map(format).join(" ")});
      globalThis.console = {log, info:log, warn:log, error:log, debug:log};
      const targetMethods = ["read","image","write","edit","grep","find","exec","run","spawn","worktree","pi","agents","skills","skill"];
      const proxy = (names, get) => new Proxy({}, {get, ownKeys: () => names,
        getOwnPropertyDescriptor: (_, key) => names.includes(key) ? {enumerable:true, configurable:true} : undefined});
      const target = (name, defaults = {}) => { const targetName = name ?? "local"; return proxy(targetMethods, (_, key) => {
        const addCwd = (args, index) => { const n = [...args]; if (defaults.cwd !== undefined && (n[index] === undefined || (n[index] !== null && typeof n[index] === "object" && !Array.isArray(n[index])))) n[index] = {cwd:defaults.cwd, ...n[index]}; return n; };
        if (key === "worktree") return {ensure: (...a) => call("target", ["ensureWorktree", targetName, ...a]), remove: (...a) => call("target", ["removeWorktree", targetName, ...a])};
        if (key === "pi") return proxy(["models","list","status","subagent","wait","spawn","send","steer","followUp","configure","permit","stop"], (_, m) => (...a) => {
          if (m === "models" || m === "list" || m === "spawn") return call("pi." + m, [{target:targetName, ...(a[0] || {})}]);
          const two = ["subagent","send","steer","followUp"].includes(String(m)), i = two ? 2 : 1;
          const n = [...a]; n[i] = {target:targetName, ...(n[i] || {})}; return call("pi." + m, n);
        });
        if (key === "run") return async (cmd, opts = {}) => {
          if (!opts || typeof opts !== "object" || Array.isArray(opts)) throw new TypeError("target.run: options must be an object");
          const allowed = ["cwd","env","stdin","timeoutSec","tailLines"];
          for (const k of Object.keys(opts)) if (!allowed.includes(k)) throw new TypeError("target.run: unknown option " + k + " (allowed: " + allowed.join(", ") + ")");
          const timeout = opts.timeoutSec ?? 30, tailLines = opts.tailLines ?? 80;
          if (!Number.isFinite(timeout) || timeout < 0 || !Number.isInteger(tailLines) || tailLines < 0) throw new TypeError("target.run: invalid timeoutSec or tailLines");
          const {timeoutSec, tailLines: tail, ...spawnOpts} = opts;
          const job = await call("jobs.spawn", [targetName, cmd, {cwd:defaults.cwd, ...spawnOpts}]);
          const end = Date.now() + timeout * 1000; let waited;
          do { const seconds = Math.max(0, Math.min(20, Math.ceil((end - Date.now()) / 1000)));
            waited = await call("jobs.wait", [job.id, {target:targetName, timeoutSec:seconds, tailLines}]);
          } while (!waited.done && Date.now() < end);
          return {jobId:job.id, ...waited};
        };
        if (key === "spawn") return (...a) => call("jobs.spawn", [targetName, ...addCwd(a, 1)]);
        return (...a) => { if ((key === "find" || key === "grep") && a[1] !== null && typeof a[1] === "object" && !Array.isArray(a[1])) { if (a[2] !== undefined) throw new TypeError("path supplied as options with an extra argument"); a = [a[0], undefined, a[1]]; } if (["agents","skills","skill"].includes(key)) { const n = [...a], i = key === "skill" ? 2 : 0; n[i] ??= defaults.cwd; return call("target", [key, targetName, ...n]); }
          const index = key === "write" || key === "grep" || key === "find" ? 2 : key === "edit" ? (typeof a[1] === "string" ? 3 : 2) : 1;
          return call("target", [{read:"readFile",write:"writeFile",edit:"editFile"}[key] || key, targetName, ...addCwd(a, index)]); };
      }); };
      globalThis.inputs = freeze(workerData.inputs || {});
      globalThis.vps = {help: topic => { if (topic !== "pi") throw new Error("Unknown help topic: " + topic); return workerData.piHelp; }, targets: (...a) => call("targets", a), target,
        jobs: proxy(["list","get","wait","logs","cancel","spawn"], (_, k) => (...a) => call("jobs." + k, a)),
        pi: proxy(["models","list","status","subagent","wait","spawn","send","steer","followUp","configure","permit","stop"], (_, k) => (...a) => call("pi." + k, a))};
      globalThis.t = target(workerData.target || "local", {cwd:workerData.cwd});
      const AsyncFn = Object.getPrototypeOf(async function(){}).constructor;
      Promise.resolve().then(() => (new AsyncFn('"use strict";\\n' + workerData.code))()).then(value => parentPort.postMessage({result:value}))
        .catch(error => parentPort.postMessage({failure:{name:error.name, message:error.message, stack:error.stack}}));
    `;
    return new Promise(resolve => {
      let calls = 0, settled = false;
      const timeout = Math.min(Math.max(1, options.timeoutMs ?? this.deps.config.defaultTimeoutMs ?? 30000),
        this.deps.config.maxTimeoutMs ?? 120000);
      const worker = new Worker(workerCode, {eval:true, workerData:{code, inputs:options.inputs || {}, target:options.target || "local", cwd:options.cwd, piHelp:PI_HELP}});
      const finish = (result: any) => { if (settled) return; settled = true; clearTimeout(timer); resolve(result); };
      const timer = setTimeout(() => { finish({ok:false, output:"", logs, images, error:"Timed out" +
        (calls ? " In-flight remote tool calls may still be executing. Check status before retrying." : ""),
        durationMs:Date.now()-started}); void worker.terminate(); }, timeout);
      worker.on("error", e => finish({ok:false, output:"", logs, images, error:sourceError(e, code), durationMs:Date.now()-started}));
      worker.on("exit", c => { if (c && !settled) finish({ok:false, output:"", logs, images, error:"Worker exited unexpectedly with code " + c, durationMs:Date.now()-started}); });
      worker.on("message", async m => {
        if (m.log) logs.push(m.log);
        if ("result" in m || m.failure) {
          const failure = m.failure ? sourceError(Object.assign(new Error(m.failure.message), {name:m.failure.name, stack:m.failure.stack}), code) : undefined;
          const formatted = m.result === undefined ? "" : typeof m.result === "string" ? m.result : JSON.stringify(m.result);
          const output = logs.length ? JSON.stringify({result:m.result ?? null, logs}) : formatted;
          const max = Math.min(this.deps.config.maxOutputChars, options.maxOutputBytes ?? 24576);
          let finalOutput = output;
          const bytes = Buffer.byteLength(output);
          if (bytes > max) {
            const fields = m.result && typeof m.result === "object" && !Array.isArray(m.result)
              ? Object.entries(m.result).map(([key, value]) => ({key, bytes: Buffer.byteLength(JSON.stringify(value) ?? ""), ...(Array.isArray(value) ? {length:value.length} : {})})).sort((a, b) => b.bytes - a.bytes) : [];
            const sample = Array.from(output).slice(0, Math.max(0, Math.min(1000, Math.floor(max / 8)))).join("");
            finalOutput = JSON.stringify({truncated:true, originalBytes:bytes, maxOutputBytes:max, fields:fields.slice(0,20).map(field => ({...field, key:field.key.slice(0,100)})), sample, hint:"Filter or slice the result inside the codemode script."});
            if (Buffer.byteLength(finalOutput) > max) {
              finalOutput = JSON.stringify({truncated:true, originalBytes:bytes, maxOutputBytes:max, hint:"Filter or slice the result inside the codemode script."});
            }
          }
          finish({ok:!failure, value:m.result, output:finalOutput, logs, images, ...(failure ? {error:failure} : {}), durationMs:Date.now()-started});
          void worker.terminate(); return;
        }
        if (!m.path) return;
        if (++calls > 96) { worker.postMessage({reply:true,id:m.id,error:"RPC limit exceeded"}); return; }
        try {
          const [name, method] = m.path.split("."); let value;
          if (name === "target") { const [operation, targetName, ...args] = m.args; value = await this.deps.targets.dispatch("target." + operation, [targetName, ...args], images as any); }
          else if (name === "targets") value = await this.deps.targets.dispatch("targets.list", m.args, images as any);
          else if (name === "jobs") value = await this.deps.targets.dispatch("jobs." + method, m.args, images as any);
          else if (name === "pi") value = await this.deps.pi.dispatch(method, m.args);
          worker.postMessage({reply:true,id:m.id,value});
        } catch (e) { worker.postMessage({reply:true,id:m.id,error:e instanceof Error ? e.message : String(e)}); }
      });
    });
  }
}
