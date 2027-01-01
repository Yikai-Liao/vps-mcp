import { constants, existsSync } from "node:fs";
import { chmod, mkdir, open, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { asRecord, contentHash, handleFilesystem } from "./agent-fs.ts";
import { handleJobs, setJobsDir } from "./agent-jobs.ts";
import { handleWorkspace } from "./workspace.ts";
import { handleNetRpc } from "./agent-net.ts";
export interface RpcEnvelope {
  jsonrpc: "2.0"; id?: number; method?: string; params?: unknown;
  result?: unknown; error?: { code: number; message: string };
}
export interface UplinkSpec { lane: string; proxy: string; ws: string; }
const FS_METHODS = new Set([
  "fs.read", "fs.image", "fs.write", "fs.edit", "fs.grep",
  "fs.find", "fs.agents", "fs.skills", "fs.skill", "git.worktree",
]);
const JOB_METHODS = new Set([
  "job.submit", "job.lookup", "job.summary",
  "proc.exec", "job.spawn", "job.list", "job.status", "job.logs", "job.wait", "job.cancel",
]);
const NET_METHODS = new Set([
  "net.status", "net.proxies", "net.switch", "net.probe", "net.mode", "net.applyYaml",
]);
export async function dispatchAgentRpc(method: string, rawParams: unknown): Promise<unknown> {
  if (method === "sys.probe") return { ok: true };
  const params = asRecord(rawParams);
  if (method.startsWith("workspace.")) return handleWorkspace(method, params);
  if (FS_METHODS.has(method)) return handleFilesystem(method, params);
  if (JOB_METHODS.has(method)) return handleJobs(method, params);
  if (NET_METHODS.has(method)) return handleNetRpc(method, params);
  throw new Error("method not found");
}
export async function executeFrame(raw: string): Promise<string | null> {
  let req: RpcEnvelope;
  try { req = JSON.parse(raw) as RpcEnvelope; } catch { return null; }
  if (!req || typeof req.method !== "string") return null;
  const res: RpcEnvelope = { jsonrpc: "2.0", id: req.id };
  try { res.result = await dispatchAgentRpc(req.method, req.params); }
  catch (e) { res.error = { code: -32000, message: e instanceof Error ? e.message : String(e) }; }
  return JSON.stringify(res);
}
export async function serveUnixSocket(
  socketPath: string, signal?: AbortSignal,
): Promise<Bun.SocketListener<{ buffer: string }>> {
  const parent = dirname(socketPath), base = basename(socketPath);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const dirFh = existsSync("/proc/self/fd")
    ? await open(parent, constants.O_RDONLY | constants.O_DIRECTORY).catch(() => null) : null;
  try {
    const root = dirFh ? `/proc/self/fd/${dirFh.fd}` : parent;
    const stageDir = join(root, ".s" + process.pid), tmpSock = join(stageDir, "s");
    const dstSock = join(root, base);
    if (Buffer.byteLength(tmpSock) >= 104 || Buffer.byteLength(dstSock) >= 104) {
      throw new RangeError(`Unix socket path exceeds sun_path limit: ${socketPath}`);
    }
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    await mkdir(stageDir, { mode: 0o700 });
    const listener = Bun.listen<{ buffer: string; decoder: TextDecoder }>({
      unix: tmpSock,
      socket: {
        open(sock) { sock.data = { buffer: "", decoder: new TextDecoder() }; },
        data(sock, chunk) {
          sock.data.buffer += sock.data.decoder.decode(chunk, { stream: true });
          const lines = sock.data.buffer.split("\n");
          sock.data.buffer = lines.pop() ?? "";
          for (const line of lines) if (line.trim()) {
            void executeFrame(line.trim()).then((r) => {
              if (r) try { sock.write(r + "\n"); } catch {}
            });
          }
        },
        error() {},
      },
    });
    await chmod(tmpSock, 0o600).catch(() => {});
    await rename(tmpSock, dstSock);
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    signal?.addEventListener("abort", () => {
      listener.stop(true); void rm(socketPath, { force: true }).catch(() => {});
    }, { once: true });
    return listener;
  } finally {
    await dirFh?.close().catch(() => {});
  }
}
export function serveHttpRpc(
  listenSpecs: string, expectedToken: string, signal?: AbortSignal,
): Array<ReturnType<typeof Bun.serve>> {
  if (!expectedToken) throw new Error("NODE_TOKEN or --token required for --rpc-listen");
  const expectedHash = contentHash(expectedToken);
  const servers = listenSpecs.split(",").map((s) => s.trim()).filter(Boolean).map((item) => {
    const colon = item.lastIndexOf(":");
    return Bun.serve({
      hostname: colon > 0 ? item.slice(0, colon) : "127.0.0.1",
      port: Number(colon > 0 ? item.slice(colon + 1) : item),
      fetch: async (req) => {
        const url = new URL(req.url);
        if (req.method === "GET" && url.pathname === "/health") return Response.json({ ok: true });
        if (req.method !== "POST" || url.pathname !== "/rpc") {
          return new Response("Not found", { status: 404 });
        }
        const rawTok = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
        if (!rawTok || contentHash(rawTok) !== expectedHash) {
          return new Response("Unauthorized", { status: 401 });
        }
        const reply = await executeFrame(await req.text());
        return new Response(reply ?? '{"jsonrpc":"2.0","error":{"code":-32600,"message":"bad"}}', {
          status: reply ? 200 : 400, headers: { "content-type": "application/json" },
        });
      },
    });
  });
  const stopAll = (): void => { for (const s of servers) s.stop(true); };
  signal?.addEventListener("abort", stopAll, { once: true });
  return servers;
}
export function parseUplinks(raw: string, hub: string, proxy: string): UplinkSpec[] {
  const lanes: UplinkSpec[] = [];
  for (const item of raw.split(",")) {
    const t = item.trim(), eq = t.indexOf("=");
    if (eq <= 0) continue;
    const lane = t.slice(0, eq), rest = t.slice(eq + 1), at = rest.indexOf("@");
    const ws = at >= 0 ? rest.slice(at + 1) : hub;
    if (ws) lanes.push({ lane, proxy: at >= 0 ? rest.slice(0, at) : rest, ws });
  }
  if (!lanes.length && hub) lanes.push({ lane: "default", proxy, ws: hub });
  return lanes;
}
function waitAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = (): void => { clearTimeout(timer); resolve(false); };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort); resolve(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
export async function runEdgeLane(
  signal: AbortSignal, lane: UplinkSpec, node: string, token: string,
): Promise<void> {
  const BunWs = WebSocket as unknown as new (
    url: string, opts: Bun.WebSocketOptions & { proxy?: string },
  ) => WebSocket & { ping?: () => void };
  let backoffMs = 1000;
  while (!signal.aborted) {
    const inFlight = new Set<Promise<void>>();
    const connected = await new Promise<boolean>((resolve) => {
      let opened = false, settled = false, awaitingPong = false;
      let pingT: ReturnType<typeof setInterval> | undefined;
      let pongT: ReturnType<typeof setTimeout> | undefined;
      const proxyUrl = lane.proxy || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || "";
      let ws: WebSocket & { ping?: () => void };
      const done = (wasOpen: boolean): void => {
        if (settled) return;
        settled = true; clearTimeout(dialT);
        if (pingT) clearInterval(pingT);
        if (pongT) clearTimeout(pongT);
        signal.removeEventListener("abort", onAbort);
        try { ws?.close(); } catch {}
        resolve(wasOpen);
      };
      const onAbort = (): void => done(opened), dialT = setTimeout(() => done(false), 15000);
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        ws = new BunWs(lane.ws, {
          headers: {
            Authorization: "Bearer " + token, "X-Fleet-Node": node, "X-Fleet-Lane": lane.lane,
          },
          ...(proxyUrl ? { proxy: proxyUrl } : {}),
        });
      } catch { done(false); return; }
      ws.addEventListener("open", () => {
        clearTimeout(dialT); opened = true;
        pingT = setInterval(() => {
          if (ws.readyState !== WebSocket.OPEN) return;
          if (awaitingPong) { done(true); return; }
          awaitingPong = true;
          try { ws.ping?.(); } catch { done(true); return; }
          pongT = setTimeout(() => { if (awaitingPong) done(true); }, 5000);
        }, 10000);
      });
      (ws as unknown as EventTarget).addEventListener("pong", () => {
        awaitingPong = false; if (pongT) clearTimeout(pongT);
      });
      ws.addEventListener("message", (ev) => {
        awaitingPong = false; if (pongT) clearTimeout(pongT);
        const raw = typeof ev.data === "string"
          ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString("utf8");
        const task = executeFrame(raw).then((reply) => {
          if (reply && ws.readyState === WebSocket.OPEN) try { ws.send(reply); } catch {}
        });
        inFlight.add(task); void task.finally(() => inFlight.delete(task));
      });
      ws.addEventListener("error", () => {});
      ws.addEventListener("close", () => done(opened));
    });
    await Promise.allSettled([...inFlight]);
    if (signal.aborted) return;
    backoffMs = connected ? 1000 : backoffMs;
    if (!(await waitAbortable(backoffMs, signal))) return;
    backoffMs = Math.min(15000, backoffMs * 2);
  }
}
export async function runEdgeUplinks(
  signal: AbortSignal, hubUrl: string, node: string, token: string,
  rawUplinks = process.env.FLEET_UPLINKS ?? "",
): Promise<void> {
  const proxy = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || "";
  await Promise.all(parseUplinks(rawUplinks, hubUrl, proxy)
    .map((l) => runEdgeLane(signal, l, node, token)));
}
async function acquireLock(lockPath: string): Promise<boolean> {
  for (let i = 0; i < 2; i++) {
    try {
      const fh = await open(lockPath, "wx", 0o600);
      await fh.writeFile(String(process.pid)); await fh.close(); return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") return false;
      const pid = Number((await Bun.file(lockPath).text().catch(() => "")).trim());
      if (Number.isInteger(pid) && pid > 0) {
        try { process.kill(pid, 0); return false; }
        catch (e) { if ((e as NodeJS.ErrnoException)?.code === "EPERM") return false; }
      }
      await rm(lockPath, { force: true }).catch(() => {});
    }
  }
  return false;
}
async function runSupervise(lockPath: string, childArgs: string[]): Promise<void> {
  if (!(await acquireLock(lockPath))) return;
  const clean = (): void => { void rm(lockPath, { force: true }).finally(() => process.exit(0)); };
  process.once("SIGINT", clean); process.once("SIGTERM", clean);
  const isBun = process.execPath.endsWith("/bun") || process.execPath.endsWith("\\bun.exe");
  const selfArgs = isBun
    ? [process.execPath, import.meta.path, ...childArgs] : [process.execPath, ...childArgs];
  let delayMs = 1000;
  while (true) {
    const code = await Bun.spawn(selfArgs, {
      stdin: "ignore", stdout: "inherit", stderr: "inherit",
    }).exited;
    delayMs = code === 0 ? 1000 : Math.min(30000, delayMs * 2);
    await Bun.sleep(delayMs);
  }
}
function parseCliFlags(argv: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) continue;
    const s = arg.slice(2), eq = s.indexOf("=");
    if (eq >= 0) out[s.slice(0, eq)] = s.slice(eq + 1);
    else if (s === "supervise") out.supervise = true;
    else if (i + 1 < argv.length) out[s] = argv[++i]!;
  }
  return out;
}
async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2), flags = parseCliFlags(rawArgs);
  const strFlag = (k: string): string => typeof flags[k] === "string" ? (flags[k] as string) : "";
  const envFile = strFlag("env-file");
  let jobsDir = strFlag("jobs-dir");
  if (envFile) {
    if (!jobsDir) jobsDir = join(dirname(envFile), "jobs");
    for (const line of (await Bun.file(envFile).text().catch(() => "")).split("\n")) {
      const idx = line.indexOf("=");
      if (idx > 0) {
        const k = line.slice(0, idx).trim();
        if (k && !process.env[k]) process.env[k] = line.slice(idx + 1);
      }
    }
  }
  setJobsDir(jobsDir || "./jobs");
  if (flags.supervise === true) {
    const cfgDir = envFile ? dirname(envFile)
      : join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "vps-fleet");
    await mkdir(cfgDir, { recursive: true, mode: 0o700 });
    await runSupervise(join(cfgDir, "agent.lock"),
      rawArgs.filter((a) => a !== "--supervise" && !a.startsWith("--supervise=")));
    return;
  }
  const hub = strFlag("hub") || process.env.FLEET_HUB_WS || "";
  const sock = strFlag("socket") || process.env.VPS_AGENT_SOCKET || "";
  const rpcListen = strFlag("rpc-listen") || process.env.VPS_AGENT_RPC_LISTEN || "";
  const node = strFlag("node") || process.env.NODE_ID || "";
  const tok = strFlag("token") || process.env.NODE_TOKEN || "";
  const uplinks = process.env.FLEET_UPLINKS || "";
  if (!hub && !uplinks && !sock && !rpcListen) {
    console.error("--socket, --rpc-listen, or --hub required"); process.exit(2);
  }
  const ac = new AbortController(), stop = (): void => ac.abort();
  process.once("SIGINT", stop); process.once("SIGTERM", stop);
  const waitStop = () => new Promise<void>((r) => ac.signal.addEventListener("abort", () => r()));
  const tasks: Promise<unknown>[] = [];
  if (sock) { await serveUnixSocket(sock, ac.signal); tasks.push(waitStop()); }
  if (rpcListen) { serveHttpRpc(rpcListen, tok, ac.signal); tasks.push(waitStop()); }
  if (hub || uplinks) tasks.push(runEdgeUplinks(ac.signal, hub, node, tok, uplinks));
  await Promise.all(tasks);
}
if (import.meta.main) void main();
