import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, readdirSync, readlinkSync, statSync, type BigIntStats } from "node:fs";
import {
  lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rmdir, unlink, writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { deflateRawSync, inflateRawSync } from "node:zlib";

type Params = Record<string, unknown>;
type Change = [path: string, mode: number, content: string];
export type Packet = { base: string; snapshot: string; delta: string };
const MAX_DELTA = 120 * 1024; // ASCII, including base64 overhead; leave room for RPC envelope.
const MAX_JSON = 1024 * 1024;
const MAX_FILES = 20000;
const MAX_CHANGES = 512;
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const sha256 = (data: string) => createHash("sha256").update(data).digest("hex");
const run = promisify(execFile);

function check(ok: unknown, issue: string): asserts ok {
  if (!ok) throw new Error(`workspace: ${issue}`);
}
function absent(error: unknown) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  return undefined;
}
async function git(cwd: string, ...args: string[]) {
  // Never inherit GIT_DIR, GIT_INDEX_FILE, alternate work trees, or replacement refs.
  const { HOME, PATH, TMPDIR } = process.env;
  const env = {
    HOME, PATH, TMPDIR, GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: args[0] === "status" ? "1" : "0",
    // Do not run global smudge/clean filters or template programs in new checkouts.
    ...(args[0] === "check-ignore" ? {} : {
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    }),
  };
  const flags = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];
  try {
    const { stdout } = await run("git", [...flags, ...args], {
      cwd, env, encoding: "utf8", timeout: 20000, maxBuffer: 8 << 20,
    });
    check(!stdout.includes("\ufffd"), "non UTF-8 Git path");
    return stdout.replace(/\n$/, "");
  } catch (e) {
    if (args[0] === "check-ignore" && (e as { code?: number }).code === 1) return "";
    throw new Error(`workspace: git ${args[0]} failed`);
  }
}
async function repository(raw: unknown, source = false) {
  check(process.platform === "linux" && await realpath("/proc/self/fd") ===
    `/proc/${process.pid}/fd`, "Linux procfs required");
  check(typeof raw === "string" && isAbsolute(raw) && !/[\x00-\x1f]/.test(raw) &&
    raw.length <= 4096 && Buffer.from(raw).toString() === raw,
    "absolute repo required");
  const repo = resolve(raw);
  check(repo === raw && repo !== "/" && await realpath(repo) === repo, "unsafe repository");
  const dot = join(repo, ".git");
  const info = await lstat(dot);
  if (source && info.isFile() && info.nlink === 1) {
    const admin = await git(repo, "rev-parse", "--absolute-git-dir");
    const common = await git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir");
    check(dirname(admin) === join(common, "worktrees") && await realpath(admin) === admin &&
      await git(repo, "rev-parse", "--show-toplevel") === repo, "not a linked worktree");
    const back = await regular(admin, "gitdir", { bytes: 0 });
    check(back.data.toString().replace(/\n$/, "") === dot, "foreign worktree metadata");
    return repo;
  }
  check(info.isDirectory() && (await lstat(join(dot, "objects"))).isDirectory(),
    "ordinary Git repository required");
  check(await git(repo, "rev-parse", "--show-toplevel") === repo &&
    await git(repo, "rev-parse", "--absolute-git-dir") === dot, "not a repository root");
  return repo;
}
async function commit(repo: string, ref: string) {
  const base = await git(repo, "rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`);
  check(oid.test(base), "invalid commit");
  return base;
}
function safePath(path: unknown): asserts path is string {
  check(typeof path === "string" && path.length <= 1024 && !/[\\:\x00-\x1f\x7f]/.test(path) &&
    Buffer.from(path).toString() === path && path.split("/").every(part =>
      part && part !== "." && part !== ".." && !/^\.git$/i.test(part)), "unsafe path");
}

// Defense in depth, not a general secret classifier. Use only with reviewed source trees.
const sensitive = new RegExp([
  "(?:^|[./_-])(?:env(?:rc)?|ssh|gnupg|aws|npmrc|netrc|pypirc|docker|kube|auth|credentials?|",
  "vault|gcloud|gitconfig|cookies?|cert|crt|der|p8|keystore|",
  "secrets?|passwords?|tokens?|id_rsa|id_ed25519|id_ecdsa|id_dsa|pem|p12|pfx|key|jks)",
  "(?:$|[./_-])",
].join(""), "i");
const secrets = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY|\b(?:AKIA|ASIA)[A-Z0-9]{16}/i,
  /\bgh[porsu]_\w{12,}|\bgithub_pat_[\w-]+|\bsk-[\w-]{16,}|\bxox[baprs]-[\w-]+/i,
  /\bbearer\s+[\w+./=-]{8,}|:\/\/[^\s:/]+:[^\s/]+@/i,
  /(?:password|passwd|token|secret|api[_-]?key|private[_-]?key)["']?\s*[:=]\s*["'][^"'\n]+["']/i,
  /(?:password|passwd|token|secret|api[_-]?key|private[_-]?key)\s*[:=]\s*[\w+./=-]{6,}\s*$/im,
  /^[ \t]*(?:export\s+)?[\w.-]*(?:password|token|secret|api[_-]?key)\s*=\s*\S/im,
];
function safeChange([path, mode, text]: Change) {
  safePath(path);
  check([0, 0o644, 0o755].includes(mode) && typeof text === "string" &&
    (mode || !text) && !text.includes("\0") && Buffer.from(text).toString() === text,
    "unsupported change");
  check(!sensitive.test(path) && !secrets.some(pattern => pattern.test(text)),
    "possible secret refused");
}
async function tree(repo: string, base: string) {
  const files = new Map<string, string>();
  let total = 0;
  const rows = await git(repo, "ls-tree", "-rlz", base);
  for (const row of rows.split("\0").slice(0, -1)) {
    const [info, path] = row.split("\t");
    safePath(path);
    const match = /^(100(?:644|755) blob [a-f0-9]+) +(\d+)$/.exec(info);
    check(match && row === `${info}\t${path}` && !files.has(path),
      "symlinks, submodules or invalid Git paths unsupported");
    const bytes = Number(match[2]);
    total += bytes;
    check(bytes <= 32 << 20 && total <= 256 << 20, "tree too large");
    files.set(path, match[1]);
    check(files.size <= MAX_FILES, "too many files");
  }
  return files;
}
function blob(base: string, data: Buffer, mode: number) {
  const hash = createHash(base.length === 40 ? "sha1" : "sha256");
  const id = hash.update(`blob ${data.length}\0`).update(data).digest("hex");
  return `100${mode.toString(8)} blob ${id}`;
}
// Resolve each component under a pinned directory. Never dereference an intermediate link.
async function regular(root: string, path: string, budget: { bytes: number }) {
  let file = await open(root, constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const parts = path.split("/");
    for (let i = 0; i < parts.length; i++) {
      const directory = i + 1 < parts.length ? constants.O_DIRECTORY : 0;
      const next = await open(`/proc/self/fd/${file.fd}/${parts[i]}`,
        constants.O_NOFOLLOW | constants.O_NONBLOCK | directory);
      await file.close();
      file = next;
    }
    const info = await file.stat();
    check(info.isFile() && info.nlink === 1, "regular non-linked file required");
    budget.bytes += info.size;
    check(info.size <= 32 << 20 && budget.bytes <= 256 << 20, "tree too large");
    const data = Buffer.alloc(info.size + 1);
    const { bytesRead } = await file.read(data, 0, data.length, 0);
    check(bytesRead === info.size, "file changed while reading");
    return { data: data.subarray(0, bytesRead), mode: info.mode };
  } finally {
    await file.close();
  }
}
async function capture(repo: string, include: unknown): Promise<Packet> {
  check(Array.isArray(include) && include.length <= MAX_CHANGES, "invalid include");
  for (const path of include) safePath(path);
  const base = await commit(repo, "HEAD");
  const files = await tree(repo, base);
  const extras = new Set<string>(include);
  check(extras.size === include.length && include.every(path => !files.has(path)),
    "include requires distinct new paths");
  if (include.length) {
    check(!include.some(path => sensitive.test(path)), "possible secret refused");
    check(!await git(repo, "check-ignore", "--no-index", "--", ...include), "ignored file");
  }
  const index = await git(repo, "ls-files", "-tz");
  for (const row of index.split("\0").slice(0, -1)) {
    check(row.startsWith("H "), "sparse or conflicted index");
    check(files.has(row.slice(2)) || extras.has(row.slice(2)), "new staged file needs include");
  }
  const changes: Change[] = [];
  const budget = { bytes: 0 };
  let size = 0;
  for (const path of [...files.keys(), ...extras].sort()) {
    const found = await regular(repo, path, budget).catch(absent);
    let change: Change = [path, 0, ""];
    if (found) {
      const mode = found.mode & 0o100 ? 0o755 : 0o644;
      if (blob(base, found.data, mode) === files.get(path)) continue;
      size += found.data.length;
      check(size <= MAX_JSON, "snapshot too large");
      const text = found.data.toString();
      check(Buffer.from(text).equals(found.data), "binary change unsupported");
      change = [path, mode, text];
    } else check(files.has(path), "missing include");
    safeChange(change);
    changes.push(change);
    check(changes.length <= MAX_CHANGES, "too many changes");
  }
  check(base === await commit(repo, "HEAD"), "HEAD changed");
  const json = JSON.stringify(changes);
  check(Buffer.byteLength(json) <= MAX_JSON, "snapshot too large");
  const delta = deflateRawSync(json).toString("base64");
  check(delta.length <= MAX_DELTA, "snapshot too large");
  return { base, delta, snapshot: sha256(`${base}:${delta}`) };
}

export function unpack({ base, delta, snapshot }: Packet) {
  check(typeof base === "string" && oid.test(base) && typeof delta === "string" &&
    delta.length <= MAX_DELTA && snapshot === sha256(`${base}:${delta}`), "invalid snapshot");
  let changes: Change[];
  try {
    const bytes = Buffer.from(delta, "base64");
    check(bytes.toString("base64") === delta, "invalid base64");
    const raw = inflateRawSync(bytes, { maxOutputLength: MAX_JSON });
    changes = JSON.parse(raw.toString()) as Change[];
  } catch {
    throw new Error("workspace: invalid or oversized delta");
  }
  check(Array.isArray(changes) && changes.length <= MAX_CHANGES, "invalid changes");
  let previous = "";
  for (const change of changes) {
    check(Array.isArray(change) && change.length === 3, "bad change");
    safeChange(change);
    check(change[0] > previous, "unsorted or duplicate path");
    previous = change[0];
  }
  return changes;
}

async function rootFor(repo: string) {
  const root = `${repo}-wt`;
  await mkdir(root, { mode: 0o700 }).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "EEXIST") throw e;
  });
  const info = await lstat(root);
  check(info.isDirectory() && info.uid === process.getuid!() && !(info.mode & 0o022),
    "unsafe worktree parent");
  check(!await lstat(join(root, ".git")).catch(absent), "worktree parent is a repository");
  return root;
}

// Fingerprint the actual tree, not Git status: include empty directories, ignored files,
// index, refs, config, etc. On creation also compare every non-admin file to the manifest.
type RemovalPlan = { full: string; info: BigIntStats }[];
async function fingerprint(cwd: string, opts: {
  admin?: string; expected?: Map<string, string>; base?: string; plan?: RemovalPlan;
} = {}) {
  const { admin, expected, base = "", plan } = opts;
  check(await realpath(cwd) === cwd, "unsafe workspace");
  const digest = createHash("sha256");
  const budget = { bytes: 0 };
  let count = 0;
  async function visit(root: string, path: string, internal: boolean) {
    const full = join(root, path);
    const info = await lstat(full, { bigint: true });
    check(++count <= 3 * MAX_FILES && info.uid === BigInt(process.getuid!()), "unsafe owner");
    // Git may replace an otherwise identical index while refreshing stat data.
    const inode = internal && basename(path) === "index" ? "" : String(info.ino);
    digest.update(JSON.stringify([path, inode, String(info.dev), String(info.mode)]));
    if (info.isDirectory()) {
      for (const name of (await readdir(full)).sort()) {
        check(!name.includes("\ufffd"), "unsupported file name");
        await visit(root, join(path, name), internal || !path && name === ".git");
      }
    } else {
      const { data, mode } = await regular(root, path, budget);
      digest.update(createHash("sha256").update(data).digest());
      if (expected && !internal) {
        const actual = blob(base, data, mode & 0o100 ? 0o755 : 0o644);
        check(expected.get(path) === actual, "checkout differs from snapshot");
        expected.delete(path);
      }
    }
    plan?.push({ full, info });
  }
  await visit(cwd, "", false);
  if (admin) await visit(admin, "", true);
  check(!expected?.size, "incomplete checkout");
  return digest.digest("hex");
}
function marker(repo: string, cwd: string) {
  return `vps-owner-${sha256(JSON.stringify([repo, cwd]))}`;
}
async function record(repo: string, cwd: string, identity: string, fingerprint: string) {
  const path = join(repo, ".git", marker(repo, cwd));
  await writeFile(path, sha256(`${identity}:${fingerprint}`), { flag: "wx", mode: 0o600 });
}
async function owner(repo: string, cwd: string) {
  const { data } = await regular(join(repo, ".git"), marker(repo, cwd), { bytes: 0 });
  return (identity: string, fingerprint: string) => {
    check(data.toString() === sha256(`${identity}:${fingerprint}`), "not owned or changed");
  };
}

async function apply(repo: string, packet: Packet) {
  const changes = unpack(packet);
  const { base, snapshot } = packet;
  check(await commit(repo, base) === base, "missing exact base commit");
  const files = await tree(repo, base);
  const paths = new Set(files.keys());
  for (const [path, mode] of changes) {
    check(mode || files.has(path), "invalid deletion");
    paths.add(path);
  }
  // Even an authenticated peer cannot request file/directory replacements or conflicts.
  for (const path of paths) {
    for (let dir = dirname(path); dir !== "."; dir = dirname(dir)) {
      check(!paths.has(dir), "conflicting file paths");
    }
  }
  const cwd = await mkdtemp(join(await rootFor(repo), "snapshot-"));
  try {
    return await materialize(repo, cwd, base, snapshot, files, changes);
  } catch {
    throw new Error(`workspace: checkout failed; partial workspace preserved at ${cwd}`);
  }
}
async function materialize(
  repo: string, cwd: string, base: string, snapshot: string,
  files: Map<string, string>, changes: Change[],
) {
  // Private Git metadata, detached HEAD, no writable shared refs or configured origin.
  // The destination repository must retain the borrowed objects while this workspace exists.
  const format = base.length === 40 ? "sha1" : "sha256";
  await git(cwd, "init", "-q", "--template=", `--object-format=${format}`);
  await writeFile(join(cwd, ".git/objects/info/alternates"), `${repo}/.git/objects\n`,
    { flag: "wx" });
  await git(cwd, "checkout", "-q", "--detach", base);
  for (const [path, mode, text] of changes) {
    const full = join(cwd, path);
    if (files.delete(path)) {
      check(await realpath(full) === full && (await lstat(full)).isFile(), "unsafe destination");
      await unlink(full);
    }
    if (!mode) continue;
    let parent = cwd;
    for (const part of path.split("/").slice(0, -1)) {
      parent = join(parent, part);
      const entry = await lstat(parent).catch(absent);
      if (!entry) await mkdir(parent);
      else check(entry.isDirectory(), "unsafe destination");
    }
    check(await realpath(dirname(full)) === dirname(full), "unsafe destination");
    await writeFile(full, text, { flag: "wx", mode });
    files.set(path, blob(base, Buffer.from(text), mode));
  }
  check(await commit(cwd, "HEAD") === base, "wrong checkout");
  await git(cwd, "status", "--porcelain");
  await record(repo, cwd, snapshot, await fingerprint(cwd, { expected: files, base }));
  return { cwd, base, snapshot };
}

// Linux: check recorded jobs plus visible cwd, executable and open files. Callers must
// quiesce other writers: procfs cannot see remote clients or inaccessible processes.
async function idle(cwd: string, admin = "") {
  const { listJobs } = await import("./agent-jobs.ts");
  const checkPath = (path: string) => {
    for (const root of [cwd, admin]) {
      if (root) check(path !== root && !path.startsWith(root + "/"), "workspace active");
    }
  };
  const jobs = await listJobs({ status: "running", limit: Number.MAX_SAFE_INTEGER });
  for (const job of jobs as Params[]) {
    if (typeof job.cwd === "string") checkPath(resolve(job.cwd));
  }
  function visible<T>(fn: () => T) {
    try { return fn(); }
    catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "";
      if (!["EACCES", "ENOENT", "ESRCH", "EPERM"].includes(code)) throw e;
    }
  }
  for (const pid of readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    const proc = `/proc/${pid}`;
    const uid = process.getuid!();
    if (uid && visible(() => statSync(proc).uid) !== uid) continue;
    const fds = visible(() => readdirSync(`${proc}/fd`)) ?? [];
    for (const link of ["cwd", "exe", ...fds.map(n => `fd/${n}`)]) {
      const path = visible(() => readlinkSync(`${proc}/${link}`));
      if (path) checkPath(path);
    }
  }
}

async function cleanup(repo: string, { cwd, snapshot }: Params) {
  check(typeof snapshot === "string" && /^[a-f0-9]{64}$/.test(snapshot) &&
    typeof cwd === "string" && /^snapshot-[a-zA-Z0-9]+$/.test(basename(cwd)) &&
    cwd === join(await rootFor(repo), basename(cwd)), "invalid cleanup request");
  const verify = await owner(repo, cwd);
  verify(snapshot, await fingerprint(cwd));
  await idle(cwd);
  // Withdraw the published path before the last check. Never recursively remove late arrivals.
  const quarantine = join(dirname(cwd), `.cleanup-${randomUUID()}`);
  await rename(cwd, quarantine);
  try {
    const plan: RemovalPlan = [];
    verify(snapshot, await fingerprint(quarantine, { plan }));
    await idle(quarantine);
    for (const { full, info } of plan) {
      const now = await lstat(full, { bigint: true });
      check(now.ino === info.ino && now.dev === info.dev && now.mode === info.mode &&
        await realpath(full) === full, "path changed during cleanup");
      if (info.isDirectory()) await rmdir(full);
      else {
        check(now.ctimeNs === info.ctimeNs, "file changed during cleanup");
        await unlink(full);
      }
    }
  } catch {
    throw new Error(`workspace: cleanup stopped; inspect remaining files at ${quarantine}`);
  }
  await unlink(join(repo, ".git", marker(repo, cwd)));
  return { removed: true };
}

export async function handleWorkspace(method: string, m: Params): Promise<unknown> {
  const repo = await repository(m.repo, method === "workspace.capture");
  switch (method) {
    case "workspace.capture": {
      // Reject a moving tree rather than combining two different working states.
      const packet = await capture(repo, m.include ?? []);
      const next = await capture(repo, m.include ?? []);
      check(packet.snapshot === next.snapshot, "source changed during capture");
      return packet;
    }
    case "workspace.apply": return apply(repo, m as Packet);
    case "workspace.cleanup": return cleanup(repo, m);
    default: throw new Error("unknown workspace method");
  }
}

export async function gitWorktree(rawRepo: string, lane: string, baseRef: string, action: string) {
  check(/^[a-zA-Z0-9][\w.-]{0,79}$/.test(lane) && !lane.includes("..") &&
    !lane.startsWith("snapshot-") && !/\.(?:lock)?$/.test(lane), "unsafe lane");
  check(action === "ensure" || action === "remove", "invalid worktree action");
  const repo = await repository(rawRepo);
  const cwd = join(await rootFor(repo), lane);
  const branch = `lane/${lane}`;
  const exists = await lstat(cwd).catch(absent);
  const verify = exists && await owner(repo, cwd);
  let expected: Map<string, string> | undefined;
  if (!exists) {
    if (action === "remove") return { removed: false };
    const base = await commit(repo, baseRef || "HEAD");
    expected = await tree(repo, base);
    check(!await git(repo, "branch", "--list", branch), "existing branch requires manual review");
    const metadata = await lstat(join(repo, ".git/worktrees")).catch(absent);
    check(!metadata || metadata.isDirectory(), "unsafe worktree metadata");
    await mkdir(cwd, { mode: 0o700 });
    await git(repo, "worktree", "add", "-b", branch, cwd, base);
  }
  check(await realpath(cwd) === cwd && (await lstat(join(cwd, ".git"))).isFile(),
    "unsafe worktree");
  const admin = await git(cwd, "rev-parse", "--absolute-git-dir");
  check(dirname(admin) === join(repo, ".git/worktrees") && await realpath(admin) === admin &&
    await git(cwd, "symbolic-ref", "HEAD") === `refs/heads/${branch}`, "foreign worktree");
  const head = await commit(cwd, "HEAD");
  if (baseRef) check(head === await commit(repo, baseRef), "worktree base mismatch");
  if (!exists) await git(cwd, "status", "--porcelain");
  const identity = `${branch}:${head}`;
  const digest = await fingerprint(cwd, { admin, expected, base: head });
  if (verify) verify(identity, digest);
  else await record(repo, cwd, identity, digest);
  if (action === "ensure") return { path: cwd, branch, created: !exists };
  await idle(cwd, admin);
  check(!await git(cwd, "status", "--porcelain", "--ignored"), "dirty worktree");
  check(verify, "unmanaged worktree");
  verify(identity, await fingerprint(cwd, { admin }));
  await git(repo, "worktree", "remove", cwd);
  await unlink(join(repo, ".git", marker(repo, cwd)));
  return { removed: true };
}
