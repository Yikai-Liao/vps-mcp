import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeEqual, sha256Hex, type AppConfig, type PeerConfig } from "./config.ts";
import type { NodeManifest, RpcRequest, RpcResponse } from "./types.ts";
type LocalSocket = Bun.Socket<undefined>;
type PeerData = { nodeId: string; laneId: string };
type PeerLane = {
  ws: Bun.ServerWebSocket<PeerData>; laneId: string;
  lastPongAt: number; rttMs: number; pingSentAt: number;
};
type DirectSpec = PeerConfig & { endpoints: string[] };
type UnixState = {
  socket?: LocalSocket; connecting?: Promise<LocalSocket>; ssh?: Bun.Subprocess;
};
const READ_ONLY_RPC = new Set([
  "job.lookup", "job.summary",
  "fs.read", "fs.image", "fs.grep", "fs.find", "fs.agents", "fs.skills", "fs.skill",
  "job.list", "job.status", "job.logs", "job.wait", "sys.probe", "net.status", "net.proxies",
]);
export class RpcHub {
  private readonly peers = new Map<string, Map<string, PeerLane>>();
  private readonly pending = new Map<number, {
    resolve: (value: unknown) => void; reject: (error: Error) => void;
    connKey: unknown;
  }>();
  private readonly unixConns = new Map<string, UnixState>();
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private closed = false;
  private nextId = 1;
  private readonly laneWaiters = new Map<string, Set<() => void>>();
  readonly websocket: Bun.WebSocketHandler<PeerData> = {
    idleTimeout: 120,
    open: (ws) => {
      let lanes = this.peers.get(ws.data.nodeId);
      if (!lanes) this.peers.set(ws.data.nodeId, (lanes = new Map()));
      lanes.get(ws.data.laneId)?.ws.close();
      lanes.set(ws.data.laneId, {
        ws, laneId: ws.data.laneId, lastPongAt: Date.now(), rttMs: Infinity, pingSentAt: 0,
      });
      for (const wake of this.laneWaiters.get(ws.data.nodeId) ?? []) wake();
    },
    pong: (ws) => {
      const lane = this.peers.get(ws.data.nodeId)?.get(ws.data.laneId);
      if (lane && lane.ws === ws && lane.pingSentAt) {
        lane.rttMs = Date.now() - lane.pingSentAt;
        lane.lastPongAt = Date.now(); lane.pingSentAt = 0;
      }
    },
    close: (ws) => {
      const lanes = this.peers.get(ws.data.nodeId);
      if (lanes?.get(ws.data.laneId)?.ws === ws) {
        lanes.delete(ws.data.laneId); if (!lanes.size) this.peers.delete(ws.data.nodeId);
      }
      this.rejectPending(new Error("WebSocket lane closed"), ws);
    },
    message: (ws, raw) => {
      for (const line of String(raw).split("\n")) if (line.trim()) this.resolveResponse(line, ws);
    },
  };
  constructor(private readonly config: AppConfig, private readonly graceMs = 4000) {
    this.pingTimer = setInterval(() => {
      for (const lanes of this.peers.values()) for (const lane of lanes.values()) {
        lane.pingSentAt = Date.now(); try { lane.ws.ping(); } catch {}
      }
    }, 25000);
    this.pingTimer.unref?.();
  }
  listManifests(): NodeManifest[] {
    const dir = join(this.config.dataDir, "nodes");
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter((n) => n.endsWith(".json")).flatMap((name) => {
      try { return [JSON.parse(readFileSync(join(dir, name), "utf8")) as NodeManifest]; }
      catch { return []; }
    });
  }
  private peerSpec(target: string): DirectSpec | null {
    const cfg = (this.config.peers ?? []).find((p) => p.id === target);
    const manifest = this.listManifests().find((m) => m.nodeId === target);
    const endpoints = [...(cfg?.endpoints ?? []), ...(manifest?.rpcEndpoints ?? [])];
    if (!cfg?.localSocket && !endpoints.length && !cfg?.sshHosts?.length) return null;
    return { ...cfg, id: target, endpoints, token: cfg?.token || this.config.adminSecret };
  }
  hasPeerConfig(target: string): boolean { return this.peerSpec(target) !== null; }
  isOnline(target: string): boolean {
    return target === "local"
      ? existsSync(this.config.localAgentSocket) : (this.peers.get(target)?.size ?? 0) > 0;
  }
  async call<T = unknown>(
    target: string, method: string, params?: unknown, timeoutMs = 30000,
  ): Promise<T> {
    if (target === "local") {
      return this.callUnix<T>("local", this.config.localAgentSocket, method, params, timeoutMs);
    }
    const direct = this.peerSpec(target);
    if (direct && (direct.localSocket || direct.endpoints.length || !this.isOnline(target))) {
      try { return await this.callDirectPeer<T>(target, direct, method, params, timeoutMs); }
      catch (err) {
        if (!(this.peers.get(target)?.size) || !READ_ONLY_RPC.has(method)) throw err;
      }
    }
    let lanes = this.peers.get(target);
    if (!lanes?.size && this.graceMs > 0) {
      await new Promise<void>((resolve) => {
        let waiters = this.laneWaiters.get(target);
        if (!waiters) this.laneWaiters.set(target, (waiters = new Set()));
        const wake = (): void => { clearTimeout(timer); waiters?.delete(wake); resolve(); };
        waiters.add(wake); const timer = setTimeout(wake, this.graceMs);
      });
      lanes = this.peers.get(target);
    }
    const readOnly = READ_ONLY_RPC.has(method);
    let remaining = lanes ? [...lanes.values()].sort((a, b) => a.rttMs - b.rttMs) : [];
    while (remaining.length) {
      const lane = remaining.shift()!; let sent = false;
      try {
        return await this.send<T>(method, params, timeoutMs, (req) => {
          lane.ws.send(JSON.stringify(req)); sent = true;
        }, lane.ws);
      } catch (error) {
        if ((!readOnly && sent) || !remaining.length) throw error;
        const live = this.peers.get(target);
        remaining = remaining.filter((c) => live?.get(c.laneId)?.ws === c.ws);
      }
    }
    throw new Error(`Target offline: ${target}`);
  }
  private async callDirectPeer<T>(
    target: string, spec: DirectSpec, method: string, params: unknown, timeoutMs: number,
  ): Promise<T> {
    if (spec.localSocket || !spec.endpoints.length) {
      return this.callUnix<T>(target, spec.localSocket || spec, method, params, timeoutMs);
    }
    let lastErr: unknown;
    for (const ep of spec.endpoints) {
      try {
        const res = await fetch(ep, {
          method: "POST", redirect: READ_ONLY_RPC.has(method) ? "follow" : "error",
          headers: {
            "content-type": "application/json",
            ...(spec.token ? { authorization: `Bearer ${spec.token}` } : {}),
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: this.nextId++, method, params }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) throw new Error(`Peer HTTP ${res.status}`);
        const msg = (await res.json()) as RpcResponse;
        if (msg.error) throw new Error(msg.error.message);
        return msg.result as T;
      } catch (err) {
        lastErr = err; if (!READ_ONLY_RPC.has(method)) break;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(`Peer unreachable: ${target}`);
  }
  private async callUnix<T>(
    key: string, route: string | PeerConfig, method: string, params: unknown, timeoutMs: number,
  ): Promise<T> {
    if (this.closed) throw new Error("RPC hub is closed");
    const st: UnixState = this.unixConns.get(key) ?? {};
    this.unixConns.set(key, st);
    const deadline = Date.now() + timeoutMs;
    if (st.connecting) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("RPC connect timed out")), timeoutMs);
      });
      await Promise.race([st.connecting, timeout]).finally(() => clearTimeout(timer));
    }
    if (!st.socket) {
      st.connecting = this.connectUnix(route, st, deadline);
      try { st.socket = await st.connecting; } finally { st.connecting = undefined; }
    }
    if (this.closed || Date.now() >= deadline) throw new Error("RPC closed or timed out");
    return this.sendUnix<T>(st.socket, method, params, deadline - Date.now());
  }
  private async connectUnix(
    route: string | PeerConfig, st: UnixState, deadline: number,
  ): Promise<LocalSocket> {
    for (const host of typeof route === "string" ? [""] : route.sshHosts ?? []) {
      if (this.closed || Date.now() >= deadline) break;
      let sock: LocalSocket | undefined, ssh: Bun.Subprocess | undefined, dir: string | undefined;
      try {
        let unix: string;
        if (typeof route === "string") unix = route;
        else {
          dir = mkdtempSync(join(tmpdir(), "vps-ssh-"));
          unix = join(dir, "s");
          const client = Bun.which("ssh", { PATH: process.env.PATH });
          if (!client) throw new Error("SSH unavailable");
          st.ssh = ssh = Bun.spawn([
            client, "-N", "-T", "-S", "none", "-o", "BatchMode=yes", "-o", "ConnectTimeout=2",
            "-o", "ForkAfterAuthentication=no", "-o", "PermitLocalCommand=no",
            "-o", "ExitOnForwardFailure=yes", "-o", "StrictHostKeyChecking=yes",
            "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=2",
            "-L", `${unix}:${route.remoteSocket}`, "--", host,
          ], { stdio: ["ignore", "ignore", "ignore"] });
          void ssh.exited.then(() => sock?.end());
          const until = Math.min(deadline, Date.now() + 2500);
          while (!existsSync(unix) && !this.closed && ssh.exitCode === null && Date.now() < until) {
            await Bun.sleep(20);
          }
          if (this.closed || !existsSync(unix)) throw new Error("SSH unavailable");
        }
        let buffer = "";
        const decoder = new TextDecoder();
        sock = await Bun.connect({ unix, socket: {
          data: (s, d) => {
            const rows = (buffer + decoder.decode(d, { stream: true })).split("\n");
            buffer = rows.pop() ?? "";
            for (const row of rows) if (row.trim()) this.resolveResponse(row, s);
          },
          close: (s) => {
            if (st.socket === s) st.socket = undefined;
            ssh?.kill("SIGKILL");
            this.rejectPending(new Error("Unix socket closed"), s);
          },
          error: (s, e) => this.rejectPending(e, s),
        } });
        if (this.closed) throw new Error("RPC hub is closed");
        // A listening local forward does not prove the remote agent is reachable.
        if (ssh) {
          await this.sendUnix(sock, "sys.probe", undefined, Math.min(2000, deadline - Date.now()));
        }
        return sock;
      } catch (err) {
        sock?.end();
        ssh?.kill("SIGKILL");
        if (typeof route === "string") throw err;
      } finally {
        if (dir) rmSync(dir, { recursive: true, force: true });
      }
    }
    throw new Error("SSH peer unavailable or timed out");
  }
  private sendUnix<T>(sock: LocalSocket, method: string, params: unknown, timeoutMs: number) {
    return this.send<T>(method, params, timeoutMs, (req) => {
      if (sock.write(JSON.stringify(req) + "\n") < 0) throw new Error("Unix socket closed");
    }, sock);
  }
  private send<T>(
    method: string, params: unknown, timeoutMs: number, write: (req: RpcRequest) => void,
    connKey: unknown,
  ): Promise<T> {
    const id = this.nextId++, request: RpcRequest = { jsonrpc: "2.0", id, method, params };
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id); reject(new Error(`RPC timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v as T); },
        reject: (e) => { clearTimeout(timer); reject(e); },
        connKey,
      });
      try { write(request); }
      catch (err) {
        this.pending.delete(id); clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }
  private resolveResponse(raw: string, connKey?: unknown): void {
    try {
      const msg = JSON.parse(raw) as RpcResponse, item = this.pending.get(msg.id);
      if (!item || item.connKey !== connKey) return;
      this.pending.delete(msg.id);
      if (msg.error) item.reject(new Error(msg.error.message));
      else item.resolve(msg.result);
    } catch {}
  }
  private rejectPending(error: Error, connKey?: unknown): void {
    for (const [id, item] of this.pending) {
      if (connKey !== undefined && item.connKey !== connKey) continue;
      item.reject(error); this.pending.delete(id);
    }
  }
  handleEdgeUpgrade(
    req: Request, server: Bun.Server<{ nodeId: string; laneId: string }>, laneId = "default",
  ): Response | undefined {
    const id = req.headers.get("x-fleet-node") ?? "";
    const manifest = this.listManifests().find((n) => n.nodeId === id);
    const raw = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    if (!manifest || !safeEqual(sha256Hex(raw), manifest.tokenSha256)) {
      return new Response("Unauthorized", { status: 401 });
    }
    if (!server.upgrade(req, { data: { nodeId: id, laneId } })) {
      return new Response("Upgrade required", { status: 426 });
    }
    return undefined;
  }
  close(): void {
    this.closed = true;
    if (this.pingTimer) clearInterval(this.pingTimer);
    for (const st of this.unixConns.values()) {
      st.socket?.end();
      st.ssh?.kill("SIGKILL");
    }
    this.unixConns.clear();
    this.rejectPending(new Error("RPC hub closed"));
    for (const lanes of this.peers.values()) for (const lane of lanes.values()) lane.ws.close();
    this.peers.clear();
  }
}
