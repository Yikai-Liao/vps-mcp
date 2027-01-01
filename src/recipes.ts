import { linkSync, readFileSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { sha256Hex, writeAtomicFile, type AppConfig } from "./config.ts";
import type { RpcHub } from "./rpc-hub.ts";
import { prepareWorkspace } from "./workspace-hub.ts";

export const target = z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/);
export const nodes = z.array(target).min(1).max(24);
export const key = z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/);
export const argv = z.array(z.string().max(65536)).min(1).max(256);
export const path = z.string().min(1).max(4096);
const repo = path.refine(isAbsolute, "absolute repo path required");
const suiteSchema = z.strictObject({
  repo, destRepo: repo.optional(), source: target.default("local"), targets: nodes, argv,
  include: z.array(path).max(256).optional(), heavy: z.boolean().default(true),
  description: z.string().max(240),
});
const manifest = z.strictObject({
  gpuTargets: nodes.optional(),
  suites: z.record(key, suiteSchema).default({}),
  scripts: z.record(key, z.strictObject({
    file: repo, description: z.string().max(240),
  })).default({}),
});
export const checkSchema = z.strictObject({
  suite: key, targets: nodes.optional(), key,
  repo: repo.optional().describe("Optional guard: must match the configured source repo"),
});

/** Bounded, ordered fanout. A failed peer never hides another peer's receipt. */
export async function fanout<T, R>(values: T[], task: (v: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(values.length, 6) }, async () => {
    while (next < values.length) {
      const i = next++;
      out[i] = await task(values[i]!);
    }
  }));
  return out;
}

type Row = {
  target: string; cwd?: string; requestId?: string; id?: string; error?: string;
  status?: string; exitCode?: number | null; summary?: unknown;
};
type Receipt = {
  key: string; digest: string; suite: string; repo: string; snapshot?: string; base?: string;
  items: Row[]; error?: string;
};

/** One durable launch per key. Reads reconcile the original node receipts, never relaunch. */
export class Recipes {
  readonly settings: z.infer<typeof manifest>;
  readonly scripts = new Map<string, string>();
  private readonly dir: string;
  constructor(config: AppConfig, private hub: RpcHub) {
    this.dir = join(config.dataDir, "checks");
    this.settings = manifest.parse(config.recipesFile
      ? JSON.parse(readFileSync(config.recipesFile, "utf8")) : {});
    // Never auto-discover or hot-load executable code from a checked-out project.
    for (const [name, { file }] of Object.entries(this.settings.scripts)) {
      const source = readFileSync(file, "utf8");
      if (Buffer.byteLength(source) > 65536) throw new Error("Recipe too large: " + name);
      this.scripts.set(name, source);
    }
  }

  list() {
    return {
      suites: Object.entries(this.settings.suites).map(([suite, s]) => ({
        suite, description: s.description, targets: s.targets, repo: s.repo, source: s.source,
      })),
      scripts: Object.entries(this.settings.scripts).map(([name, { description }]) =>
        ({ name, description })),
    };
  }

  private file(id: string) { return join(this.dir, sha256Hex(id) + ".json"); }

  async check(input: z.infer<typeof checkSchema>) {
    const suite = this.settings.suites[input.suite];
    if (!Object.hasOwn(this.settings.suites, input.suite) || !suite) {
      throw new Error("Unknown suite; call tools.ops.recipes({})");
    }
    const targets = input.targets ?? suite.targets;
    if (new Set(targets).size !== targets.length ||
      targets.some(t => !suite.targets.includes(t))) throw new Error("Invalid suite targets");
    if (input.repo && input.repo !== suite.repo) throw new Error("Source repo mismatch");
    const id = input.key;
    const digest = sha256Hex(JSON.stringify([input.suite, suite, targets]));
    const receipt: Receipt = {
      key: id, suite: input.suite, repo: suite.destRepo ?? suite.repo, digest,
      items: targets.map(target => ({ target, status: "preparing" })),
    };
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = this.file(id);
    const tmp = `${file}.${crypto.randomUUID()}`;
    writeFileSync(tmp, JSON.stringify(receipt), { flag: "wx", mode: 0o600 });
    try {
      linkSync(tmp, file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const prior = this.load(id);
      if (prior.digest !== digest) throw new Error("Key belongs to another check");
      return this.view(prior);
    } finally { unlinkSync(tmp); }
    const save = () => writeAtomicFile(file, JSON.stringify(receipt));
    try {
      const prepared = await prepareWorkspace(this.hub, { ...suite, targets });
      receipt.snapshot = prepared.snapshot;
      receipt.base = prepared.base;
      receipt.items = prepared.items.map(({ target, cwd, error }) => ({
        target, cwd, error, status: error || !cwd ? "rejected" : "submitting",
        requestId: sha256Hex(JSON.stringify(["check", id, digest, target, prepared.snapshot])),
      }));
      save();
    } catch (e) {
      receipt.error = String(e);
      for (const row of receipt.items) row.status = "rejected";
      save();
      return this.view(receipt);
    }
    await fanout(receipt.items, async row => {
      if (!row.cwd || row.error) return;
      try {
        const job = await this.hub.call<Row>(row.target, "job.submit", {
          cwd: row.cwd, requestId: row.requestId, argv: suite.argv, strictHeavy: suite.heavy,
        });
        row.id = job.id;
        row.status = job.status;
        row.exitCode = job.exitCode;
      } catch (e) {
        row.status = "unknown";
        row.error = String(e);
      }
      save();
    });
    return this.view(receipt);
  }

  private load(id: string): Receipt {
    try { return JSON.parse(readFileSync(this.file(id), "utf8")); }
    catch { throw new Error(`Check ${id} missing or unreadable; do not resubmit blindly`); }
  }

  private view({ digest: _, ...receipt }: Receipt) {
    const done = receipt.items.every(r =>
      ["succeeded", "failed", "cancelled", "rejected"].includes(r.status ?? ""));
    const ok = done && receipt.items.every(r => r.status === "succeeded" && r.exitCode === 0);
    const items = receipt.items.map(({ requestId: _, ...row }) => row);
    return { ...receipt, items, done, ok };
  }

  async collect(id: string, waitSec: number) {
    const receipt = this.load(id);
    const until = Date.now() + 1000 * waitSec;
    await fanout(receipt.items, async row => {
      if (!row.requestId || row.status === "rejected") return;
      const call = <T>(method: string, args: object) => this.hub.call<T>(row.target, method, args);
      try {
        if (!row.id) {
          const lookup = await call<Row>("job.lookup", { requestId: row.requestId });
          if (!lookup?.id) throw new Error("No receipt; verify original request before retry");
          row.id = lookup.id;
        }
        const timeoutSec = Math.max(0, (until - Date.now()) / 1000);
        const job = timeoutSec > 0
          ? (await call<{ jobs: Row[] }>("job.wait", { id: row.id, timeoutSec })).jobs[0]!
          : await call<Row>("job.status", { id: row.id });
        if (job.error || job.id !== row.id) throw new Error(job.error ?? "Receipt mismatch");
        delete row.error;
        row.status = job.status;
        row.exitCode = job.exitCode;
        if (job.status === "failed") {
          row.summary = await call("job.summary", { id: row.id, limit: 4096 })
            .catch(error => ({ error: String(error) }));
        }
      } catch (error) {
        row.status = "unknown";
        row.error = String(error);
      }
    });
    return this.view(receipt);
  }
}
