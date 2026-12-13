import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { type AppConfig, resolveTargetPath } from "./config.ts";
import { type TransportRegistry } from "./transport.ts";

/**
 * Single-authority asynchronous job state machine persisted in bun:sqlite.
 *
 * Concurrency invariants:
 * - Per-target admission is serialized and executes idempotency check + maxJobs cap +
 *   active worktree-lane conflict check + INSERT('accepted') inside a BEGIN IMMEDIATE transaction.
 * - Monotonic state transitions: accepted -> running -> succeeded | failed | cancelled.
 * - In-flight cancellation during spawnDetached is detected via SQLite changes===0 and kills
 *   the newly spawned PGID immediately.
 * - cancel() checks exitPath first before signalling to prevent killing reused PIDs, and
 *   marks 'cancelled' before signalling to prevent reconcile() races.
 */

export type JobStatus = "accepted" | "running" | "succeeded" | "failed" | "cancelled";

export interface JobRecord {
  id: string;
  idempotencyKey: string | null;
  target: string;
  cwd: string;
  cmd: string;
  worktreeRepo: string | null;
  worktreeLane: string | null;
  status: JobStatus;
  pid: number | null;
  exitCode: number | null;
  logPath: string | null;
  exitPath: string | null;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
  error: string | null;
}

export interface JobSnapshot extends JobRecord {
  reachability: "ok" | "unreachable";
  elapsedMs: number;
  logTail?: string;
  logBytes?: number;
  deduplicated?: boolean;
}

export interface SpawnJobOptions {
  cwd?: string;
  worktree?: { repo: string; lane: string; baseRef?: string };
  key?: string;
  heavy?: boolean;
}

interface JobRow {
  id: string;
  idempotency_key: string | null;
  target: string;
  cwd: string;
  cmd: string;
  worktree_repo: string | null;
  worktree_lane: string | null;
  status: JobStatus;
  pid: number | null;
  exit_code: number | null;
  log_path: string | null;
  exit_path: string | null;
  created_at: number;
  updated_at: number;
  finished_at: number | null;
  error: string | null;
}

const TERMINAL_STATES = new Set<JobStatus>(["succeeded", "failed", "cancelled"]);
const MAX_WAIT_SEC = 20;

function rowToRecord(r: JobRow): JobRecord {
  return {
    id: r.id,
    idempotencyKey: r.idempotency_key,
    target: r.target,
    cwd: r.cwd,
    cmd: r.cmd,
    worktreeRepo: r.worktree_repo,
    worktreeLane: r.worktree_lane,
    status: r.status,
    pid: r.pid,
    exitCode: r.exit_code,
    logPath: r.log_path,
    exitPath: r.exit_path,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    finishedAt: r.finished_at,
    error: r.error,
  };
}

export class JobSupervisor {
  private readonly db: Database;
  private readonly transports: TransportRegistry;
  private readonly admissionLocks = new Map<string, Promise<unknown>>();

  constructor(appConfig: AppConfig, transports: TransportRegistry) {
    this.transports = transports;
    this.db = new Database(join(appConfig.dataDir, "jobs.sqlite"));
    this.db.run("PRAGMA journal_mode = WAL");
    this.db.run("PRAGMA busy_timeout = 5000");
    this.db.run(`
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        idempotency_key TEXT UNIQUE,
        target TEXT NOT NULL,
        cwd TEXT NOT NULL,
        cmd TEXT NOT NULL,
        worktree_repo TEXT,
        worktree_lane TEXT,
        status TEXT NOT NULL,
        pid INTEGER,
        exit_code INTEGER,
        log_path TEXT,
        exit_path TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        finished_at INTEGER,
        error TEXT
      )
    `);
    this.db.run("CREATE INDEX IF NOT EXISTS idx_jobs_target_status ON jobs(target, status)");
  }

  close(): void {
    this.db.close();
  }

  private withTargetLock<T>(targetName: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.admissionLocks.get(targetName) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const cleanup = next
      .then(
        () => {},
        () => {},
      )
      .finally(() => {
        if (this.admissionLocks.get(targetName) === cleanup) {
          this.admissionLocks.delete(targetName);
        }
      });
    this.admissionLocks.set(targetName, cleanup);
    return next;
  }

  private getRow(id: string): JobRow | null {
    return this.db.query<JobRow, [string]>("SELECT * FROM jobs WHERE id = ?").get(id) ?? null;
  }

  private getByKey(key: string): JobRow | null {
    return (
      this.db.query<JobRow, [string]>("SELECT * FROM jobs WHERE idempotency_key = ?").get(key) ??
      null
    );
  }

  activeCount(target?: string): number {
    if (target) {
      const row = this.db
        .query<{ c: number }, [string]>(
          "SELECT COUNT(*) as c FROM jobs WHERE target = ? AND status IN ('accepted','running')",
        )
        .get(target);
      return row?.c ?? 0;
    }
    const row = this.db
      .query<{ c: number }, []>(
        "SELECT COUNT(*) as c FROM jobs WHERE status IN ('accepted','running')",
      )
      .get();
    return row?.c ?? 0;
  }

  async spawn(targetName: string, cmd: string, opts?: SpawnJobOptions): Promise<JobSnapshot> {
    if (!cmd || !cmd.trim()) {
      throw new Error("spawn requires a non-empty cmd string");
    }
    const transport = this.transports.get(targetName);

    // Serialize admission per target so concurrent Promise.all spawns cannot bypass maxJobs or collide on a worktree lane.
    const admitted = await this.withTargetLock(targetName, async (): Promise<
      | { deduplicated: true; id: string }
      | { deduplicated: false; id: string; initialCwd: string; wtRepo: string | null; wtLane: string | null }
    > => {
      if (opts?.key) {
        const existing = this.getByKey(opts.key);
        if (existing) return { deduplicated: true, id: existing.id };
      }

      // Reconcile running jobs so finished ones immediately free slots.
      const activeRows = this.db
        .query<{ id: string }, [string]>(
          "SELECT id FROM jobs WHERE target = ? AND status = 'running'",
        )
        .all(targetName);
      await Promise.all(activeRows.map((r) => this.reconcile(r.id, 10).catch(() => null)));

      const initialCwd = resolveTargetPath(transport.config, opts?.cwd ?? transport.config.defaultCwd);
      const wtRepo = opts?.worktree ? resolveTargetPath(transport.config, opts.worktree.repo) : null;
      const wtLane = opts?.worktree?.lane ?? null;
      const id = `job_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
      const now = Date.now();

      const admitTx = this.db.transaction(() => {
        if (opts?.key) {
          const raced = this.getByKey(opts.key);
          if (raced) return { deduplicated: true as const, id: raced.id };
        }
        const active = this.activeCount(targetName);
        if (active >= transport.config.maxJobs) {
          throw new Error(
            `Target "${targetName}" concurrency limit reached (${active}/${transport.config.maxJobs} active jobs). Wait for or cancel existing jobs first.`,
          );
        }
        if (wtRepo && wtLane) {
          const laneConflict = this.db
            .query<{ id: string }, [string, string, string]>(
              "SELECT id FROM jobs WHERE target = ? AND worktree_repo = ? AND worktree_lane = ? AND status IN ('accepted','running') LIMIT 1",
            )
            .get(targetName, wtRepo, wtLane);
          if (laneConflict) {
            throw new Error(
              `Worktree lane "${wtLane}" on "${wtRepo}" is already in use by active job ${laneConflict.id}`,
            );
          }
        }
        this.db
          .query(
            `INSERT INTO jobs (id, idempotency_key, target, cwd, cmd, worktree_repo, worktree_lane, status, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'accepted', ?, ?)`,
          )
          .run(id, opts?.key ?? null, targetName, initialCwd, cmd, wtRepo, wtLane, now, now);
        return { deduplicated: false as const, id, initialCwd, wtRepo, wtLane };
      });

      return admitTx.immediate();
    });

    if (admitted.deduplicated) {
      const snap = await this.reconcile(admitted.id);
      return { ...snap, deduplicated: true };
    }

    let cwd = admitted.initialCwd;
    let createdWorktree = false;
    try {
      if (opts?.worktree) {
        const wt = await transport.ensureWorktree(
          opts.worktree.repo,
          opts.worktree.lane,
          opts.worktree.baseRef,
        );
        cwd = wt.path;
        createdWorktree = wt.created;
        this.db.query("UPDATE jobs SET cwd = ?, updated_at = ? WHERE id = ?").run(cwd, Date.now(), admitted.id);
      }

      const handle = await transport.spawnDetached(admitted.id, cmd, { cwd, heavy: opts?.heavy });
      const ts = Date.now();
      const upd = this.db
        .query(
          `UPDATE jobs SET status = 'running', pid = ?, log_path = ?, exit_path = ?, updated_at = ?
           WHERE id = ? AND status = 'accepted'`,
        )
        .run(handle.pid, handle.logPath, handle.exitPath, ts, admitted.id);

      // If cancel() transitioned the job while spawnDetached was in flight, kill the orphan immediately.
      if (upd.changes === 0) {
        await transport.killDetached(handle.pid).catch(() => {});
        return this.reconcile(admitted.id, 10);
      }

      const rec = rowToRecord(this.getRow(admitted.id)!);
      return { ...rec, reachability: "ok", elapsedMs: ts - rec.createdAt };
    } catch (err) {
      if (createdWorktree && opts?.worktree) {
        await transport.removeWorktree(opts.worktree.repo, opts.worktree.lane).catch(() => {});
      }
      const msg = err instanceof Error ? err.message : String(err);
      const ts = Date.now();
      this.db
        .query(
          `UPDATE jobs SET status = 'failed', exit_code = -1, error = ?, updated_at = ?, finished_at = ?
           WHERE id = ? AND status = 'accepted'`,
        )
        .run(msg, ts, ts, admitted.id);
      throw err;
    }
  }

  async reconcile(id: string, tailLines = 20): Promise<JobSnapshot> {
    const row = this.getRow(id);
    if (!row) {
      throw new Error(`Unknown job id "${id}"`);
    }
    const rec = rowToRecord(row);
    const now = Date.now();
    const elapsedMs = (rec.finishedAt ?? now) - rec.createdAt;

    if (!rec.pid || !rec.logPath || !rec.exitPath) {
      return { ...rec, reachability: "ok", elapsedMs };
    }

    const transport = this.transports.get(rec.target);
    if (TERMINAL_STATES.has(rec.status)) {
      const status = await transport
        .inspectDetached({ pid: rec.pid, logPath: rec.logPath, exitPath: rec.exitPath }, { tailLines })
        .catch(() => null);
      return {
        ...rec,
        reachability: status?.reachability ?? "unreachable",
        elapsedMs,
        logTail: status?.logTail,
        logBytes: status?.logBytes,
      };
    }

    let status = await transport.inspectDetached(
      { pid: rec.pid, logPath: rec.logPath, exitPath: rec.exitPath },
      { tailLines },
    );

    if (status.reachability === "unreachable") {
      return {
        ...rec,
        reachability: "unreachable",
        elapsedMs,
        error: status.error ?? rec.error,
      };
    }

    // Handle narrow race where the process exits moments before the exit file rename lands.
    if (status.exitCode === null && !status.alive) {
      await Bun.sleep(120);
      status = await transport.inspectDetached(
        { pid: rec.pid, logPath: rec.logPath, exitPath: rec.exitPath },
        { tailLines },
      );
    }

    if (status.exitCode !== null) {
      const nextStatus: JobStatus = status.exitCode === 0 ? "succeeded" : "failed";
      const ts = Date.now();
      this.db
        .query(
          `UPDATE jobs SET status = ?, exit_code = ?, updated_at = ?, finished_at = ?
           WHERE id = ? AND status IN ('accepted','running')`,
        )
        .run(nextStatus, status.exitCode, ts, ts, id);
    } else if (!status.alive) {
      const ts = Date.now();
      this.db
        .query(
          `UPDATE jobs SET status = 'failed', exit_code = -1, error = ?, updated_at = ?, finished_at = ?
           WHERE id = ? AND status IN ('accepted','running')`,
        )
        .run("Process exited without writing exit code (possibly OOM-killed or externally terminated)", ts, ts, id);
    }

    const updated = rowToRecord(this.getRow(id)!);
    return {
      ...updated,
      reachability: "ok",
      elapsedMs: (updated.finishedAt ?? Date.now()) - updated.createdAt,
      logTail: status.logTail,
      logBytes: status.logBytes,
    };
  }

  async wait(
    ids: string[],
    opts?: { mode?: "any" | "all"; timeoutSec?: number; tailLines?: number },
  ): Promise<{ done: boolean; waitExpired: boolean; elapsedMs: number; jobs: JobSnapshot[] }> {
    if (!Array.isArray(ids) || ids.length === 0) {
      throw new Error("jobs.wait requires a non-empty array of job IDs");
    }
    const mode = opts?.mode === "all" ? "all" : "any";
    const timeoutSec = Math.max(0, Math.min(MAX_WAIT_SEC, opts?.timeoutSec ?? 18));
    const tailLines = Math.max(1, Math.min(100, Math.floor(opts?.tailLines ?? 20)));
    const start = Date.now();
    const deadline = start + timeoutSec * 1000;

    let delayMs = 150;
    while (true) {
      const snaps = await Promise.all(ids.map((id) => this.reconcile(id, tailLines)));
      const done =
        mode === "all"
          ? snaps.every((s) => TERMINAL_STATES.has(s.status))
          : snaps.some((s) => TERMINAL_STATES.has(s.status));
      if (done) {
        return { done: true, waitExpired: false, elapsedMs: Date.now() - start, jobs: snaps };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return { done: false, waitExpired: true, elapsedMs: Date.now() - start, jobs: snaps };
      }
      await Bun.sleep(Math.min(delayMs, remaining));
      delayMs = Math.min(800, Math.round(delayMs * 1.6));
    }
  }

  async list(opts?: { target?: string; status?: JobStatus; limit?: number }): Promise<JobSnapshot[]> {
    const limit = Math.max(1, Math.min(100, Math.floor(opts?.limit ?? 30)));
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (opts?.target) {
      clauses.push("target = ?");
      params.push(opts.target);
    }
    if (opts?.status) {
      clauses.push("status = ?");
      params.push(opts.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .query<JobRow, (string | number)[]>(
        `SELECT * FROM jobs ${where} ORDER BY created_at DESC LIMIT ?`,
      )
      .all(...params, limit);

    return Promise.all(
      rows.map(async (r) => {
        if (!TERMINAL_STATES.has(r.status)) {
          return this.reconcile(r.id, 10);
        }
        const rec = rowToRecord(r);
        return {
          ...rec,
          reachability: "ok" as const,
          elapsedMs: (rec.finishedAt ?? Date.now()) - rec.createdAt,
        };
      }),
    );
  }

  async logs(
    id: string,
    opts?: { offset?: number; limit?: number },
  ): Promise<{ id: string; text: string; totalBytes: number; nextOffset: number }> {
    const row = this.getRow(id);
    if (!row) throw new Error(`Unknown job id "${id}"`);
    if (!row.log_path) return { id, text: "", totalBytes: 0, nextOffset: 0 };
    const transport = this.transports.get(row.target);
    const slice = await transport.readLogSlice(row.log_path, opts);
    return { id, ...slice };
  }

  async cancel(id: string, opts?: { removeWorktree?: boolean }): Promise<JobSnapshot> {
    const row = this.getRow(id);
    if (!row) throw new Error(`Unknown job id "${id}"`);
    const rec = rowToRecord(row);
    const transport = this.transports.get(rec.target);

    if (!TERMINAL_STATES.has(rec.status)) {
      // Check exitPath first so we never signal a PID that already exited and could be reused.
      if (rec.pid && rec.logPath && rec.exitPath) {
        const pre = await transport
          .inspectDetached({ pid: rec.pid, logPath: rec.logPath, exitPath: rec.exitPath }, { tailLines: 10 })
          .catch(() => null);
        if (pre && pre.reachability === "ok" && pre.exitCode !== null) {
          return this.reconcile(id, 10);
        }
      }

      // Mark cancelled in SQLite BEFORE signalling so concurrent reconcile() cannot race to 'failed'.
      const ts = Date.now();
      const upd = this.db
        .query(
          `UPDATE jobs SET status = 'cancelled', updated_at = ?, finished_at = ?
           WHERE id = ? AND status IN ('accepted','running')`,
        )
        .run(ts, ts, id);

      if (upd.changes > 0 && rec.pid) {
        await transport.killDetached(rec.pid).catch(() => {});
      }
    }

    if (opts?.removeWorktree && rec.worktreeRepo && rec.worktreeLane) {
      const otherActive = this.db
        .query<{ c: number }, [string, string, string, string]>(
          "SELECT COUNT(*) as c FROM jobs WHERE target = ? AND worktree_repo = ? AND worktree_lane = ? AND id != ? AND status IN ('accepted','running')",
        )
        .get(rec.target, rec.worktreeRepo, rec.worktreeLane, id);
      if ((otherActive?.c ?? 0) === 0) {
        await transport.removeWorktree(rec.worktreeRepo, rec.worktreeLane);
      }
    }

    return this.reconcile(id, 10);
  }
}
