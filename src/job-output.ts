import { open } from "node:fs/promises";
import { clamp, num, type Params } from "./agent-fs.ts";

const WINDOW = 65536;
const FILTERS = ["tail", "pytest", "cargo-test", "grep", "git-log"];

const OMIT = "\n[… job.logs …]\n";
const OMIT_BYTES = Buffer.byteLength(OMIT);

export async function readLog(path: string, offset?: number, limit = WINDOW, sample = false) {
  const file = await open(path, "r");
  try {
    const totalBytes = (await file.stat()).size;
    async function read(start: number, size: number) {
      // Resolve the next UTF-8 boundary. If the first character cannot fit, return it
      // whole (at most three extra bytes) so a caller using nextOffset always advances.
      const buf = Buffer.alloc(Math.min(size + 4, totalBytes - start));
      const { bytesRead } = await file.read(buf, 0, buf.length, start);
      let end = Math.min(size, bytesRead);
      const continuation = (i: number) => i < bytesRead && (buf[i]! & 0xc0) === 0x80;
      while (end && continuation(end)) end--;
      if (!end && bytesRead) {
        end = 1;
        while (end < 4 && continuation(end)) end++;
      }
      return { text: buf.toString("utf8", 0, end), end: start + end };
    }
    if (sample && totalBytes > 2 * WINDOW) {
      const head = await read(0, WINDOW);
      const tail = await read(totalBytes - WINDOW, WINDOW);
      return { text: head.text + OMIT + tail.text, totalBytes, nextOffset: head.end };
    }
    const start = clamp(offset ?? totalBytes - limit, 0, totalBytes);
    const { text, end } = await read(start, limit);
    return { text, totalBytes, nextOffset: end === totalBytes ? -1 : end };
  } finally { await file.close(); }
}

async function project(filter: string, input: string) {
  const path = process.env.PATH?.split(":").filter(p => p.startsWith("/")).join(":");
  const bin = path && Bun.which("rtk", { PATH: path });
  if (!bin) throw new Error("rtk unavailable");
  // No job cwd, project plugins, user config, database, or telemetry.
  const proc = Bun.spawn([bin, "pipe", "-f", filter], {
    cwd: "/", stdin: Buffer.from(input), stdout: "pipe", stderr: "ignore",
    timeout: 2000, killSignal: "SIGKILL", maxBuffer: WINDOW * 4,
    env: {
      HOME: "/dev/null", TMPDIR: process.env.TMPDIR || "/dev/null",
      RTK_TELEMETRY_DISABLED: "1", RTK_NO_TELEMETRY: "1", RTK_TEE: "0",
    },
  });
  const [code, text] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
  if (code || (!text && input)) throw new Error("rtk pipe failed");
  return text;
}

function excerpt(bytes: Buffer, limit: number, tailOnly: boolean) {
  function slice(start: number, end = bytes.length) {
    while (start < end && (bytes[start]! & 0xc0) === 0x80) start++;
    while (end > start && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
    return bytes.toString("utf8", start, end);
  }
  if (bytes.length <= limit) return bytes.toString();
  if (tailOnly || limit < 64) return slice(bytes.length - limit);
  const head = Math.floor(limit / 4);
  let rest = limit - head - OMIT_BYTES;
  let result = slice(0, head) + OMIT;
  const text = bytes.toString();
  const hit = text.search(/\b(error|failed|fatal)\b/i);
  if (hit >= 0 && rest >= 64) {
    const pos = Buffer.byteLength(text.slice(0, hit));
    if (pos >= head && pos < bytes.length - rest) {
      const size = Math.floor((rest - OMIT_BYTES) / 2);
      const start = Math.max(head, pos - Math.floor(size / 3));
      result += slice(start, start + size) + OMIT;
      rest -= size + OMIT_BYTES;
    }
  }
  return result + slice(bytes.length - rest);
}

export async function jobOutput(path: string, m: Params, summary: boolean) {
  const id = m.id;
  const limit = clamp(num(m.limit, summary ? 4096 : WINDOW), 1, WINDOW);
  if (!summary) return { id, ...await readLog(path, num(m.offset, 0), limit) };

  const filter = m.filter === undefined ? "tail" : m.filter;
  if (typeof filter !== "string" || !FILTERS.includes(filter)) {
    throw new Error("invalid job.summary filter");
  }
  const { text: raw, totalBytes } = await readLog(path, 0, 2 * WINDOW, true);
  let output = raw;
  let fallback: string | undefined;
  if (filter !== "tail") {
    try { output = await project(filter, raw); }
    catch (e) { fallback = e instanceof Error ? e.message : "rtk unavailable"; }
  }
  const bytes = Buffer.from(output);
  const truncated = totalBytes > 2 * WINDOW || bytes.length > limit;
  return {
    id, text: excerpt(bytes, limit, m.filter === "tail" || !!fallback),
    totalBytes, filter, truncated, lossy: truncated || (filter !== "tail" && !fallback),
    appliedFilter: fallback ? "tail" : m.filter ?? "context", ...(fallback ? { fallback } : {}),
  };
}
