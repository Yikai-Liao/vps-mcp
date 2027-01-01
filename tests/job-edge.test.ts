import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, open, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { getJobsDir, handleJobs, jobDir, setJobsDir } from "../src/agent-jobs.ts";

let root: string;
let previous: string;
const saved = { PATH: process.env.PATH, VPS_HEAVY_BUILD_CMD: process.env.VPS_HEAVY_BUILD_CMD };
beforeEach(async () => {
  const base = process.env.TMPDIR || resolve("tmp");
  await mkdir(base, { recursive: true });
  root = await mkdtemp(join(base, "job-edge-"));
  previous = getJobsDir();
  setJobsDir(join(root, "jobs"));
});
afterEach(async () => {
  setJobsDir(previous);
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(root, { recursive: true, force: true });
});

test("submit requires an id, persists concurrent and terminal receipts, fails closed", async () => {
  const requestId = "retry/without/response";
  const args = { requestId, env: { A: "a", B: "b" }, cwd: root,
    argv: ["sh", "-c", "printf x >> runs; exit 7"] };
  await expect(handleJobs("job.submit", {})).rejects.toThrow("requestId");
  expect(await handleJobs("job.lookup", { requestId })).toBeNull();
  const [first, second] = await Promise.all([
    handleJobs("job.submit", args), handleJobs("job.spawn", args),
  ]);
  const { id } = first as { id: string };
  expect(second).toMatchObject({ id, deduplicated: true });
  await handleJobs("job.wait", { id, timeoutSec: 2 });
  const done = { id, exitCode: 7, deduplicated: true };
  expect(await handleJobs("job.lookup", { requestId })).toMatchObject(done);
  expect(await handleJobs("job.submit", { ...args, env: { B: "b", A: "a" } })).toMatchObject(done);
  await expect(handleJobs("job.spawn", { ...args, stdin: "other" })).rejects.toThrow("conflict");
  await rm(join(jobDir(id), "meta.json"));
  await expect(handleJobs("job.submit", args)).rejects.toThrow("unknown");
  expect(await Bun.file(join(root, "runs")).text()).toBe("x");
});

test("key aliases only live jobs; requestId still resolves after cancellation", async () => {
  const args = { key: "same", cwd: root, argv: ["sleep", "5"] };
  const { id } = await handleJobs("job.spawn", args) as { id: string };
  const alias = { ...args, requestId: "alias" };
  try {
    expect(await handleJobs("job.submit", alias)).toMatchObject({ id, deduplicated: true });
  } finally { await handleJobs("job.cancel", { id }); }
  expect(await handleJobs("job.submit", alias)).toMatchObject({ id, status: "cancelled" });
  const next = await handleJobs("job.spawn", { ...args, argv: ["true"] }) as { id: string };
  expect(next.id).not.toBe(id);
  await handleJobs("job.wait", { id: next.id, timeoutSec: 2 });
});

test("strictHeavy requires executable and private disk TMPDIR; guards env", async () => {
  const wrapper = join(root, "heavy-build");
  process.env.VPS_HEAVY_BUILD_CMD = wrapper;
  const args = { cwd: root, strictHeavy: true, argv: ["sh", "-c", 'printf %s "$TMPDIR"'] };
  await expect(handleJobs("job.spawn", args)).rejects.toThrow("heavy-build");
  await Bun.write(wrapper, '#!/bin/sh\n[ "$1" = -- ] || exit 2\nshift\nexec "$@"\n');
  await expect(handleJobs("job.spawn", args)).rejects.toThrow("heavy-build");
  await chmod(wrapper, 0o700);
  for (const env of [{ TMPDIR: root }, { LD_PRELOAD: "bad" }]) {
    await expect(handleJobs("job.spawn", { ...args, env })).rejects.toThrow("unsafe");
  }
  const { id } = await handleJobs("job.spawn", args) as { id: string };
  await handleJobs("job.wait", { id, timeoutSec: 2 });
  expect(await handleJobs("job.logs", { id })).toMatchObject({ text: join(jobDir(id), "tmp") });
  setJobsDir("/tmp");
  await expect(handleJobs("job.spawn", args)).rejects.toThrow("disk-backed");
});

test("summary keeps failure context, head and tail; logs page sparse files", async () => {
  const id = "big";
  const path = join(jobDir(id), "output.log");
  await mkdir(jobDir(id), { recursive: true });
  await Bun.write(path, `head${"a".repeat(400)} FAILED detail ${"b".repeat(500)}tail`);
  const result = await handleJobs("job.summary", { id, limit: 256 }) as { text: string };
  expect(result.text).toMatch(/^head.*job.logs.*FAILED detail.*job.logs.*tail$/s);
  expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(256);
  const offset = 2 ** 32 + 50;
  const file = await open(path, "r+");
  try { await file.write("END!", offset); }
  finally { await file.close(); }
  expect(await handleJobs("job.logs", { id, offset, limit: 3 })).toEqual({
    id, text: "END", nextOffset: offset + 3, totalBytes: offset + 4,
  });
  expect(await handleJobs("job.summary", { id, filter: "tail", limit: 4 })).toMatchObject({
    id, text: "END!", truncated: true, totalBytes: offset + 4,
  });
});

test("one-byte log pages do not split Chinese or supplementary characters", async () => {
  const id = "chars", sample = "A完成🌐Z";
  await mkdir(jobDir(id), { recursive: true });
  await Bun.write(join(jobDir(id), "output.log"), sample);
  let offset = 0, result = "";
  for (let i = 0; offset >= 0 && i < 12; i++) {
    const page = await handleJobs("job.logs", { id, offset, limit: 1 }) as any;
    result += page.text;
    offset = page.nextOffset;
  }
  expect(offset).toBe(-1);
  expect(result).toBe(sample);
});

test("RTK is explicit, isolated, lossy, and optional; never changes job exit", async () => {
  const argv = ["sh", "-c", "printf raw; exit 7"];
  const { id } = await handleJobs("job.spawn", { cwd: root, argv }) as { id: string };
  await handleJobs("job.wait", { id, timeoutSec: 2 });
  process.env.PATH = root;
  const args = { id, filter: "pytest" };
  expect(await handleJobs("job.summary", args)).toMatchObject({
    text: "raw", appliedFilter: "tail", fallback: "rtk unavailable",
  });
  const bin = join(root, "rtk");
  await Bun.write(bin, '#!/bin/sh\nprintf "%s" "$*:$PWD:$HOME:$RTK_TELEMETRY_DISABLED"');
  await chmod(bin, 0o700);
  expect(await handleJobs("job.summary", { id })).toMatchObject({ text: "raw", lossy: false });
  expect(await handleJobs("job.summary", args)).toMatchObject({
    text: "pipe -f pytest:/:/dev/null:1", appliedFilter: "pytest", lossy: true,
  });
  await expect(handleJobs("job.summary", { id, filter: "plugin" })).rejects.toThrow("filter");
  expect(await handleJobs("job.status", { id })).toMatchObject({ exitCode: 7 });
});
