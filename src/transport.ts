import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type AppConfig, type TargetConfig, resolveTargetPath, sshControlSocketPath } from "./config.ts";

/**
 * Narrow-waist transport hiding local vs SSH execution, serialized file mutations,
 * detached PGID process hosting, and git worktree management.
 *
 * Security & correctness invariants:
 * - All shell interpolations use explicit quoting and "--" option terminators.
 * - SSH commands pass a single quoted script to "bash -c" (no login-shell banner pollution).
 * - File reads/edits enforce a 5 MiB cap and fail explicitly instead of silently truncating.
 * - Local log inspection reads only requested byte slices (O(1) memory on huge logs).
 */

export interface ExecOptions {
  cwd?: string;
  timeoutSec?: number;
  heavy?: boolean;
  env?: Record<string, string>;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

export interface ReadResult {
  path: string;
  content: string;
  totalLines: number;
  fromLine: number;
  toLine: number;
  truncated: boolean;
}

export type ImageMimeType = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

export interface ImageResult {
  path: string;
  mimeType: ImageMimeType;
  bytes: number;
  dataBase64: string;
}

export interface TextEdit {
  oldText: string;
  newText: string;
}

export interface DetachedHandle {
  pid: number;
  logPath: string;
  exitPath: string;
}

export interface DetachedStatus {
  reachability: "ok" | "unreachable";
  alive: boolean;
  exitCode: number | null;
  logTail: string;
  logBytes: number;
  error?: string;
}

export interface TargetProbe {
  name: string;
  kind: "local" | "ssh";
  online: boolean;
  defaultCwd: string;
  maxJobs: number;
  hasRclone: boolean;
  hostname?: string;
  loadAvg?: string;
  error?: string;
}

export interface TargetTransport {
  readonly config: TargetConfig;
  probe(): Promise<TargetProbe>;
  exec(cmd: string, opts?: ExecOptions): Promise<ExecResult>;
  readFile(path: string, opts?: { offset?: number; limit?: number; cwd?: string }): Promise<ReadResult>;
  readImage(path: string, opts?: { cwd?: string }): Promise<ImageResult>;
  writeFile(path: string, content: string, opts?: { cwd?: string }): Promise<{ path: string; bytes: number }>;
  editFile(path: string, edits: TextEdit[], opts?: { cwd?: string }): Promise<{ path: string; editsApplied: number }>;
  grep(pattern: string, path?: string, opts?: { cwd?: string; maxLines?: number }): Promise<string>;
  find(glob: string, path?: string, opts?: { cwd?: string; maxResults?: number }): Promise<string>;
  spawnDetached(
    jobId: string,
    cmd: string,
    opts: { cwd: string; heavy?: boolean },
  ): Promise<DetachedHandle>;
  inspectDetached(
    handle: DetachedHandle,
    opts?: { tailLines?: number },
  ): Promise<DetachedStatus>;
  readLogSlice(
    logPath: string,
    opts?: { offset?: number; limit?: number },
  ): Promise<{ text: string; totalBytes: number; nextOffset: number }>;
  killDetached(pid: number): Promise<void>;
  ensureWorktree(
    repoPath: string,
    laneName: string,
    baseRef?: string,
  ): Promise<{ path: string; branch: string; created: boolean }>;
  removeWorktree(repoPath: string, laneName: string): Promise<{ removed: boolean }>;
}

const MAX_READ_SLICE_CHARS = 50_000;
const MAX_FILE_READ_BYTES = 5 * 1024 * 1024;
const MAX_IMAGE_READ_BYTES = 5 * 1024 * 1024;
const DEFAULT_READ_LINES = 500;
const MAX_EXEC_OUTPUT_BYTES = 200_000;

export function detectImageMime(buf: Uint8Array): ImageMimeType | null {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "image/png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buf.length >= 6 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return "image/gif";
  }
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

const RESERVED_ENV_KEYS = new Set([
  "TMPDIR",
  "SQLITE_TMPDIR",
  "BASH_ENV",
  "ENV",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "IFS",
]);

export function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

/**
 * Quote a filesystem path for bash while allowing leading ~ or ~/ to expand against $HOME.
 */
export function shellPathExpr(path: string): string {
  if (path === "~") return '"$HOME"';
  if (path.startsWith("~/")) return `"$HOME"/${shellQuote(path.slice(2))}`;
  return shellQuote(path);
}

export function validateEnvMap(env?: Record<string, unknown>): Record<string, string> {
  if (!env) return {};
  if (typeof env !== "object" || Array.isArray(env)) {
    throw new Error("env must be a plain object mapping string keys to string values");
  }
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
      throw new Error(`Invalid environment variable name "${k}"`);
    }
    if (RESERVED_ENV_KEYS.has(k.toUpperCase())) {
      throw new Error(`Environment variable "${k}" cannot be overridden`);
    }
    if (typeof v !== "string") {
      throw new Error(`Environment variable "${k}" must have a string value`);
    }
    clean[k] = v;
  }
  return clean;
}

function validateLaneName(lane: string): string {
  const clean = lane.trim();
  if (!clean || !/^[a-zA-Z0-9._-]+$/.test(clean)) {
    throw new Error(`Invalid worktree lane name: "${lane}". Use [a-zA-Z0-9._-].`);
  }
  return clean;
}

function validateBaseRef(ref: string): string {
  const clean = ref.trim();
  if (!clean || clean.startsWith("-") || /[\s\r\n\0~^:?*[\\]/.test(clean) || clean.includes("..")) {
    throw new Error(`Invalid git baseRef: "${ref}"`);
  }
  return clean;
}

function repoWorktreeSlug(repo: string): string {
  const base = repo.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "").slice(-32) || "repo";
  const hash = createHash("sha256").update(repo).digest("hex").slice(0, 8);
  return `${base}-${hash}`;
}

function applyExactEdits(original: string, edits: TextEdit[], displayPath: string): string {
  if (!Array.isArray(edits) || edits.length === 0) {
    throw new Error("edits must be a non-empty array of { oldText, newText }");
  }
  interface MatchedSpan {
    start: number;
    end: number;
    newText: string;
  }
  const spans: MatchedSpan[] = [];
  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i]!;
    if (!edit || typeof edit.oldText !== "string" || typeof edit.newText !== "string" || !edit.oldText) {
      throw new Error(`edits[${i}] must have non-empty string oldText and string newText`);
    }
    const first = original.indexOf(edit.oldText);
    if (first === -1) {
      throw new Error(`edits[${i}].oldText not found in ${displayPath}`);
    }
    const second = original.indexOf(edit.oldText, first + 1);
    if (second !== -1) {
      throw new Error(`edits[${i}].oldText matched multiple locations in ${displayPath}; provide more surrounding context`);
    }
    spans.push({ start: first, end: first + edit.oldText.length, newText: edit.newText });
  }
  spans.sort((a, b) => a.start - b.start);
  for (let i = 1; i < spans.length; i++) {
    if (spans[i]!.start < spans[i - 1]!.end) {
      throw new Error(`Overlapping edits in ${displayPath}; merge nearby changes into one edit`);
    }
  }
  let out = "";
  let cursor = 0;
  for (const s of spans) {
    out += original.slice(cursor, s.start) + s.newText;
    cursor = s.end;
  }
  out += original.slice(cursor);
  return out;
}

function sliceLines(raw: string, path: string, offset?: number, limit?: number): ReadResult {
  const lines = raw.split("\n");
  const totalLines = lines.length;
  const start = Math.max(1, Math.floor(offset ?? 1));
  const maxLines = Math.max(1, Math.min(2000, Math.floor(limit ?? DEFAULT_READ_LINES)));
  const selected = lines.slice(start - 1, start - 1 + maxLines);
  let text = selected.join("\n");
  let truncated = start - 1 + selected.length < totalLines;
  if (text.length > MAX_READ_SLICE_CHARS) {
    text = text.slice(0, MAX_READ_SLICE_CHARS);
    truncated = true;
  }
  return {
    path,
    content: text,
    totalLines,
    fromLine: start,
    toLine: start + selected.length - 1,
    truncated,
  };
}

function capText(s: string, maxBytes: number): string {
  if (s.length <= maxBytes) return s;
  const half = Math.floor(maxBytes / 2);
  return `${s.slice(0, half)}\n...[truncated ${s.length - maxBytes} chars]...\n${s.slice(-half)}`;
}

/**
 * Return the largest prefix byte length of `buf` that does not end in an
 * incomplete multi-byte UTF-8 sequence (1-3 trailing bytes). Returns `buf.length`
 * if the buffer is empty, ends on a valid/ASCII boundary, or contains only an
 * incomplete sequence (to guarantee forward progress).
 */
export function trimIncompleteUtf8End(buf: Uint8Array): number {
  const len = buf.length;
  if (len === 0) return 0;

  let cont = 0;
  let i = len - 1;
  while (i >= 0 && cont < 3 && (buf[i]! & 0xc0) === 0x80) {
    cont++;
    i--;
  }
  if (i < 0) return len;

  const lead = buf[i]!;
  let expected = 1;
  if (lead < 0x80) {
    expected = 1;
  } else if ((lead & 0xe0) === 0xc0) {
    expected = 2;
  } else if ((lead & 0xf0) === 0xe0) {
    expected = 3;
  } else if ((lead & 0xf8) === 0xf0) {
    expected = 4;
  } else {
    // Invalid leading byte; do not stall cursor.
    return len;
  }

  const have = len - i;
  if (have < expected && i > 0) {
    return i;
  }
  return len;
}

/**
 * Parse raw bytes returned by the remote log-slice probe (`BYTES=N\n<marker>\n<raw slice>`),
 * measuring exact raw byte lengths before UTF-8 decoding and trimming incomplete trailing UTF-8
 * sequences when not at EOF so `nextOffset` never drifts or skips unread bytes.
 */
export function parseRemoteLogSliceBytes(
  raw: Uint8Array,
  marker: string,
  offset: number,
): { text: string; totalBytes: number; nextOffset: number } {
  const buf = Buffer.from(raw);
  const markerBytes = Buffer.from(`${marker}\n`, "utf8");
  const idx = buf.indexOf(markerBytes);
  const head = (idx === -1 ? buf : buf.subarray(0, idx)).toString("utf8");
  const dataBytes = idx === -1 ? Buffer.alloc(0) : buf.subarray(idx + markerBytes.length);
  const reportedBytes = Number.parseInt(head.match(/^BYTES=(\d+)/m)?.[1] ?? "0", 10);
  const clampedOffset = Math.min(reportedBytes, offset);
  const totalBytes = Math.max(reportedBytes, clampedOffset + dataBytes.byteLength);
  const atEof = clampedOffset + dataBytes.byteLength >= totalBytes;
  const validLen = atEof ? dataBytes.byteLength : trimIncompleteUtf8End(dataBytes);
  return {
    text: dataBytes.subarray(0, validLen).toString("utf8"),
    totalBytes,
    nextOffset: clampedOffset + validLen,
  };
}

function readLocalRange(filePath: string, startByte: number, length: number): { buf: Buffer; totalBytes: number } {
  const st = statSync(filePath);
  const totalBytes = st.size;
  const clampedStart = Math.max(0, Math.min(totalBytes, Math.floor(startByte)));
  const toRead = Math.max(0, Math.min(totalBytes - clampedStart, Math.floor(length)));
  if (toRead === 0) return { buf: Buffer.alloc(0), totalBytes };
  const fd = openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(toRead);
    const bytesRead = readSync(fd, buf, 0, toRead, clampedStart);
    return { buf: buf.subarray(0, bytesRead), totalBytes };
  } finally {
    closeSync(fd);
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }
}

async function runProcess(
  argv: string[],
  opts: {
    cwd?: string;
    timeoutMs: number;
    env: Record<string, string>;
    stdin?: string;
    maxOutputBytes?: number;
    failOnTruncate?: boolean;
  },
): Promise<ExecResult> {
  const start = Date.now();
  // Use setsid so timeout kills the entire process group (preventing orphaned grandchildren hanging pipes).
  const proc = Bun.spawn(["setsid", "--", ...argv], {
    cwd: opts.cwd,
    env: opts.env,
    stdin: opts.stdin !== undefined ? new Response(opts.stdin) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  let timedOut = false;
  const killGroup = (sig: NodeJS.Signals) => {
    try {
      process.kill(-proc.pid, sig);
    } catch {
      try {
        proc.kill(sig);
      } catch {}
    }
  };

  const timer = setTimeout(() => {
    timedOut = true;
    killGroup("SIGTERM");
    setTimeout(() => killGroup("SIGKILL"), 800).unref?.();
  }, opts.timeoutMs);

  const [stdoutBuf, stderrRaw, exitCode] = await Promise.all([
    new Response(proc.stdout).arrayBuffer().then((ab) => new Uint8Array(ab)),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);

  const maxBytes = opts.maxOutputBytes ?? MAX_EXEC_OUTPUT_BYTES;
  if (opts.failOnTruncate && stdoutBuf.byteLength > maxBytes) {
    throw new Error(`Output exceeded hard size limit of ${maxBytes} bytes`);
  }

  const stdoutRaw = Buffer.from(stdoutBuf).toString("utf8");
  return {
    exitCode,
    stdout: capText(stdoutRaw, maxBytes),
    stderr: capText(stderrRaw, MAX_EXEC_OUTPUT_BYTES),
    timedOut,
    durationMs: Date.now() - start,
  };
}

async function runProcessBytes(
  argv: string[],
  opts: { timeoutMs: number; env: Record<string, string> },
): Promise<{ exitCode: number; stdout: Uint8Array; stderr: string; timedOut: boolean }> {
  const proc = Bun.spawn(["setsid", "--", ...argv], {
    env: opts.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  const killGroup = (sig: NodeJS.Signals) => {
    try {
      process.kill(-proc.pid, sig);
    } catch {
      try {
        proc.kill(sig);
      } catch {}
    }
  };
  const timer = setTimeout(() => {
    timedOut = true;
    killGroup("SIGTERM");
    setTimeout(() => killGroup("SIGKILL"), 800).unref?.();
  }, opts.timeoutMs);

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).arrayBuffer().then((ab) => new Uint8Array(ab)),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  return { exitCode, stdout, stderr, timedOut };
}

class PathMutationQueue {
  private queues = new Map<string, Promise<unknown>>();

  enqueue<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const cleanup = next
      .then(
        () => {},
        () => {},
      )
      .finally(() => {
        if (this.queues.get(key) === cleanup) {
          this.queues.delete(key);
        }
      });
    this.queues.set(key, cleanup);
    return next;
  }
}

export class LocalTransport implements TargetTransport {
  readonly config: TargetConfig;
  private readonly appConfig: AppConfig;
  private readonly writeQueue = new PathMutationQueue();

  constructor(config: TargetConfig, appConfig: AppConfig) {
    this.config = config;
    this.appConfig = appConfig;
  }

  private buildEnv(extra?: Record<string, string>): Record<string, string> {
    const base: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) base[k] = v;
    }
    const validated = validateEnvMap(extra);
    Object.assign(base, validated);
    base.TMPDIR = this.appConfig.tmpDir;
    base.SQLITE_TMPDIR = this.appConfig.tmpDir;
    return base;
  }

  private wrapHeavy(cmd: string, heavy?: boolean): string {
    if (!heavy || !this.config.heavyBuildCmd) return cmd;
    return `${shellQuote(this.config.heavyBuildCmd)} bash -c ${shellQuote(cmd)}`;
  }

  async probe(): Promise<TargetProbe> {
    const res = await this.exec("hostname && cut -d' ' -f1-3 /proc/loadavg", { timeoutSec: 5 });
    const lines = res.stdout.trim().split("\n");
    return {
      name: this.config.name,
      kind: "local",
      online: res.exitCode === 0,
      defaultCwd: this.config.defaultCwd,
      maxJobs: this.config.maxJobs,
      hasRclone: Boolean(this.config.hasRclone),
      hostname: lines[0]?.trim(),
      loadAvg: lines[1]?.trim(),
    };
  }

  async exec(cmd: string, opts?: ExecOptions): Promise<ExecResult> {
    const timeoutSec = Math.max(1, Math.min(18, opts?.timeoutSec ?? 15));
    const cwd = resolveTargetPath(this.config, opts?.cwd ?? this.config.defaultCwd);
    if (!existsSync(cwd)) {
      throw new Error(`Working directory does not exist on local: ${cwd}`);
    }
    const wrapped = this.wrapHeavy(cmd, opts?.heavy);
    return runProcess(["bash", "-c", wrapped], {
      cwd,
      timeoutMs: timeoutSec * 1000,
      env: this.buildEnv(opts?.env),
    });
  }

  async readFile(
    path: string,
    opts?: { offset?: number; limit?: number; cwd?: string },
  ): Promise<ReadResult> {
    const full = resolveTargetPath(this.config, path, opts?.cwd);
    if (!existsSync(full)) {
      throw new Error(`File not found on local: ${full}`);
    }
    const st = statSync(full);
    if (!st.isFile()) {
      throw new Error(`Not a regular file on local: ${full}`);
    }
    if (st.size > MAX_FILE_READ_BYTES) {
      throw new Error(`File too large to read (${st.size} bytes > ${MAX_FILE_READ_BYTES} byte limit): ${full}`);
    }
    const raw = readFileSync(full, "utf8");
    return sliceLines(raw, full, opts?.offset, opts?.limit);
  }

  async readImage(path: string, opts?: { cwd?: string }): Promise<ImageResult> {
    const full = resolveTargetPath(this.config, path, opts?.cwd);
    if (!existsSync(full)) {
      throw new Error(`Image not found on local: ${full}`);
    }
    const st = statSync(full);
    if (!st.isFile()) {
      throw new Error(`Not a regular file on local: ${full}`);
    }
    if (st.size === 0) {
      throw new Error(`Image file is empty: ${full}`);
    }
    if (st.size > MAX_IMAGE_READ_BYTES) {
      throw new Error(
        `Image too large (${st.size} bytes > ${MAX_IMAGE_READ_BYTES} byte inline limit): ${full}. Use vps.drive.push() instead.`,
      );
    }
    const buf = readFileSync(full);
    const mimeType = detectImageMime(buf);
    if (!mimeType) {
      throw new Error(`Unsupported image format (only png/jpeg/webp/gif supported): ${full}`);
    }
    return {
      path: full,
      mimeType,
      bytes: buf.byteLength,
      dataBase64: buf.toString("base64"),
    };
  }

  async writeFile(
    path: string,
    content: string,
    opts?: { cwd?: string },
  ): Promise<{ path: string; bytes: number }> {
    const full = resolveTargetPath(this.config, path, opts?.cwd);
    return this.writeQueue.enqueue(full, async () => {
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content, "utf8");
      return { path: full, bytes: Buffer.byteLength(content, "utf8") };
    });
  }

  async editFile(
    path: string,
    edits: TextEdit[],
    opts?: { cwd?: string },
  ): Promise<{ path: string; editsApplied: number }> {
    const full = resolveTargetPath(this.config, path, opts?.cwd);
    return this.writeQueue.enqueue(full, async () => {
      if (!existsSync(full)) {
        throw new Error(`File not found on local: ${full}`);
      }
      const st = statSync(full);
      if (!st.isFile()) {
        throw new Error(`Not a regular file on local: ${full}`);
      }
      if (st.size > MAX_FILE_READ_BYTES) {
        throw new Error(`File too large to edit (${st.size} bytes > ${MAX_FILE_READ_BYTES} byte limit): ${full}`);
      }
      const original = readFileSync(full, "utf8");
      const updated = applyExactEdits(original, edits, full);
      writeFileSync(full, updated, "utf8");
      return { path: full, editsApplied: edits.length };
    });
  }

  async grep(pattern: string, path?: string, opts?: { cwd?: string; maxLines?: number }): Promise<string> {
    const targetPath = resolveTargetPath(this.config, path ?? ".", opts?.cwd);
    const maxLines = Math.max(1, Math.min(500, Math.floor(opts?.maxLines ?? 120)));
    const res = await this.exec(
      `rg -nH --no-heading --color never -- ${shellQuote(pattern)} ${shellQuote(targetPath)} | head -n ${maxLines}`,
      { cwd: opts?.cwd, timeoutSec: 12 },
    );
    return res.stdout.trim();
  }

  async find(glob: string, path?: string, opts?: { cwd?: string; maxResults?: number }): Promise<string> {
    const targetPath = resolveTargetPath(this.config, path ?? ".", opts?.cwd);
    const maxResults = Math.max(1, Math.min(500, Math.floor(opts?.maxResults ?? 200)));
    const cmd = `if command -v fdfind >/dev/null 2>&1; then fdfind -g -- ${shellQuote(glob)} ${shellQuote(targetPath)}; else find ${shellQuote(targetPath)} -name ${shellQuote(glob)}; fi | head -n ${maxResults}`;
    const res = await this.exec(cmd, { cwd: opts?.cwd, timeoutSec: 12 });
    return res.stdout.trim();
  }

  async spawnDetached(
    jobId: string,
    cmd: string,
    opts: { cwd: string; heavy?: boolean },
  ): Promise<DetachedHandle> {
    const jobDir = join(this.appConfig.dataDir, "jobs", jobId);
    mkdirSync(jobDir, { recursive: true, mode: 0o700 });
    const logPath = join(jobDir, "output.log");
    const exitPath = join(jobDir, "exit");
    const payloadPath = join(jobDir, "payload.sh");
    const runnerPath = join(jobDir, "run.sh");

    const finalCmd = this.wrapHeavy(cmd, opts.heavy);
    writeFileSync(payloadPath, `#!/usr/bin/env bash\n${finalCmd}\n`, { mode: 0o700 });

    const runner = [
      "#!/usr/bin/env bash",
      `export TMPDIR=${shellQuote(this.appConfig.tmpDir)}`,
      `export SQLITE_TMPDIR=${shellQuote(this.appConfig.tmpDir)}`,
      `cd -- ${shellQuote(opts.cwd)} || { printf '126' > ${shellQuote(exitPath)}; exit 126; }`,
      `bash ${shellQuote(payloadPath)}`,
      "rc=$?",
      `printf '%d' "$rc" > ${shellQuote(exitPath + ".tmp")} && mv -f ${shellQuote(exitPath + ".tmp")} ${shellQuote(exitPath)}`,
      "exit $rc",
      "",
    ].join("\n");
    writeFileSync(runnerPath, runner, { mode: 0o700 });

    const launcher = `setsid bash ${shellQuote(runnerPath)} </dev/null >>${shellQuote(logPath)} 2>&1 & echo $!`;
    const proc = Bun.spawn(["bash", "-c", launcher], {
      env: this.buildEnv(),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const pid = Number.parseInt(stdout.trim().split("\n").pop() ?? "", 10);
    if (!Number.isFinite(pid) || pid <= 0) {
      throw new Error(`Failed to spawn local detached job ${jobId}: ${stderr || stdout}`);
    }
    return { pid, logPath, exitPath };
  }

  async inspectDetached(
    handle: DetachedHandle,
    opts?: { tailLines?: number },
  ): Promise<DetachedStatus> {
    let exitCode: number | null = null;
    if (existsSync(handle.exitPath)) {
      const parsed = Number.parseInt(readFileSync(handle.exitPath, "utf8").trim(), 10);
      if (Number.isFinite(parsed)) exitCode = parsed;
    }
    const alive = exitCode === null ? isPidAlive(handle.pid) : false;
    let logTail = "";
    let logBytes = 0;
    if (existsSync(handle.logPath)) {
      const st = statSync(handle.logPath);
      logBytes = st.size;
      const tailStart = Math.max(0, logBytes - 16_384);
      const { buf } = readLocalRange(handle.logPath, tailStart, 16_384);
      const lines = buf.toString("utf8").split("\n");
      const n = Math.max(1, Math.floor(opts?.tailLines ?? 20));
      logTail = lines.slice(-n).join("\n");
    }
    return { reachability: "ok", alive, exitCode, logTail, logBytes };
  }

  async readLogSlice(
    logPath: string,
    opts?: { offset?: number; limit?: number },
  ): Promise<{ text: string; totalBytes: number; nextOffset: number }> {
    if (!existsSync(logPath)) {
      return { text: "", totalBytes: 0, nextOffset: 0 };
    }
    const offset = Math.max(0, Math.floor(opts?.offset ?? 0));
    const limit = Math.max(256, Math.min(65_536, Math.floor(opts?.limit ?? 16_384)));
    const { buf, totalBytes } = readLocalRange(logPath, offset, limit);
    const clampedOffset = Math.min(totalBytes, offset);
    const atEof = clampedOffset + buf.byteLength >= totalBytes;
    const validLen = atEof ? buf.byteLength : trimIncompleteUtf8End(buf);
    return {
      text: buf.subarray(0, validLen).toString("utf8"),
      totalBytes,
      nextOffset: clampedOffset + validLen,
    };
  }

  async killDetached(pid: number): Promise<void> {
    if (pid <= 1 || !isPidAlive(pid)) return;
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        return;
      }
    }
    for (let i = 0; i < 6; i++) {
      await Bun.sleep(100);
      if (!isPidAlive(pid)) return;
    }
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  }

  async ensureWorktree(
    repoPath: string,
    laneName: string,
    baseRef = "HEAD",
  ): Promise<{ path: string; branch: string; created: boolean }> {
    const lane = validateLaneName(laneName);
    const ref = validateBaseRef(baseRef);
    const repo = resolveTargetPath(this.config, repoPath);
    const wtRoot = join(this.appConfig.dataDir, "worktrees");
    mkdirSync(wtRoot, { recursive: true });
    const wtPath = join(wtRoot, `${repoWorktreeSlug(repo)}--${lane}`);
    const branch = `vps-mcp/${lane}`;
    if (existsSync(join(wtPath, ".git"))) {
      return { path: wtPath, branch, created: false };
    }
    const res = await this.exec(
      `git -C ${shellQuote(repo)} worktree add -B ${shellQuote(branch)} -- ${shellQuote(wtPath)} ${shellQuote(ref)}`,
      { timeoutSec: 15 },
    );
    if (res.exitCode !== 0) {
      throw new Error(`git worktree add failed: ${res.stderr || res.stdout}`);
    }
    return { path: wtPath, branch, created: true };
  }

  async removeWorktree(repoPath: string, laneName: string): Promise<{ removed: boolean }> {
    const lane = validateLaneName(laneName);
    const repo = resolveTargetPath(this.config, repoPath);
    const wtPath = join(this.appConfig.dataDir, "worktrees", `${repoWorktreeSlug(repo)}--${lane}`);
    if (!existsSync(wtPath)) {
      await this.exec(`git -C ${shellQuote(repo)} worktree prune`, { timeoutSec: 10 }).catch(() => {});
      return { removed: false };
    }
    const res = await this.exec(
      `git -C ${shellQuote(repo)} worktree remove --force -- ${shellQuote(wtPath)} && git -C ${shellQuote(repo)} worktree prune`,
      { timeoutSec: 15 },
    );
    if (res.exitCode !== 0) {
      throw new Error(`git worktree remove failed: ${res.stderr || res.stdout}`);
    }
    return { removed: true };
  }
}

export class SshTransport implements TargetTransport {
  readonly config: TargetConfig;
  private readonly appConfig: AppConfig;
  private readonly writeQueue = new PathMutationQueue();
  private readonly controlPath: string;

  constructor(config: TargetConfig, appConfig: AppConfig) {
    this.config = config;
    this.appConfig = appConfig;
    this.controlPath = sshControlSocketPath(appConfig.sshControlDir, config.sshHost!);
  }

  private localEnv(): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) env[k] = v;
    }
    env.TMPDIR = this.appConfig.tmpDir;
    env.SQLITE_TMPDIR = this.appConfig.tmpDir;
    return env;
  }

  buildRemoteArgv(remoteScript: string): string[] {
    const host = this.config.sshHost!;
    // OpenSSH concatenates remote argv with spaces and hands it to remote $SHELL -c.
    // Shell-quoting remoteScript ensures bash receives it intact without remote $SHELL mangling.
    return [
      "ssh",
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=8",
      "-o",
      "ServerAliveInterval=15",
      "-o",
      "ServerAliveCountMax=3",
      "-o",
      "ControlMaster=auto",
      "-o",
      "ControlPersist=120",
      "-o",
      `ControlPath=${this.controlPath}`,
      "--",
      host,
      "bash",
      "-c",
      shellQuote(remoteScript),
    ];
  }

  private async runRemote(
    remoteScript: string,
    opts?: { timeoutMs?: number; stdin?: string; maxOutputBytes?: number; failOnTruncate?: boolean },
  ): Promise<ExecResult> {
    return runProcess(this.buildRemoteArgv(remoteScript), {
      timeoutMs: opts?.timeoutMs ?? 15_000,
      env: this.localEnv(),
      stdin: opts?.stdin,
      maxOutputBytes: opts?.maxOutputBytes,
      failOnTruncate: opts?.failOnTruncate,
    });
  }

  async probe(): Promise<TargetProbe> {
    const res = await this.runRemote(
      "hostname && (cut -d' ' -f1-3 /proc/loadavg 2>/dev/null || uptime) && (command -v rclone >/dev/null 2>&1 && echo RCLONE=1 || echo RCLONE=0)",
      { timeoutMs: 8_000 },
    );
    if (res.exitCode !== 0) {
      return {
        name: this.config.name,
        kind: "ssh",
        online: false,
        defaultCwd: this.config.defaultCwd,
        maxJobs: this.config.maxJobs,
        hasRclone: Boolean(this.config.hasRclone),
        error: (res.stderr || res.stdout || `ssh exit ${res.exitCode}`).trim(),
      };
    }
    const lines = res.stdout.trim().split("\n");
    return {
      name: this.config.name,
      kind: "ssh",
      online: true,
      defaultCwd: this.config.defaultCwd,
      maxJobs: this.config.maxJobs,
      hasRclone: this.config.hasRclone ?? lines.some((l) => l.trim() === "RCLONE=1"),
      hostname: lines[0]?.trim(),
      loadAvg: lines[1]?.trim(),
    };
  }

  async exec(cmd: string, opts?: ExecOptions): Promise<ExecResult> {
    const timeoutSec = Math.max(1, Math.min(18, opts?.timeoutSec ?? 15));
    const cwd = resolveTargetPath(this.config, opts?.cwd ?? this.config.defaultCwd);
    const validatedEnv = validateEnvMap(opts?.env);
    const inner =
      opts?.heavy && this.config.heavyBuildCmd
        ? `${shellQuote(this.config.heavyBuildCmd)} bash -c ${shellQuote(cmd)}`
        : cmd;
    const envPrefix = Object.entries(validatedEnv)
      .map(([k, v]) => `export ${k}=${shellQuote(v)};`)
      .join(" ");
    const full = `${envPrefix} cd -- ${shellPathExpr(cwd)} && ${inner}`;
    return this.runRemote(full, { timeoutMs: timeoutSec * 1000 });
  }

  async readFile(
    path: string,
    opts?: { offset?: number; limit?: number; cwd?: string },
  ): Promise<ReadResult> {
    const full = resolveTargetPath(this.config, path, opts?.cwd);
    const pExpr = shellPathExpr(full);
    const checkAndCat = `p=${pExpr}; [ -f "$p" ] || { echo "not a regular file: $p" >&2; exit 2; }; sz=$(wc -c < "$p"); [ "$sz" -le ${MAX_FILE_READ_BYTES} ] || { echo "file too large ($sz bytes)" >&2; exit 3; }; cat -- "$p"`;
    const res = await this.runRemote(checkAndCat, {
      timeoutMs: 12_000,
      maxOutputBytes: MAX_FILE_READ_BYTES,
      failOnTruncate: true,
    });
    if (res.exitCode !== 0) {
      throw new Error(`Read failed on ${this.config.name}:${full}: ${res.stderr.trim()}`);
    }
    return sliceLines(res.stdout, full, opts?.offset, opts?.limit);
  }

  async readImage(path: string, opts?: { cwd?: string }): Promise<ImageResult> {
    const full = resolveTargetPath(this.config, path, opts?.cwd);
    const pExpr = shellPathExpr(full);
    const cmd = `p=${pExpr}; [ -f "$p" ] || { echo "not a regular file: $p" >&2; exit 2; }; sz=$(wc -c < "$p"); [ "$sz" -gt 0 ] || { echo "empty file: $p" >&2; exit 3; }; [ "$sz" -le ${MAX_IMAGE_READ_BYTES} ] || { echo "image too large ($sz bytes > ${MAX_IMAGE_READ_BYTES} byte inline limit)" >&2; exit 4; }; base64 -w 0 -- "$p" 2>/dev/null || base64 -- "$p" | tr -d '\r\n'`;
    const res = await this.runRemote(cmd, {
      timeoutMs: 15_000,
      maxOutputBytes: 7_500_000,
      failOnTruncate: true,
    });
    if (res.exitCode !== 0) {
      throw new Error(`Read image failed on ${this.config.name}:${full}: ${res.stderr.trim()}`);
    }
    const cleanB64 = res.stdout.replace(/\s+/g, "");
    const buf = Buffer.from(cleanB64, "base64");
    if (buf.byteLength === 0 || buf.byteLength > MAX_IMAGE_READ_BYTES) {
      throw new Error(`Invalid decoded image size (${buf.byteLength} bytes) on ${this.config.name}:${full}`);
    }
    const mimeType = detectImageMime(buf);
    if (!mimeType) {
      throw new Error(`Unsupported image format (only png/jpeg/webp/gif supported): ${this.config.name}:${full}`);
    }
    return {
      path: full,
      mimeType,
      bytes: buf.byteLength,
      dataBase64: buf.toString("base64"),
    };
  }

  async writeFile(
    path: string,
    content: string,
    opts?: { cwd?: string },
  ): Promise<{ path: string; bytes: number }> {
    const full = resolveTargetPath(this.config, path, opts?.cwd);
    const pExpr = shellPathExpr(full);
    return this.writeQueue.enqueue(full, async () => {
      const res = await this.runRemote(
        `p=${pExpr}; mkdir -p -- "$(dirname -- "$p")" && cat > "$p"`,
        { timeoutMs: 15_000, stdin: content },
      );
      if (res.exitCode !== 0) {
        throw new Error(`Write failed on ${this.config.name}:${full}: ${res.stderr.trim()}`);
      }
      return { path: full, bytes: Buffer.byteLength(content, "utf8") };
    });
  }

  async editFile(
    path: string,
    edits: TextEdit[],
    opts?: { cwd?: string },
  ): Promise<{ path: string; editsApplied: number }> {
    const full = resolveTargetPath(this.config, path, opts?.cwd);
    const pExpr = shellPathExpr(full);
    return this.writeQueue.enqueue(full, async () => {
      const checkAndCat = `p=${pExpr}; [ -f "$p" ] || { echo "not a regular file: $p" >&2; exit 2; }; sz=$(wc -c < "$p"); [ "$sz" -le ${MAX_FILE_READ_BYTES} ] || { echo "file too large ($sz bytes)" >&2; exit 3; }; cat -- "$p"`;
      const readRes = await this.runRemote(checkAndCat, {
        timeoutMs: 12_000,
        maxOutputBytes: MAX_FILE_READ_BYTES,
        failOnTruncate: true,
      });
      if (readRes.exitCode !== 0) {
        throw new Error(`Edit read failed on ${this.config.name}:${full}: ${readRes.stderr.trim()}`);
      }
      const updated = applyExactEdits(readRes.stdout, edits, `${this.config.name}:${full}`);
      const writeRes = await this.runRemote(`p=${pExpr}; cat > "$p"`, {
        timeoutMs: 15_000,
        stdin: updated,
      });
      if (writeRes.exitCode !== 0) {
        throw new Error(`Edit write failed on ${this.config.name}:${full}: ${writeRes.stderr.trim()}`);
      }
      return { path: full, editsApplied: edits.length };
    });
  }

  async grep(pattern: string, path?: string, opts?: { cwd?: string; maxLines?: number }): Promise<string> {
    const targetPath = resolveTargetPath(this.config, path ?? ".", opts?.cwd);
    const maxLines = Math.max(1, Math.min(500, Math.floor(opts?.maxLines ?? 120)));
    const pExpr = shellPathExpr(targetPath);
    const cmd = `p=${pExpr}; if command -v rg >/dev/null 2>&1; then rg -nH --no-heading --color never -- ${shellQuote(pattern)} "$p"; else grep -rnH -- ${shellQuote(pattern)} "$p"; fi | head -n ${maxLines}`;
    const res = await this.runRemote(cmd, { timeoutMs: 12_000 });
    return res.stdout.trim();
  }

  async find(glob: string, path?: string, opts?: { cwd?: string; maxResults?: number }): Promise<string> {
    const targetPath = resolveTargetPath(this.config, path ?? ".", opts?.cwd);
    const maxResults = Math.max(1, Math.min(500, Math.floor(opts?.maxResults ?? 200)));
    const pExpr = shellPathExpr(targetPath);
    const cmd = `p=${pExpr}; if command -v fdfind >/dev/null 2>&1; then fdfind -g -- ${shellQuote(glob)} "$p"; else find "$p" -name ${shellQuote(glob)}; fi | head -n ${maxResults}`;
    const res = await this.runRemote(cmd, { timeoutMs: 12_000 });
    return res.stdout.trim();
  }

  async spawnDetached(
    jobId: string,
    cmd: string,
    opts: { cwd: string; heavy?: boolean },
  ): Promise<DetachedHandle> {
    const remoteDir = `$HOME/.vps-mcp/jobs/${jobId}`;
    const inner =
      opts.heavy && this.config.heavyBuildCmd
        ? `${shellQuote(this.config.heavyBuildCmd)} bash -c ${shellQuote(cmd)}`
        : cmd;

    const payloadScript = `#!/usr/bin/env bash\n${inner}\n`;
    const runnerScript = [
      "#!/usr/bin/env bash",
      `mkdir -p "$HOME/.vps-mcp/tmp"`,
      `export TMPDIR="$HOME/.vps-mcp/tmp"`,
      `cd -- ${shellPathExpr(opts.cwd)} || { printf '126' > "${remoteDir}/exit"; exit 126; }`,
      `bash "${remoteDir}/payload.sh"`,
      "rc=$?",
      `printf '%d' "$rc" > "${remoteDir}/exit.tmp" && mv -f "${remoteDir}/exit.tmp" "${remoteDir}/exit"`,
      "exit $rc",
      "",
    ].join("\n");

    const launchCmd = [
      `mkdir -p "${remoteDir}"`,
      `cat > "${remoteDir}/payload.sh"`,
      `chmod 700 "${remoteDir}/payload.sh"`,
      `cat <<'__VPS_MCP_RUNNER__' > "${remoteDir}/run.sh"\n${runnerScript}__VPS_MCP_RUNNER__`,
      `chmod 700 "${remoteDir}/run.sh"`,
      `setsid bash "${remoteDir}/run.sh" </dev/null >>"${remoteDir}/output.log" 2>&1 &`,
      `pid=$!`,
      `abs_dir="$(cd -- "${remoteDir}" && pwd)"`,
      `printf '%s\n%s\n%s\n' "$pid" "$abs_dir/output.log" "$abs_dir/exit"`,
    ].join("\n");

    const res = await this.runRemote(launchCmd, { timeoutMs: 12_000, stdin: payloadScript });
    if (res.exitCode !== 0) {
      throw new Error(`Remote spawn failed on ${this.config.name}: ${res.stderr || res.stdout}`);
    }
    const lines = res.stdout.trim().split("\n");
    const pid = Number.parseInt(lines[0] ?? "", 10);
    const logPath = lines[1]?.trim() ?? "";
    const exitPath = lines[2]?.trim() ?? "";
    if (!Number.isFinite(pid) || pid <= 0 || !logPath || !exitPath) {
      throw new Error(`Malformed remote spawn response on ${this.config.name}: ${res.stdout}`);
    }
    return { pid, logPath, exitPath };
  }

  async inspectDetached(
    handle: DetachedHandle,
    opts?: { tailLines?: number },
  ): Promise<DetachedStatus> {
    const n = Math.max(1, Math.min(200, Math.floor(opts?.tailLines ?? 20)));
    const marker = `___TAIL_${randomUUID()}___`;
    const probeScript = [
      `if [ -f ${shellQuote(handle.exitPath)} ]; then echo "EXIT=$(cat -- ${shellQuote(handle.exitPath)})"; else echo "EXIT="; fi`,
      `if kill -0 -${handle.pid} 2>/dev/null || kill -0 ${handle.pid} 2>/dev/null; then echo "ALIVE=1"; else echo "ALIVE=0"; fi`,
      `if [ -f ${shellQuote(handle.logPath)} ]; then wc -c < ${shellQuote(handle.logPath)} | awk '{print "BYTES=" $1}'; printf '%s\n' ${shellQuote(marker)}; tail -n ${n} -- ${shellQuote(handle.logPath)}; else echo "BYTES=0"; printf '%s\n' ${shellQuote(marker)}; fi`,
    ].join("; ");

    const res = await this.runRemote(probeScript, { timeoutMs: 10_000 });
    if (res.exitCode !== 0) {
      return {
        reachability: "unreachable",
        alive: true,
        exitCode: null,
        logTail: "",
        logBytes: 0,
        error: (res.stderr || `ssh exit ${res.exitCode}`).trim(),
      };
    }
    const idx = res.stdout.indexOf(`${marker}\n`);
    const head = idx === -1 ? res.stdout : res.stdout.slice(0, idx);
    const logTail = idx === -1 ? "" : res.stdout.slice(idx + marker.length + 1);
    const exitMatch = head.match(/^EXIT=(-?\d+)/m);
    const aliveMatch = head.match(/^ALIVE=(\d)/m);
    const bytesMatch = head.match(/^BYTES=(\d+)/m);
    return {
      reachability: "ok",
      exitCode: exitMatch ? Number.parseInt(exitMatch[1]!, 10) : null,
      alive: aliveMatch?.[1] === "1",
      logBytes: bytesMatch ? Number.parseInt(bytesMatch[1]!, 10) : 0,
      logTail: logTail.trimEnd(),
    };
  }

  async readLogSlice(
    logPath: string,
    opts?: { offset?: number; limit?: number },
  ): Promise<{ text: string; totalBytes: number; nextOffset: number }> {
    const offset = Math.max(0, Math.floor(opts?.offset ?? 0));
    const limit = Math.max(256, Math.min(65_536, Math.floor(opts?.limit ?? 16_384)));
    const marker = `___DATA_${randomUUID()}___`;
    const script = [
      `if [ ! -f ${shellQuote(logPath)} ]; then echo "BYTES=0"; exit 0; fi`,
      `wc -c < ${shellQuote(logPath)} | awk '{print "BYTES=" $1}'`,
      `printf '%s\n' ${shellQuote(marker)}`,
      `tail -c +${offset + 1} -- ${shellQuote(logPath)} | head -c ${limit}`,
    ].join("; ");
    const res = await runProcessBytes(this.buildRemoteArgv(script), {
      timeoutMs: 12_000,
      env: this.localEnv(),
    });
    if (res.exitCode !== 0) {
      throw new Error(`Read remote log failed on ${this.config.name}: ${res.stderr.trim()}`);
    }
    return parseRemoteLogSliceBytes(res.stdout, marker, offset);
  }

  async killDetached(pid: number): Promise<void> {
    if (pid <= 1) return;
    await this.runRemote(
      `kill -TERM -${pid} 2>/dev/null || kill -TERM ${pid} 2>/dev/null || true; for i in 1 2 3 4 5 6; do (kill -0 -${pid} 2>/dev/null || kill -0 ${pid} 2>/dev/null) || exit 0; sleep 0.1; done; kill -KILL -${pid} 2>/dev/null || kill -KILL ${pid} 2>/dev/null || true`,
      { timeoutMs: 8_000 },
    );
  }

  async ensureWorktree(
    repoPath: string,
    laneName: string,
    baseRef = "HEAD",
  ): Promise<{ path: string; branch: string; created: boolean }> {
    const lane = validateLaneName(laneName);
    const ref = validateBaseRef(baseRef);
    const repo = resolveTargetPath(this.config, repoPath);
    const branch = `vps-mcp/${lane}`;
    const script = [
      `wt="$HOME/.vps-mcp/worktrees/${repoWorktreeSlug(repo)}--${lane}"`,
      `mkdir -p "$HOME/.vps-mcp/worktrees"`,
      `if [ -e "$wt/.git" ]; then echo "CREATED=0"; echo "PATH=$wt"; exit 0; fi`,
      `git -C ${shellPathExpr(repo)} worktree add -B ${shellQuote(branch)} -- "$wt" ${shellQuote(ref)} >&2`,
      `echo "CREATED=1"; echo "PATH=$wt"`,
    ].join(" && ");
    const res = await this.runRemote(script, { timeoutMs: 15_000 });
    if (res.exitCode !== 0) {
      throw new Error(`Remote worktree failed on ${this.config.name}: ${res.stderr || res.stdout}`);
    }
    const created = res.stdout.includes("CREATED=1");
    const wtPath = res.stdout.match(/^PATH=(.+)$/m)?.[1]?.trim() ?? "";
    return { path: wtPath, branch, created };
  }

  async removeWorktree(repoPath: string, laneName: string): Promise<{ removed: boolean }> {
    const lane = validateLaneName(laneName);
    const repo = resolveTargetPath(this.config, repoPath);
    const script = [
      `wt="$HOME/.vps-mcp/worktrees/${repoWorktreeSlug(repo)}--${lane}"`,
      `if [ ! -e "$wt" ]; then git -C ${shellPathExpr(repo)} worktree prune >/dev/null 2>&1 || true; echo "REMOVED=0"; exit 0; fi`,
      `git -C ${shellPathExpr(repo)} worktree remove --force -- "$wt" && git -C ${shellPathExpr(repo)} worktree prune && echo "REMOVED=1"`,
    ].join(" && ");
    const res = await this.runRemote(script, { timeoutMs: 15_000 });
    if (res.exitCode !== 0) {
      throw new Error(`Remote worktree remove failed on ${this.config.name}: ${res.stderr || res.stdout}`);
    }
    return { removed: res.stdout.includes("REMOVED=1") };
  }
}

export class TransportRegistry {
  private readonly transports = new Map<string, TargetTransport>();

  constructor(appConfig: AppConfig) {
    for (const [name, targetCfg] of appConfig.targets) {
      this.transports.set(
        name,
        targetCfg.kind === "local"
          ? new LocalTransport(targetCfg, appConfig)
          : new SshTransport(targetCfg, appConfig),
      );
    }
  }

  get(name = "local"): TargetTransport {
    const t = this.transports.get(name);
    if (!t) {
      const valid = Array.from(this.transports.keys()).join(", ");
      throw new Error(`Unknown target "${name}". Configured targets: [${valid}]`);
    }
    return t;
  }

  names(): string[] {
    return Array.from(this.transports.keys());
  }

  async listProbes(): Promise<TargetProbe[]> {
    return Promise.all(Array.from(this.transports.values()).map((t) => t.probe()));
  }
}
