import { readdirSync, readFileSync, existsSync, mkdirSync, unlinkSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { safeEqual, sha256Hex, type AppConfig } from "./config.ts";
import type { NodeManifest, RpcRequest, RpcResponse } from "./types.ts";

type LocalSocket = Bun.Socket<undefined>;
type PeerData = { nodeId: string; laneId: string };
type PeerLane = {
  ws: Bun.ServerWebSocket<PeerData>; laneId: string; lastPongAt: number;
  rttMs: number; pingSentAt: number;
};
export class RpcHub {
  private readonly peers = new Map<string, Map<string, PeerLane>>();
  private readonly pending = new Map<number, {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    ws?: Bun.ServerWebSocket<PeerData>;
    onClose?: () => void;
    connKey?: unknown;
  }>();
  private localSocket: LocalSocket | undefined;
  private localConnect: Promise<LocalSocket> | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private closed = false;
  private localBuffer = "";
  private readonly peerConnections = new Map<string, { socket?: LocalSocket; connecting?: Promise<LocalSocket>; sshProc?: ReturnType<typeof Bun.spawn>; fwdSocketPath?: string; activeHost?: string; buffer: string }>();
  private nextId = 1;
  private readonly laneWaiters = new Map<string, Set<() => void>>();
  readonly websocket: Bun.WebSocketHandler<PeerData> = {
    idleTimeout: 120,
    open: (ws) => {
      let lanes = this.peers.get(ws.data.nodeId);
      if (!lanes) this.peers.set(ws.data.nodeId, lanes = new Map());
      lanes.get(ws.data.laneId)?.ws.close();
      lanes.set(ws.data.laneId, {
        ws, laneId: ws.data.laneId, lastPongAt: Date.now(), rttMs: Infinity,
        pingSentAt: 0,
      });
      for (const wake of this.laneWaiters.get(ws.data.nodeId) ?? []) wake();
    },
    pong: (ws) => {
      const lane = this.peers.get(ws.data.nodeId)?.get(ws.data.laneId);
      if (lane && lane.ws === ws && lane.pingSentAt) {
        lane.rttMs = Date.now() - lane.pingSentAt;
        lane.lastPongAt = Date.now();
        lane.pingSentAt = 0;
      }
    },
    close: (ws) => {
      const lanes = this.peers.get(ws.data.nodeId);
      if (lanes?.get(ws.data.laneId)?.ws === ws) {
        lanes.delete(ws.data.laneId);
        if (!lanes.size) this.peers.delete(ws.data.nodeId);
      }
      for (const item of this.pending.values()) {
        if (item.ws === ws) item.onClose?.();
      }
    },
    message: (ws, raw) => { this.handleResponse(String(raw), ws); },
  };
  constructor(private readonly config: AppConfig, private readonly graceMs = 4000) {
    this.pingTimer = setInterval(() => {
      for (const lanes of this.peers.values()) for (const lane of lanes.values()) {
        lane.pingSentAt = Date.now();
        try { lane.ws.ping(); } catch {}
      }
    }, 25000);
    this.pingTimer.unref?.();
  }
  listManifests(): NodeManifest[] {
    const dir = join(this.config.dataDir, "nodes");
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter((name) => name.endsWith(".json")).flatMap((name) => {
      try {
        return [JSON.parse(readFileSync(join(dir, name), "utf8")) as NodeManifest];
      } catch {
        return [];
      }
    });
  }
  hasPeerConfig(target: string): boolean { return (this.config.peers ?? []).some((peer) => peer.id === target); }

  isOnline(target: string): boolean {
    return target === "local"
      ? existsSync(this.config.localAgentSocket)
      : (this.peers.get(target)?.size ?? 0) > 0;
  }
  async call<T = unknown>(
    target: string, method: string, params?: unknown, timeoutMs = 30000,
  ): Promise<T> {
    if (target === "local") return this.callLocal<T>(method, params, timeoutMs);
    let lanes = this.peers.get(target);
    if (!lanes?.size && this.hasPeerConfig(target)) return this.callPeer<T>(target, method, params, timeoutMs);
    if (!lanes?.size && this.graceMs > 0) {
      await new Promise<void>((resolve) => {
        let waiters = this.laneWaiters.get(target);
        if (!waiters) this.laneWaiters.set(target, waiters = new Set());
        const wake = (): void => { clearTimeout(timer); waiters?.delete(wake); resolve(); };
        waiters.add(wake);
        const timer = setTimeout(wake, this.graceMs);
      });
      lanes = this.peers.get(target);
    }
    const readOnly = new Set([
      "fs.read", "fs.image", "fs.grep", "fs.find", "fs.agents", "fs.skills",
      "fs.skill", "job.list", "job.status", "job.logs", "sys.probe",
    ]).has(method);
    let remaining = lanes ? [...lanes.values()].sort((a, b) => a.rttMs - b.rttMs) : [];
    while (remaining.length) {
      const lane = remaining.shift()!;
      let sent = false;
      try {
        return await this.send<T>(method, params, timeoutMs, (request) => {
          lane.ws.send(JSON.stringify(request));
          sent = true;
        }, lane.ws, () => {
          for (const [id, item] of this.pending) {
            if (item.ws === lane.ws) {
              this.pending.delete(id);
              item.reject(new Error("WebSocket lane closed"));
            }
          }
        });
      } catch (error) {
        if ((!readOnly && sent) || !remaining.length) throw error;
        const live = this.peers.get(target);
        remaining = remaining.filter((candidate) =>
          live?.get(candidate.laneId)?.ws === candidate.ws);
      }
    }
    throw new Error(`Target offline: ${target}`);
  }

  private async callPeer<T>(target: string, method: string, params: unknown, timeoutMs: number): Promise<T> {
    const peer = this.config.peers!.find((item) => item.id === target)!;
    let state = this.peerConnections.get(target);
    if (!state) { state = { buffer: "" }; this.peerConnections.set(target, state); }
    if (!state.socket) {
      if (!state.connecting) state.connecting = this.connectPeer(peer, state).finally(() => { state!.connecting = undefined; });
      await state.connecting;
    }
    const socket = state.socket!;
    return this.send<T>(method, params, timeoutMs, (request) => {
      if (socket.write(JSON.stringify(request) + "\n") < 0) throw new Error(`Peer socket closed: ${target}`);
    }, undefined, undefined, socket);
  }

  private async connectPeer(peer: NonNullable<AppConfig["peers"]>[number], state: { socket?: LocalSocket; sshProc?: ReturnType<typeof Bun.spawn>; fwdSocketPath?: string; activeHost?: string; buffer: string }): Promise<LocalSocket> {
    const hosts = peer.localSocket ? [undefined] : peer.sshHosts;
    let lastError: unknown;
    for (const host of hosts) {
      let path = peer.localSocket;
      if (host) {
        const normal = join(this.config.dataDir, "peer-sockets");
        mkdirSync(normal, { recursive: true, mode: 0o700 }); chmodSync(normal, 0o700);
        path = join(normal, `${peer.id}-${process.pid}.sock`);
        if (Buffer.byteLength(path) > 100) { const short = join(tmpdir(), `vps-peer-${process.pid}`); mkdirSync(short, { recursive: true, mode: 0o700 }); chmodSync(short, 0o700); path = join(short, `${peer.id}.sock`); }
        try { unlinkSync(path); } catch {}
        state.fwdSocketPath = path; state.activeHost = host;
        state.sshProc = Bun.spawn(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=2", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=2", "-o", "ExitOnForwardFailure=yes", "-o", "StrictHostKeyChecking=accept-new", "-N", "-L", `${path}:${peer.remoteSocket}`, host], { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
        const sshProc = state.sshProc;
        void sshProc.exited.then(() => {
          if (state.sshProc !== sshProc) return;
          const socket = state.socket;
          state.sshProc = undefined;
          state.socket = undefined;
          if (socket) {
            socket.end();
            this.rejectPending(new Error(`SSH tunnel for peer ${peer.id} exited`), socket);
          }
          if (state.fwdSocketPath) {
            try { unlinkSync(state.fwdSocketPath); } catch {}
          }
        });
      }
      try {
        let socket: LocalSocket | undefined;
        const until = Date.now() + (host ? 2500 : 2500);
        while (Date.now() < until) {
          if (state.sshProc && await Promise.race([state.sshProc.exited.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 20))])) throw new Error(`SSH exited for ${host}`);
          state.buffer = "";
          try { socket = await Bun.connect({ unix: path!, socket: { data: (s, data) => { state.buffer += data.toString(); const rows = state.buffer.split("\n"); state.buffer = rows.pop() ?? ""; for (const row of rows) if (row.trim()) this.resolveResponse(row, s); }, close: (s) => { if (state.socket === s) { state.socket = undefined; this.rejectPending(new Error(`Peer ${peer.id} disconnected`), s); state.sshProc?.kill(); try { unlinkSync(state.fwdSocketPath!); } catch {} } }, error: (s, e) => this.rejectPending(e, s), connectError: () => {} } }); break; } catch { await Bun.sleep(40); }
        }
        if (!socket) throw new Error(`Peer socket unavailable: ${peer.id}`);
        state.socket = socket;
        await this.send("sys.probe", undefined, 2000, (request) => { if (socket!.write(JSON.stringify(request) + "\n") < 0) throw new Error("peer write failed"); }, undefined, undefined, socket);
        return socket;
      } catch (error) { lastError = error; state.socket?.end(); state.socket = undefined; state.sshProc?.kill(); state.sshProc = undefined; if (state.fwdSocketPath) try { unlinkSync(state.fwdSocketPath); } catch {} }
    }
    throw lastError instanceof Error ? lastError : new Error(`Peer offline: ${peer.id}`);
  }

  private async callLocal<T>(
    method: string, params: unknown, timeoutMs: number,
  ): Promise<T> {
    const socket = await this.connectLocal();
    return this.send<T>(method, params, timeoutMs, (request) => {
      if (socket.write(JSON.stringify(request) + "\n") < 0) {
        throw new Error("Local RPC socket is closed");
      }
    }, undefined, undefined, socket);
  }
  private send<T>(
    method: string,
    params: unknown,
    timeoutMs: number,
    write: (request: RpcRequest) => void,
    ws?: Bun.ServerWebSocket<PeerData>,
    onClose?: () => void,
    connKey?: unknown,
  ): Promise<T> {
    const id = this.nextId++;
    const request: RpcRequest = { jsonrpc: "2.0", id, method, params };
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value as T); },
        reject: (error) => { clearTimeout(timer); reject(error); },
        ws, onClose, connKey: connKey ?? ws,
      });
      try {
        write(request);
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }
  private handleResponse(raw: string, connKey?: unknown): void {
    for (const line of raw.split("\n")) {
      if (line.trim()) this.resolveResponse(line, connKey);
    }
  }

  private resolveResponse(raw: string, connKey?: unknown): void {
    try {
      const msg = JSON.parse(raw) as RpcResponse;
      const item = this.pending.get(msg.id);
      if (!item || (item.connKey !== undefined && item.connKey !== connKey)) return;
      this.pending.delete(msg.id);
      if (msg.error) item.reject(new Error(msg.error.message));
      else item.resolve(msg.result);
    } catch {
      // Ignore invalid frames.
    }
  }

  private connectLocal(): Promise<LocalSocket> {
    if (this.closed) return Promise.reject(new Error("RPC hub is closed"));
    if (this.localSocket) return Promise.resolve(this.localSocket);
    if (this.localConnect) return this.localConnect;
    this.localConnect = Bun.connect({
      unix: this.config.localAgentSocket,
      socket: {
        open: (socket) => { this.localSocket = socket; },
        data: (socket, data) => {
          this.localBuffer += data.toString();
          const lines = this.localBuffer.split("\n");
          this.localBuffer = lines.pop() ?? "";
          for (const line of lines) {
            if (line.trim()) this.resolveResponse(line, socket);
          }
        },
        close: (socket) => {
          if (this.localSocket === socket) this.localSocket = undefined;
          this.localBuffer = "";
          this.rejectPending(new Error("Local RPC socket closed"), socket);
          this.scheduleReconnect();
        },
        error: (_socket, error) => {
          this.rejectPending(error, _socket);
        },
        connectError: (_socket, error) => {
          this.localSocket = undefined;
          this.scheduleReconnect();
          return;
        },
      },
    }).then((socket) => {
      this.localSocket = socket;
      this.localConnect = undefined;
      return socket;
    }).catch((error) => {
      this.localConnect = undefined;
      throw error;
    });
    return this.localConnect;
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (!this.closed && existsSync(this.config.localAgentSocket)) {
        void this.connectLocal().catch(() => this.scheduleReconnect());
      }
    }, 250);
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
    const manifest = this.listManifests().find((node) => node.nodeId === id);
    const auth = req.headers.get("authorization") ?? "";
    const raw = auth.replace(/^Bearer\s+/i, "");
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
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    for (const state of this.peerConnections.values()) { state.socket?.end(); state.sshProc?.kill(); if (state.fwdSocketPath) try { unlinkSync(state.fwdSocketPath); } catch {} }
    this.peerConnections.clear();
    this.localSocket?.end();
    this.localSocket = undefined;
    this.localConnect = undefined;
    this.rejectPending(new Error("RPC hub closed"));
    for (const lanes of this.peers.values()) for (const lane of lanes.values()) lane.ws.close();
    this.peers.clear();
  }
}
