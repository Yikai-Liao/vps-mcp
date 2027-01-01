import { link, open, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { contentHash, str, writeAtomicBytes, type Params } from "./agent-fs.ts";

// Hash the wire input, not the inherited environment, current worktree or wrapper path.
export function jobRequest(root: string, m: Params) {
  if (m.requestId === undefined) return;
  const requestId = str(m, "requestId");
  if (!requestId.trim()) throw new Error("requestId must be a non-empty string");
  const path = join(root, ".request-" + contentHash(JSON.stringify(requestId)));
  const digest = contentHash(JSON.stringify(m, (_, v) => {
    if (!v || typeof v !== "object" || Array.isArray(v)) return v;
    return Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]]));
  }));

  async function lookup(compareInput = true): Promise<string | undefined> {
    let raw: string;
    try { raw = await readFile(path, "utf8"); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw e;
    }
    const row = JSON.parse(raw);
    if (compareInput && row.digest !== digest) {
      throw new Error("requestId conflict: different job input");
    }
    if (!row.id || typeof row.id !== "string") throw new Error("invalid job request receipt");
    return row.id;
  }

  // Publish a complete, synced receipt without replacing another agent's claim.
  // Never revoke it: a missing meta.json is not proof that spawn did not run.
  async function claim(id: string): Promise<string | undefined> {
    const temp = path + "." + crypto.randomUUID();
    await writeAtomicBytes(temp, JSON.stringify({ id, digest }), 0o600);
    try {
      await link(temp, path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const other = await lookup();
      if (!other) throw new Error("requestId outcome unknown: receipt disappeared");
      return other;
    } finally { await unlink(temp); }
    const dir = await open(root, "r");
    try { await dir.sync(); }
    finally { await dir.close(); }
  }
  return { lookup, claim };
}
