import { constants } from "node:fs";
import { access, mkdir, open, readdir, realpath, stat, statfs } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { jobOutput, readLog } from "./job-output.ts";
import { jobRequest } from "./job-request.ts";
import {
  asRecord, defaultCwd, gitWorktree, num, str, writeAtomicBytes, type Params,
} from "./agent-fs.ts";
export interface JobMeta {
  strictHeavy?: boolean;
  id: string; key?: string; cwd: string; cmd: string; pid: number; pgid: number;
  startSec: number; worktreeRepo?: string; worktreeLane?: string; createdAt: number;
}
export interface JobExit {
  exitCode: number; status: string; finishedAt: number; finishedAtMs?: number; error?: string;
}
let activeJobsDir = "./jobs";
export const setJobsDir = (dir: string): void => { activeJobsDir = dir; };
export const getJobsDir = (): string => activeJobsDir;
const JOB_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
export const jobDir = (id: string): string => {
  if (!JOB_ID_RE.test(id) || id.includes("..")) throw new Error(`invalid job id: ${id}`);
  return join(activeJobsDir, id);
};
const writeAtomicJson = (p: string, v: unknown): Promise<void> =>
  writeAtomicBytes(p, JSON.stringify(v), 0o600, ".json");
const readJson = async <T>(p: string): Promise<T> => JSON.parse(await Bun.file(p).text()) as T;
const readMeta = (id: string): Promise<JobMeta> => readJson<JobMeta>(join(jobDir(id), "meta.json"));
const readExit = (id: string): Promise<JobExit> => readJson<JobExit>(join(jobDir(id), "exit.json"));
export function isGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 0) return false;
  try { process.kill(-pgid, 0); return true; }
  catch (err) { return (err as NodeJS.ErrnoException)?.code === "EPERM"; }
}
export function limitOutput(text: string, limitBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= limitBytes) return text;
  let head = Math.floor(limitBytes / 5);
  while (head > 0 && (buf[head]! & 0xc0) === 0x80) head--;
  let tail = buf.byteLength - Math.floor((limitBytes * 4) / 5);
  while (tail < buf.byteLength && (buf[tail]! & 0xc0) === 0x80) tail++;
  return buf.subarray(0, head).toString("utf8") +
    `\n[TRUNCATED: omitted ${tail - head} bytes]\n` + buf.subarray(tail).toString("utf8");
}
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
export function buildJobEnv(raw: unknown): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return env;
  for (const [k, v] of Object.entries(raw as Params)) {
    if (!ENV_KEY_RE.test(k) || k === "LD_PRELOAD" || k === "TMPDIR") {
      throw new Error(`unsafe environment key: ${k}`);
    }
    env[k] = String(v);
  }
  return env;
}
const stringArgs = (raw: unknown): string[] | null =>
  Array.isArray(raw) && raw.length && raw.every((x) => typeof x === "string")
    ? (raw as string[]) : null;
export const formatArgvDisplay = (argv: string[]): string =>
  argv.map((a) => (/[\s"'\\]/.test(a) || a === "" ? JSON.stringify(a) : a)).join(" ");
async function checkDisk(path: string): Promise<void> {
  let dir: string;
  try { dir = await realpath(path); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT" || path === dirname(path)) throw e;
    return checkDisk(dirname(path));
  }
  const fsType = (await statfs(dir)).type >>> 0;
  if (/^\/tmp(?:\/|$)/.test(dir) || fsType === 0x01021994 || fsType === 0x858458f6) {
    throw new Error("strictHeavy requires disk-backed TMPDIR outside /tmp");
  }
}
export async function resolveExecArgv(m: Params, command: string): Promise<string[]> {
  const base = stringArgs(m.argv) ?? ["bash", "-lc", command];
  if (m.heavy === true || m.strictHeavy === true) {
    const heavyBin = process.env.VPS_HEAVY_BUILD_CMD?.trim() || "/usr/local/bin/heavy-build";
    const exists = await stat(heavyBin).then(s => s.isFile()).catch(() => false);
    if (m.strictHeavy === true) {
      const executable = exists && await access(heavyBin, constants.X_OK).then(
        () => true, () => false,
      );
      if (!executable) throw new Error("strictHeavy requires executable heavy-build");
      return [resolve(heavyBin), "--", ...base];
    }
    if (exists) {
      return [heavyBin, "--", ...base];
    }
  }
  return base;
}
async function snapshot(id: string, tailLines: number): Promise<Record<string, unknown>> {
  let meta: JobMeta;
  try { meta = await readMeta(id); }
  catch (e) { return { id, status: "failed", error: e instanceof Error ? e.message : String(e) }; }
  let status = "running", exitCode: number | null = null, finishedMs: number | null = null;
  let state = await readExit(id).catch(() => null);
  if (!state && !isGroupAlive(meta.pgid)) {
    await Bun.sleep(20);
    state = await readExit(id).catch(() => null);
  }
  if (state) {
    status = state.status; exitCode = state.exitCode;
    finishedMs = state.finishedAtMs ?? (state.finishedAt > 0 ? state.finishedAt * 1000 : null);
  } else if (!isGroupAlive(meta.pgid)) { status = "failed"; }
  const started = meta.createdAt > 0 ? meta.createdAt : meta.startSec * 1000;
  const out: Record<string, unknown> = {
    id: meta.id, cwd: meta.cwd, startedAt: started, cmd: meta.cmd, status, pid: meta.pid,
    exitCode, reachability: "ok", elapsedMs: Math.max(0, (finishedMs ?? Date.now()) - started),
    worktreeRepo: meta.worktreeRepo ?? "", worktreeLane: meta.worktreeLane ?? "",
  };
  if (status === "failed" && exitCode === null) {
    out.error = "job outcome unknown: missing exit record";
  }
  if (tailLines > 0) {
    const log = await readLog(join(jobDir(id), "output.log")).catch(() => null);
    out.logTail = (log?.text ?? "").split("\n").slice(-tailLines).join("\n");
    out.logBytes = log?.totalBytes ?? 0;
  }
  return out;
}
async function procExec(m: Params): Promise<unknown> {
  if (m.strictHeavy === true) throw new Error("strictHeavy requires job.spawn");
  let sec = num(m.timeoutSec, 18);
  if (sec < 1 || sec > 18) sec = 18;
  const started = Date.now(), argv = await resolveExecArgv(m, str(m, "cmd"));
  const stdin = typeof m.stdin === "string"
    ? new TextEncoder().encode(m.stdin) : ("ignore" as const);
  const proc = Bun.spawn(argv, {
    cwd: defaultCwd(str(m, "cwd")), env: buildJobEnv(m.env), stdin,
    stdout: "pipe", stderr: "pipe", detached: true,
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { process.kill(-proc.pid, "SIGKILL"); } catch { proc.kill("SIGKILL"); }
  }, sec * 1000);
  const [code, stdout, stderr] = await Promise.all([
    proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text(),
  ]);
  clearTimeout(timer);
  return { exitCode: timedOut && code === 0 ? 124 : code, stdout: limitOutput(stdout, 24576),
    stderr: limitOutput(stderr, 24576), timedOut, durationMs: Date.now() - started };
}
const jobIds = async (): Promise<string[]> =>
  (await readdir(activeJobsDir, { withFileTypes: true }).catch(() => []))
    .filter((e) => e.isDirectory()).map((e) => e.name);
let spawnTail = Promise.resolve(), spawnSeq = 0;
async function withSpawnLock<T>(fn: () => Promise<T>): Promise<T> {
  const prev = spawnTail; let release!: () => void;
  spawnTail = prev.then(() => new Promise<void>((r) => { release = r; }));
  await prev;
  try { return await fn(); } finally { release(); }
}
async function replayJob(id: string) {
  // Another agent may have won the claim and still be publishing metadata.
  for (let i = 0; i < 25; i++) {
    const row = await snapshot(id, 0);
    if (!row.error) return { ...row, deduplicated: true };
    if (row.pid) break;
    await Bun.sleep(20);
  }
  throw new Error(`requestId outcome unknown for job ${id}; not redispatched`);
}
async function spawnJob(m: Params): Promise<unknown> {
  return withSpawnLock(async () => {
    const request = jobRequest(activeJobsDir, m);
    const replay = await request?.lookup();
    if (replay) return replayJob(replay);
    let command = str(m, "cmd"), cwd = str(m, "cwd"), worktreeRepo = "", worktreeLane = "";
    const key = str(m, "key");
    if (!command) {
      const argv = stringArgs(m.argv);
      if (!argv) throw new Error("cmd or argv required");
      command = formatArgvDisplay(argv);
    }
    if (m.worktree && typeof m.worktree === "object" && !Array.isArray(m.worktree)) {
      const wt = asRecord(m.worktree);
      worktreeRepo = str(wt, "repo"); worktreeLane = str(wt, "lane");
      if (!worktreeRepo || !worktreeLane) throw new Error("worktree repo and lane required");
    }
    if (m.strictHeavy !== undefined && typeof m.strictHeavy !== "boolean") {
      throw new Error("strictHeavy must be boolean");
    }
    const strictHeavy = m.strictHeavy === true;
    const env = buildJobEnv(m.env);
    const argv = await resolveExecArgv(m, str(m, "cmd"));
    if (strictHeavy) await checkDisk(resolve(activeJobsDir));
    if (key) {
      for (const existing of await jobIds()) {
        const meta = await readMeta(existing).catch(() => null);
        if (meta && meta.key === key && isGroupAlive(meta.pgid)) {
          if (strictHeavy && !meta.strictHeavy) throw new Error("key conflicts with strictHeavy");
          return replayJob(await request?.claim(existing) ?? existing);
        }
      }
    }
    const id = `${BigInt(Date.now()) * 1000000n + BigInt(++spawnSeq % 1000000)}-${process.pid}`;
    const winner = await request?.claim(id);
    if (winner) return replayJob(winner);
    if (worktreeRepo) {
      const base = str(asRecord(m.worktree), "baseRef");
      cwd = (await gitWorktree(worktreeRepo, worktreeLane, base, "ensure")).path!;
    }
    cwd = defaultCwd(cwd);
    const dir = jobDir(id);
    await mkdir(dir, { recursive: true });
    if (strictHeavy) {
      await checkDisk(dir);
      env.TMPDIR = join(await realpath(dir), "tmp");
      await mkdir(env.TMPDIR, { mode: 0o700 });
    }
    const fh = await open(join(dir, "output.log"), "a", 0o600);
    const stdin = typeof m.stdin === "string"
      ? new TextEncoder().encode(m.stdin) : ("ignore" as const);
    let proc: Bun.Subprocess;
    try {
      proc = Bun.spawn(argv, { cwd, env, stdin, stdout: fh.fd, stderr: fh.fd, detached: true });
    } finally { await fh.close(); }
    proc.unref();
    const now = Date.now();
    const meta: JobMeta = {
      id, strictHeavy, ...(key ? { key } : {}), cwd, cmd: command, pid: proc.pid, pgid: proc.pid,
      startSec: Math.floor(now / 1000), ...(worktreeRepo ? { worktreeRepo } : {}),
      ...(worktreeLane ? { worktreeLane } : {}), createdAt: now,
    };
    try { await writeAtomicJson(join(dir, "meta.json"), meta); }
    catch (err) {
      try { process.kill(-proc.pid, "SIGKILL"); } catch { proc.kill("SIGKILL"); }
      throw err;
    }
    void proc.exited.then(async (code) => {
      const exitPath = join(dir, "exit.json");
      if (await stat(exitPath).then(() => true).catch(() => false)) return;
      const doneNow = Date.now();
      await writeAtomicJson(exitPath, {
        exitCode: code, status: code === 0 ? "succeeded" : "failed",
        finishedAt: Math.floor(doneNow / 1000), finishedAtMs: doneNow,
      }).catch(() => {});
    });
    return snapshot(id, 0);
  });
}
export async function listJobs(m: Params): Promise<unknown[]> {
  const limit = num(m.limit, 20), filter = str(m, "status");
  if (limit < 0) throw new Error("limit must be non-negative");
  if (filter && filter !== "all" && filter !== "running") {
    throw new Error("status must be running or all");
  }
  const metas: Array<{ id: string; startMs: number }> = [];
  for (const id of await jobIds()) {
    const meta = await readMeta(id).catch(() => null);
    if (meta) {
      metas.push({ id, startMs: meta.createdAt > 0 ? meta.createdAt : meta.startSec * 1000 });
    }
  }
  metas.sort((a, b) => b.startMs - a.startMs || (a.id < b.id ? 1 : -1));
  const tailLines = num(m.tailLines, 0), out: Record<string, unknown>[] = [];
  for (const item of metas) {
    if (out.length >= limit) break;
    const row = await snapshot(item.id, tailLines);
    if (filter === "running" && row.status !== "running") continue;
    if (typeof row.cmd === "string") {
      const c = Array.from(row.cmd);
      if (c.length > 160) row.cmd = c.slice(0, 160).join("") + "…";
    }
    out.push(row);
  }
  return out;
}
async function waitJobs(m: Params): Promise<unknown> {
  const ids: string[] = [];
  if (Array.isArray(m.ids)) for (const v of m.ids) { if (typeof v === "string" && v) ids.push(v); }
  else if (typeof m.ids === "string" && m.ids) ids.push(m.ids);
  if (str(m, "id")) ids.push(str(m, "id"));
  if (!ids.length) throw new Error("ids required");
  const timeoutSec = num(m.timeoutSec, 20), pat = str(m, "untilPattern");
  const matcher = pat ? new RegExp(pat) : null, needAll = str(m, "mode") === "all";
  const tailLines = num(m.tailLines, 0), started = Date.now();
  while (true) {
    const rows: Record<string, unknown>[] = [];
    let doneCount = 0, matchCount = 0, matchedJobId = "", matchedLine = "";
    for (const id of ids) {
      const row = await snapshot(id, tailLines);
      rows.push(row);
      if (["succeeded", "failed", "cancelled"].includes(String(row.status))) doneCount++;
      if (matcher) {
        const logText = await Bun.file(join(jobDir(id), "output.log")).text().catch(() => "");
        for (const line of logText.split("\n")) {
          if (matcher.test(line)) {
            matchCount++; if (!matchedJobId) { matchedJobId = id; matchedLine = line; }
            break;
          }
        }
      }
    }
    const matched = matcher !== null && (needAll ? matchCount === ids.length : matchCount > 0);
    const done = (needAll ? doneCount === ids.length : doneCount > 0) || matched;
    const elapsedMs = Date.now() - started;
    if (done || elapsedMs >= timeoutSec * 1000) {
      return { done, waitExpired: !done, matched: done ? matched : false,
        matchedJobId, matchedLine, elapsedMs, jobs: rows };
    }
    await Bun.sleep(100);
  }
}
export async function handleJobs(method: string, m: Params): Promise<unknown> {
  switch (method) {
    case "proc.exec": return procExec(m);
    case "job.submit":
    case "job.lookup": {
      if (m.requestId === undefined) throw new Error("requestId required");
      if (method === "job.submit") return spawnJob(m);
      const id = await jobRequest(activeJobsDir, m)!.lookup(false);
      return id ? replayJob(id) : null;
    }
    case "job.spawn": return spawnJob(m);
    case "job.list": return listJobs(m);
    case "job.status": {
      if (!str(m, "id")) throw new Error("id required");
      return snapshot(str(m, "id"), num(m.tailLines, 0));
    }
    case "job.summary":
    case "job.logs":
      return jobOutput(join(jobDir(str(m, "id")), "output.log"), m, method === "job.summary");
    case "job.wait": return waitJobs(m);
    case "job.cancel": {
      const id = str(m, "id"), meta = await readMeta(id);
      if (isGroupAlive(meta.pgid)) {
        try { process.kill(-meta.pgid, "SIGTERM"); }
        catch (e) { if ((e as NodeJS.ErrnoException)?.code !== "ESRCH") throw e; }
        for (let i = 0; i < 16 && isGroupAlive(meta.pgid); i++) await Bun.sleep(25);
        if (isGroupAlive(meta.pgid)) {
          try { process.kill(-meta.pgid, "SIGKILL"); }
          catch (e) { if ((e as NodeJS.ErrnoException)?.code !== "ESRCH") throw e; }
          for (let i = 0; i < 12 && isGroupAlive(meta.pgid); i++) await Bun.sleep(20);
        }
        if (isGroupAlive(meta.pgid)) throw new Error("process group did not terminate");
        const cancelNow = Date.now();
        await writeAtomicJson(join(jobDir(id), "exit.json"), {
          exitCode: -15, status: "cancelled",
          finishedAt: Math.floor(cancelNow / 1000), finishedAtMs: cancelNow,
        });
      }
      if (meta.worktreeRepo && meta.worktreeLane) {
        await gitWorktree(meta.worktreeRepo, meta.worktreeLane, "", "remove").catch(() => {});
      }
      return snapshot(id, 0);
    }
    default: throw new Error(`unsupported job method: ${method}`);
  }
}
