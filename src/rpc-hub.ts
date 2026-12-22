import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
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
  }>();
  private localSocket: LocalSocket | undefined;
  private localConnect: Promise<LocalSocket> | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private closed = false;
  private localBuffer = "";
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
    message: (_ws, raw) => { this.handleResponse(String(raw)); },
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

  private async callLocal<T>(
    method: string, params: unknown, timeoutMs: number,
  ): Promise<T> {
    const socket = await this.connectLocal();
    return this.send<T>(method, params, timeoutMs, (request) => {
      if (socket.write(JSON.stringify(request) + "\n") < 0) {
        throw new Error("Local RPC socket is closed");
      }
    });
  }
  private send<T>(
    method: string,
    params: unknown,
    timeoutMs: number,
    write: (request: RpcRequest) => void,
    ws?: Bun.ServerWebSocket<PeerData>,
    onClose?: () => void,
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
        ws, onClose,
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
  private handleResponse(raw: string): void {
    for (const line of raw.split("\n")) {
      if (line.trim()) this.resolveResponse(line);
    }
  }

  private resolveResponse(raw: string): void {
    try {
      const msg = JSON.parse(raw) as RpcResponse;
      const item = this.pending.get(msg.id);
      if (!item) return;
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
        data: (_socket, data) => {
          this.localBuffer += data.toString();
          const lines = this.localBuffer.split("\n");
          this.localBuffer = lines.pop() ?? "";
          for (const line of lines) {
            if (line.trim()) this.resolveResponse(line);
          }
        },
        close: (socket) => {
          if (this.localSocket === socket) this.localSocket = undefined;
          this.localBuffer = "";
          this.rejectPending(new Error("Local RPC socket closed"));
          this.scheduleReconnect();
        },
        error: (_socket, error) => {
          this.rejectPending(error);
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

  private rejectPending(error: Error): void {
    for (const item of this.pending.values()) item.reject(error);
    this.pending.clear();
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
    this.localSocket?.end();
    this.localSocket = undefined;
    this.localConnect = undefined;
    this.rejectPending(new Error("RPC hub closed"));
    for (const lanes of this.peers.values()) for (const lane of lanes.values()) lane.ws.close();
    this.peers.clear();
  }
}
