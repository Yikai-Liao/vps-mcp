import { mkdir, open, realpath, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
export type Params = Record<string, unknown>;
export const asRecord = (v: unknown): Params =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Params) : {};
export const str = (m: Params, k: string): string =>
  typeof m[k] === "string" ? (m[k] as string) : "";
export const num = (v: unknown, d: number): number =>
  typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : d;
export const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));
export const contentHash = (b: Uint8Array | string): string =>
  new Bun.CryptoHasher("sha256").update(b).digest("hex");
export const defaultCwd = (cwd: string): string =>
  cwd || process.env.VPS_DEFAULT_CWD?.trim() || homedir() || ".";
export const rootPath = (m: Params, key: string): string => {
  const raw = str(m, key);
  return resolve(isAbsolute(raw) ? raw : join(defaultCwd(str(m, "cwd")), raw));
};
export async function execOut(
  argv: string[], opts: { cwd?: string; timeoutMs?: number } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const proc = Bun.spawn(argv, {
      cwd: opts.cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const timer = opts.timeoutMs ? setTimeout(() => proc.kill("SIGKILL"), opts.timeoutMs) : null;
    const [code, stdout, stderr] = await Promise.all([
      proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text(),
    ]);
    if (timer) clearTimeout(timer);
    return { code, stdout, stderr };
  } catch (e) { return { code: -1, stdout: "", stderr: String(e) }; }
}
const pathTails = new Map<string, Promise<void>>();
async function withPathLock<T>(targetPath: string, fn: () => Promise<T>): Promise<T> {
  const key = await realpath(targetPath).catch(() => resolve(targetPath));
  const prev = pathTails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const tail = prev.then(() => new Promise<void>((r) => { release = r; }));
  pathTails.set(key, tail); await prev;
  try { return await fn(); }
  finally { release(); if (pathTails.get(key) === tail) pathTails.delete(key); }
}
function assertExpectedSha(m: Params, currentBytes: Uint8Array): void {
  const expected = str(m, "expectedSha256");
  if (!expected) return;
  const actual = contentHash(currentBytes);
  if (expected.toLowerCase() !== actual.toLowerCase()) {
    throw new Error(`sha256 conflict: expected ${expected}, current ${actual}`);
  }
}
export async function writeAtomicBytes(
  targetPath: string, data: Uint8Array | string, mode = 0o644, prefix = ".tmp",
): Promise<void> {
  const dir = dirname(targetPath), rand = Math.random().toString(36).slice(2);
  await mkdir(dir, { recursive: true });
  const tempPath = join(dir, `${prefix}-${process.pid}-${Date.now()}-${rand}`);
  const fh = await open(tempPath, "w", mode);
  try { await fh.writeFile(data); await fh.chmod(mode); await fh.sync(); }
  finally { await fh.close(); }
  try { await rename(tempPath, targetPath); }
  catch (err) { await rm(tempPath, { force: true }).catch(() => {}); throw err; }
}
function detectImageMime(b: Uint8Array): string {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 &&
    b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return "image/png";
  if (b.length >= 4 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) {
    return "image/gif";
  }
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
    b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  return "";
}
async function runRg(args: string[], cwd: string): Promise<string> {
  const { code, stdout, stderr } = await execOut(["rg", ...args], { cwd });
  if (code === 1) return "";
  if (code !== 0) throw new Error(stderr.trim() ? `rg: ${stderr.trim()}` : `rg exited ${code}`);
  return stdout;
}
export async function gitWorktree(rawRepo: string, lane: string, baseRef: string, action: string) {
  const repo = resolve(rawRepo);
  if (!lane) throw new Error("lane required");
  const wtPath = join(dirname(repo), `${basename(repo)}-wt`, lane);
  if (action === "remove") {
    const r = await execOut(["git", "-C", repo, "worktree", "remove", "--force", wtPath]);
    if (r.code !== 0) {
      if (!(await stat(wtPath).then(() => true).catch(() => false))) return { removed: false };
      throw new Error(`git worktree remove: ${(r.stderr || r.stdout).trim()}`);
    }
    return { removed: true };
  }
  const branch = `lane/${lane}`;
  if (await stat(wtPath).then(() => true).catch(() => false)) {
    return { path: wtPath, branch, created: false };
  }
  await mkdir(dirname(wtPath), { recursive: true });
  const r = await execOut(
    ["git", "-C", repo, "worktree", "add", "-b", branch, wtPath, baseRef || "HEAD"],
  );
  if (r.code !== 0) throw new Error(`git worktree add: ${(r.stderr || r.stdout).trim()}`);
  return { path: wtPath, branch, created: true };
}
const skillRoots = (cwd: string): string[] => [
  join(cwd, ".agents", "skills"), join(homedir(), ".agents", "skills"),
];
function parseFrontmatter(text: string): { name: string; description: string } {
  let name = "", description = "";
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("name:")) name = line.slice(5).trim();
    if (line.startsWith("description:")) description = line.slice(12).trim();
  }
  return { name, description };
}
async function listSkills(cwd: string): Promise<unknown[]> {
  const out: Array<Record<string, string>> = [], seen = new Set<string>();
  const scanner = new Bun.Glob("**/SKILL.md");
  for (const base of skillRoots(cwd)) {
    if (!(await stat(base).then((s) => s.isDirectory()).catch(() => false))) continue;
    for (const file of [...scanner.scanSync({ cwd: base, absolute: true })].sort()) {
      if (seen.has(file)) continue;
      seen.add(file);
      const content = await Bun.file(file).text().catch(() => null);
      if (content === null) continue;
      const meta = parseFrontmatter(content);
      out.push({
        name: meta.name, description: meta.description, dir: dirname(file), skillFile: file,
      });
    }
  }
  return out;
}
async function readSkill(m: Params, cwd: string): Promise<unknown> {
  const want = str(m, "name"), rel = str(m, "relPath"), scanner = new Bun.Glob("**/*");
  for (const base of skillRoots(cwd)) {
    if (!(await stat(base).then((s) => s.isDirectory()).catch(() => false))) continue;
    if (rel) {
      const cand = resolve(base, rel);
      if ((cand === base || cand.startsWith(base + "/")) &&
        (await stat(cand).then((s) => s.isFile()).catch(() => false))) {
        const content = await Bun.file(cand).text();
        return { target: cwd, name: want || parseFrontmatter(content).name,
          dir: dirname(cand), path: cand, content };
      }
      continue;
    }
    const found = [...scanner.scanSync({ cwd: base, absolute: true, onlyFiles: true })].sort();
    for (const file of found) {
      if (basename(file) !== "SKILL.md") continue;
      const content = await Bun.file(file).text().catch(() => null);
      if (content !== null && parseFrontmatter(content).name === want) {
        return { target: cwd, name: want, dir: dirname(file), path: file, content };
      }
    }
  }
  throw new Error(`skill not found: ${want}`);
}
async function readAgents(cwd: string): Promise<unknown> {
  const files: Array<{ path: string; content: string }> = [];
  for (let dir = cwd; ; ) {
    const p = join(dir, "AGENTS.md");
    const content = (await Bun.file(p).exists())
      ? await Bun.file(p).text().catch(() => null) : null;
    if (content !== null) files.push({ path: p, content });
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return {
    target: cwd, cwd, runtime: "vps-mcp",
    harnessNote: "Rules supplied by the host; local CLI-only instructions may not apply.",
    files: files.reverse(),
  };
}
export async function handleFilesystem(method: string, m: Params): Promise<unknown> {
  const targetPath = rootPath(m, "path");
  switch (method) {
    case "fs.write":
      return withPathLock(targetPath, async () => {
        const old = await Bun.file(targetPath).bytes().catch((e: NodeJS.ErrnoException) => {
          if (e?.code === "ENOENT") return new Uint8Array(0);
          throw e;
        });
        assertExpectedSha(m, old);
        const encoded = new TextEncoder().encode(str(m, "content"));
        const mode = await stat(targetPath).then((s) => s.mode & 0o777).catch(() => 0o644);
        await writeAtomicBytes(targetPath, encoded, mode, ".write");
        return { path: targetPath, bytes: encoded.byteLength, sha256: contentHash(encoded) };
      });
    case "fs.read":
    case "fs.image": {
      const info = await stat(targetPath);
      if (info.size > 5 * 1024 * 1024) throw new Error("file too large");
      const bytes = await Bun.file(targetPath).bytes();
      if (method === "fs.image") {
        const mimeType = detectImageMime(bytes);
        if (!mimeType) throw new Error("unsupported image");
        return { path: targetPath, mimeType, bytes: bytes.byteLength,
          dataBase64: Buffer.from(bytes).toString("base64") };
      }
      const lines = new TextDecoder().decode(bytes).split("\n");
      const off = clamp(num(m.offset, 1), 1, lines.length);
      const maxEnd = Math.min(lines.length, off + clamp(num(m.limit, 500), 1, 2000) - 1);
      const selected: string[] = []; let size = 0;
      for (let i = off - 1; i < maxEnd; i++) {
        const lb = Buffer.byteLength(lines[i]!) + (selected.length > 0 ? 1 : 0);
        if (size + lb > 50000) {
          if (!selected.length) {
            throw new Error(`line ${off} exceeds 50000 bytes; use exec for byte-range access`);
          }
          break;
        }
        selected.push(lines[i]!); size += lb;
      }
      const toLine = off + selected.length - 1;
      return { path: targetPath, content: selected.join("\n"), sha256: contentHash(bytes),
        totalLines: lines.length, fromLine: off, toLine, truncated: toLine < lines.length };
    }
    case "fs.edit":
      return withPathLock(targetPath, async () => {
        const bytes = await Bun.file(targetPath).bytes();
        const edits = (Array.isArray(m.edits) ? m.edits : []).map((x) => {
          const r = asRecord(x); return { oldText: str(r, "oldText"), newText: str(r, "newText") };
        });
        let s = new TextDecoder().decode(bytes);
        for (let i = 0; i < edits.length; i++) {
          const e = edits[i]!, parts = e.oldText ? s.split(e.oldText) : [];
          if (!e.oldText || parts.length !== 2) throw new Error("oldText must match exactly once");
          for (const later of edits.slice(i + 1)) {
            if (e.oldText.includes(later.oldText) || later.oldText.includes(e.oldText)) {
              throw new Error("edits overlap");
            }
          }
          s = parts[0]! + e.newText + parts[1]!;
        }
        assertExpectedSha(m, bytes);
        const mode = await stat(targetPath).then((st) => st.mode & 0o777).catch(() => 0o644);
        const encoded = new TextEncoder().encode(s);
        await writeAtomicBytes(targetPath, encoded, mode, ".edit");
        return { path: targetPath, editsApplied: edits.length, sha256: contentHash(encoded) };
      });
    case "fs.grep": {
      const args = ["--no-heading", "--line-number", "--color", "never"];
      if (str(m, "glob")) args.push("--glob", str(m, "glob"));
      if (num(m.limit, 0) > 0) args.push("--max-count", String(num(m.limit, 0)));
      const explicitPath = str(m, "path");
      args.push("-e", str(m, "pattern"), "--", explicitPath || ".");
      const out = await runRg(args, rootPath(m, "cwd"));
      if (!out) return "";
      let lines = out.replace(/\n$/, "").split("\n");
      const truncated = lines.length > 100;
      if (truncated) lines = lines.slice(0, 100);
      lines = lines.map((raw) => {
        const l = !explicitPath && raw.startsWith("./") ? raw.slice(2) : raw;
        const c = Array.from(l);
        return c.length > 300 ? c.slice(0, 300).join("") + "… [line truncated]" : l;
      });
      if (truncated) lines.push("[TRUNCATED: more than 100 matching lines; narrow the search]");
      return lines.join("\n");
    }
    case "fs.find": {
      const base = str(m, "path") ? targetPath : rootPath(m, "cwd");
      const args = ["--files", "--glob", "!.git", "--glob", "!.git/**"];
      if (m.includeHidden === true) args.push("--hidden");
      if (m.respectGitignore === false) args.push("--no-ignore");
      const glob = str(m, "glob") || "**", matcher = new Bun.Glob(glob);
      const hasLimit = m.limit !== undefined, limit = hasLimit ? num(m.limit, 0) : 200;
      if (hasLimit && limit < 0) {
        throw new TypeError("target.find: limit must be a non-negative integer");
      }
      if (hasLimit && limit === 0) return [];
      const out = await runRg(args, base);
      if (!out) return [];
      const hasSlash = glob.includes("/"), matches: string[] = []; let total = 0;
      for (const name of out.replace(/\n$/, "").split("\n")) {
        if (!name || !matcher.match(hasSlash ? name : basename(name))) continue;
        total++;
        if (hasLimit) { matches.push(name); if (matches.length >= limit) break; }
        else if (total <= 200) matches.push(name);
      }
      if (!hasLimit && total > 200) {
        throw new Error(
          `target.find: ${total} matches exceed default limit 200; specify limit or narrow glob`,
        );
      }
      return matches;
    }
    case "fs.agents": return readAgents(rootPath(m, "cwd"));
    case "fs.skills": return listSkills(rootPath(m, "cwd"));
    case "fs.skill": return readSkill(m, rootPath(m, "cwd"));
    case "git.worktree":
      return gitWorktree(str(m, "repo"), str(m, "lane"), str(m, "baseRef"), str(m, "action"));
    default: throw new Error(`unsupported filesystem method: ${method}`);
  }
}
