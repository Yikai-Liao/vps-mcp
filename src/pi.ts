import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
// Dynamic import avoids Bun single-file AOT circular hoisting between MCP SDK and Paseo Zod schemas.
import { type AppConfig, type TargetConfig, resolveTargetPath } from "./config.ts";
import { detectImageMime, type ImageMimeType, type TransportRegistry, validateEnvMap } from "./transport.ts";

/**
 * Stateful, zero-sandbox Pi subagent controller backed by the local Hub Paseo daemon.
 *
 * Decisions hidden:
 * - Pools a single authenticated Paseo DaemonClient reading live local-credential tokens,
 *   explicitly closing disconnected instances so reconnect/heartbeat timers never leak.
 * - Runs Pi directly on the local host (inheriting ~/.pi/agent with zero container or tool
 *   sandbox locks), pointing TMPDIR / PI_SUBAGENTS_TEMP_ROOT to <dataDir>/tmp and
 *   auto-approving non-question tool permission gates by default.
 * - Reuses non-archived local Paseo directory workspaces under a per-path mutex to prevent
 *   sidebar duplication under Promise.all, while using atomic createWorkspace({ source, agent })
 *   for git worktrees so failed spawns never leave orphan worktrees.
 * - Caches shortId -> UUID mappings and uses event-driven wait loops with zero leaked RPCs.
 */

const VALID_THINKING_SUFFIXES = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max", "default"]);
const ACTIVE_AGENT_STATUSES = new Set(["initializing", "running"]);
const PROTECTED_LABEL_KEYS = new Set(["caller", "mcp_key", "mcp_auto_approve"]);
const ALLOWED_WORKTREE_KEYS = new Set([
  "repo", "lane", "baseRef", "slug", "mode", "newBranch", "base", "branch", "prNumber", "forge", "title",
]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_WAIT_SEC = 20;
const DEFAULT_WAIT_SEC = 18;
const PERMIT_RPC_TIMEOUT_MS = 8_000;
const MAX_ID_CACHE_ENTRIES = 512;

export type PiAgentLifecycleStatus = "initializing" | "running" | "idle" | "error" | "closed";
export interface PiTimelineCursor { epoch: string; seq: number; }
export type PiImageInput = string | { path: string } | { data: string; mimeType: ImageMimeType | string };

export type PiWorktreeInput =
  | boolean
  | string
  | {
      repo?: string;
      lane?: string;
      baseRef?: string;
      slug?: string;
      mode?: "branch-off" | "checkout-branch" | "checkout-pr";
      newBranch?: string;
      base?: string;
      branch?: string;
      prNumber?: number;
      forge?: string;
      title?: string;
    };

export interface PiPermissionItem {
  id: string;
  kind: string;
  name?: string;
  title?: string;
  description?: string;
  input?: unknown;
}

export interface PiAgentSummary {
  id: string;
  shortId: string;
  title: string | null;
  provider: string;
  model: string | null;
  thinking: string | null;
  status: PiAgentLifecycleStatus | string;
  cwd: string;
  workspaceId: string | null;
  labels: Record<string, string>;
  autoApprove: boolean;
  background: boolean;
  pendingPermissions: PiPermissionItem[];
  usage: unknown;
  lastError: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  archivedAt: string | null;
}

export interface PiAgentStatus {
  id: string;
  shortId: string;
  status: PiAgentLifecycleStatus | string;
  agent: PiAgentSummary;
  activity: {
    epoch: string;
    nextCursor: PiTimelineCursor | null;
    runningTools: Array<ReturnType<typeof foldTimelineItem>>;
    latestThinking: string | null;
    latestAssistantText: string | null;
    items: Array<ReturnType<typeof foldTimelineItem>>;
  };
  queue: { held: boolean; count: number; items: Array<Record<string, unknown>> };
  subagents: Array<Record<string, unknown>>;
}

export interface PiWaitResult {
  done: boolean;
  waitExpired: boolean;
  elapsedMs: number;
  agents: PiAgentStatus[];
}

export interface PiSpawnOptions {
  prompt: string;
  cwd?: string;
  target?: string;
  model?: string;
  thinking?: string;
  title?: string;
  workspaceId?: string;
  worktree?: PiWorktreeInput;
  outputSchema?: Record<string, unknown>;
  images?: PiImageInput[];
  env?: Record<string, string>;
  labels?: Record<string, string>;
  background?: boolean;
  autoApprove?: boolean;
  key?: string;
  wait?: boolean;
  timeoutSec?: number;
}

export interface PiSpawnResult {
  id: string;
  shortId: string;
  status: PiAgentLifecycleStatus | string;
  cwd: string;
  workspaceId: string | null;
  deduplicated: boolean;
  createdWorktree: boolean;
  agent: PiAgentSummary;
  wait?: PiWaitResult;
}

export interface PiSendOptions {
  behavior?: "steer" | "queue" | "interrupt";
  images?: PiImageInput[];
  wait?: boolean;
  timeoutSec?: number;
}

export interface PiSendResult {
  id: string;
  shortId: string;
  behavior: "steer" | "queue" | "interrupt";
  deliveryStatus: string;
  messageId?: string;
  wait?: PiWaitResult;
}

export interface PiConfigurePatch {
  model?: string | null;
  thinking?: string | null;
  title?: string;
  labels?: Record<string, string | null>;
  autoApprove?: boolean;
}

export interface PiPermitOptions {
  requestId?: string;
  all?: boolean;
  behavior: "allow" | "deny";
  updatedInput?: Record<string, unknown>;
  message?: string;
  interrupt?: boolean;
}

export interface PiStatusOptions { tail?: number; cursor?: PiTimelineCursor; includeSubagents?: boolean; }
export interface PiWaitOptions { mode?: "any" | "all"; timeoutSec?: number; tail?: number; includeSubagents?: boolean; }
interface WaitProgressBarrier { prevEpoch: string; prevSeq: number; sentAtMs: number; }

/** Narrow driver seam over Paseo's DaemonClient so unit tests run deterministically in-memory. */
export interface PaseoDriver {
  readonly isConnected: boolean;
  connect(): Promise<void>;
  close(): Promise<void>;
  listProviderModels(provider: string, opts?: { cwd?: string }): Promise<{
    models?: Array<{
      id: string;
      label: string;
      description?: string;
      isDefault?: boolean;
      contextWindowMaxTokens?: number;
      defaultThinkingOptionId?: string;
      thinkingOptions?: Array<{ id: string; label?: string }>;
    }>;
    error?: string | null;
  }>;
  refreshProvidersSnapshot?(opts?: { cwd?: string; providers?: string[] }): Promise<unknown>;
  fetchWorkspaces(opts?: unknown): Promise<{
    entries: Array<{
      id: string;
      name?: string | null;
      workspaceKind?: string;
      workspaceDirectory?: string | null;
      status?: string;
      archivedAt?: string | null;
      background?: boolean;
    }>;
    pageInfo: { nextCursor?: string | null };
  }>;
  createWorkspace(input: Record<string, unknown>): Promise<{
    workspace?: { id: string; name?: string | null; workspaceDirectory?: string | null; workspaceKind?: string } | null;
    agent?: Record<string, unknown> | null;
    error?: string | null;
  }>;
  archivePaseoWorktree?(
    input: { workspaceId?: string; worktreePath?: string; scope?: "workspace" | "worktree"; force?: boolean },
  ): Promise<unknown>;
  archiveWorkspace?(workspaceId: string, requestId?: string, options?: { force?: boolean }): Promise<unknown>;
  fetchAgentHistory(opts?: unknown): Promise<{
    entries: Array<{ agent: Record<string, unknown> }>;
    pageInfo: { nextCursor?: string | null };
  }>;
  fetchAgent(opts: { agentId: string }): Promise<{ agent: Record<string, unknown> } | null>;
  createAgent(opts: Record<string, unknown>): Promise<Record<string, unknown>>;
  updateAgent(agentId: string, updates: { name?: string; labels?: Record<string, string> }): Promise<void>;
  setAgentModel(agentId: string, modelId: string | null, opts?: { expectedProvider?: string }): Promise<void>;
  setAgentThinkingOption(agentId: string, thinkingOptionId: string | null, opts?: { expectedProvider?: string }): Promise<unknown>;
  sendAgentMessage(
    agentId: string,
    text: string,
    opts?: { images?: Array<{ data: string; mimeType: string }>; activeTurnBehavior?: "steer" | "queue" | "interrupt" },
  ): Promise<Record<string, unknown>>;
  cancelAgent(agentId: string): Promise<void>;
  archiveAgent(agentId: string): Promise<{ archivedAt: string }>;
  deleteAgent(agentId: string): Promise<void>;
  fetchAgentTimeline(agentId: string, opts?: Record<string, unknown>): Promise<{
    epoch: string;
    entries: Array<{ seqStart: number; seqEnd?: number; timestamp?: string; turnId?: string; item: Record<string, unknown> }>;
    startCursor: PiTimelineCursor | null;
    endCursor: PiTimelineCursor | null;
    agent?: Record<string, unknown> | null;
  }>;
  listAgentQueue(agentId: string): Promise<{ held: boolean; items: Array<Record<string, unknown>> }>;
  listProviderSubagents(parentAgentId: string): Promise<{ subagents: Array<Record<string, unknown>>; error: string | null }>;
  fetchProviderSubagentTimeline(parentAgentId: string, subagentId: string, opts?: Record<string, unknown>): Promise<{
    epoch: string;
    entries: Array<{ seqStart: number; timestamp?: string; item: Record<string, unknown> }>;
    startCursor?: PiTimelineCursor | null;
    endCursor?: PiTimelineCursor | null;
  }>;
  respondToPermission?(agentId: string, requestId: string, response: Record<string, unknown>): Promise<void>;
  respondToPermissionAndWait(agentId: string, requestId: string, response: Record<string, unknown>, timeout?: number): Promise<Record<string, unknown>>;
  on?(type: string, handler: (message: Record<string, unknown>) => void): () => void;
  subscribeAgentEvents?(listener: (agentId: string) => void): () => void;
}

const FALLBACK_LOCAL_TARGET: TargetConfig = {
  name: "local", kind: "local", defaultCwd: "/root/code", maxJobs: 16, hasRclone: true,
};

function expandHome(p: string): string {
  if (p === "~") return homedir();
  return p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
}

function cap(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}...[+${text.length - maxChars} chars]`;
}

export function requirePiAgentId(raw: unknown, field = "id"): string {
  const clean = typeof raw === "string" ? raw.trim() : "";
  if (!clean || clean === "null" || clean === "undefined") {
    throw new Error(`Invalid Pi agent ${field}: expected non-empty id string (e.g. spawned.id)`);
  }
  return clean;
}

function validateSpawnLabels(labels?: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  if (!labels) return out;
  if (typeof labels !== "object" || Array.isArray(labels)) {
    throw new Error("labels must be a plain object mapping string keys to string values");
  }
  for (const [k, v] of Object.entries(labels)) {
    const key = k.trim();
    if (!key) throw new Error("label keys must be non-empty");
    if (PROTECTED_LABEL_KEYS.has(key)) throw new Error(`label key "${key}" is reserved by vps.pi`);
    if (v !== null && v !== undefined) out[key] = String(v);
  }
  return out;
}

function mergeConfiguredLabels(
  existing: Record<string, string>,
  patch?: Record<string, unknown>,
  autoApprove?: boolean,
): Record<string, string> {
  const merged: Record<string, string> = { ...existing };
  if (patch !== undefined) {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new Error("labels patch must be a plain object mapping string keys to string | null");
    }
    for (const [k, v] of Object.entries(patch)) {
      const key = k.trim();
      if (!key) throw new Error("label keys must be non-empty");
      if (PROTECTED_LABEL_KEYS.has(key)) throw new Error(`label key "${key}" is reserved by vps.pi`);
      if (v === null) delete merged[key];
      else if (v !== undefined) merged[key] = String(v);
    }
  }
  for (const pk of PROTECTED_LABEL_KEYS) {
    if (existing[pk] !== undefined) merged[pk] = existing[pk]!;
  }
  if (autoApprove !== undefined) merged.mcp_auto_approve = autoApprove ? "true" : "false";
  if (Object.keys(merged).length === 0) merged.caller = existing.caller ?? "vps-mcp";
  return merged;
}

function isAutoApproveEnabled(labels: Record<string, string>): boolean {
  if (labels.mcp_auto_approve === "true") return true;
  if (labels.mcp_auto_approve === "false") return false;
  return labels.caller === "vps-mcp";
}

function summarizeAgent(raw: Record<string, unknown>): PiAgentSummary {
  const id = String(raw.id ?? "");
  const labels =
    raw.labels && typeof raw.labels === "object" && !Array.isArray(raw.labels)
      ? { ...(raw.labels as Record<string, string>) }
      : {};
  const pending: PiPermissionItem[] = Array.isArray(raw.pendingPermissions)
    ? raw.pendingPermissions.map((p) => {
        const rec = (p ?? {}) as Record<string, unknown>;
        return {
          id: String(rec.id ?? ""),
          kind: String(rec.kind ?? "other"),
          name: rec.name ? String(rec.name) : undefined,
          title: rec.title ? String(rec.title) : undefined,
          description: rec.description ? cap(String(rec.description), 400) : undefined,
          input: rec.input,
        };
      })
    : [];
  const lastErr = raw.lastError;
  const errorText =
    typeof lastErr === "string"
      ? lastErr
      : lastErr && typeof lastErr === "object" && "message" in lastErr
        ? String((lastErr as { message?: unknown }).message ?? "")
        : null;

  return {
    id,
    shortId: id.slice(0, 7),
    title: raw.title ? String(raw.title) : null,
    provider: String(raw.provider ?? "pi"),
    model: raw.model ? String(raw.model) : null,
    thinking:
      (raw.effectiveThinkingOptionId as string | null | undefined) ??
      (raw.thinkingOptionId as string | null | undefined) ??
      null,
    status: String(raw.status ?? "unknown"),
    cwd: expandHome(String(raw.cwd ?? "")),
    workspaceId: raw.workspaceId ? String(raw.workspaceId) : null,
    labels,
    autoApprove: isAutoApproveEnabled(labels),
    background: Boolean(raw.background),
    pendingPermissions: pending,
    usage: raw.lastUsage ?? null,
    lastError: errorText || null,
    createdAt: raw.createdAt ? String(raw.createdAt) : null,
    updatedAt: raw.updatedAt ? String(raw.updatedAt) : null,
    archivedAt: raw.archivedAt ? String(raw.archivedAt) : null,
  };
}

function foldTimelineItem(seq: number, item: Record<string, unknown>, timestamp?: string) {
  const type = String(item.type ?? "unknown");
  if (type === "tool_call") {
    const detail = (item.detail && typeof item.detail === "object" ? item.detail : {}) as Record<string, unknown>;
    const detailType = String(detail.type ?? "");
    let target = "";
    let outputPreview: string | undefined;
    if (detailType === "shell") {
      target = cap(String(detail.command ?? ""), 240);
      if (typeof detail.output === "string" && detail.output.trim()) outputPreview = cap(detail.output.trim(), 600);
    } else if (detailType === "read" || detailType === "edit" || detailType === "write") {
      target = String(detail.filePath ?? "");
    } else if (detailType === "search") {
      target = cap(String(detail.query ?? ""), 180);
    } else if (detailType === "fetch") {
      target = String(detail.url ?? "");
    } else if (detailType === "sub_agent") {
      target = cap(String(detail.description ?? detail.subAgentType ?? ""), 240);
    } else if (detailType === "plain_text" || detailType === "plan") {
      target = cap(String(detail.label ?? detail.text ?? ""), 240);
    }
    return {
      seq,
      type: "tool_call" as const,
      callId: item.callId ? String(item.callId) : undefined,
      name: String(item.name ?? (detailType || "tool")),
      status: String(item.status ?? "unknown"),
      target: target || undefined,
      exitCode: typeof detail.exitCode === "number" ? detail.exitCode : undefined,
      outputPreview,
      error: item.error ? cap(typeof item.error === "string" ? item.error : JSON.stringify(item.error), 400) : undefined,
      timestamp,
    };
  }
  if (type === "reasoning") return { seq, type: "reasoning" as const, text: cap(String(item.text ?? "").trim(), 600), timestamp };
  if (type === "assistant_message" || type === "user_message") {
    return { seq, type: type as "assistant_message" | "user_message", text: cap(String(item.text ?? ""), type === "assistant_message" ? 2_000 : 600), timestamp };
  }
  if (type === "error" || type === "notification") {
    return { seq, type, level: item.level ? String(item.level) : undefined, message: cap(String(item.message ?? ""), 600), timestamp };
  }
  if (type === "compaction") {
    return { seq, type: "compaction" as const, status: String(item.status ?? ""), preTokens: typeof item.preTokens === "number" ? item.preTokens : undefined, timestamp };
  }
  if (type === "plugin") {
    return { seq, type: "plugin" as const, pluginId: String(item.pluginId ?? ""), kind: String(item.kind ?? ""), data: item.data, timestamp };
  }
  return { seq, type, timestamp };
}

function attachDriverEvents(client: PaseoDriver, listener: (agentId: string) => void): () => void {
  const cleanups: Array<() => void> = [];
  if (typeof client.subscribeAgentEvents === "function") cleanups.push(client.subscribeAgentEvents(listener));
  if (typeof client.on === "function") {
    cleanups.push(
      client.on("agent_update", (msg) => {
        const p = (msg?.payload ?? {}) as Record<string, unknown>;
        const aid = p.kind === "upsert" && p.agent && typeof p.agent === "object" ? (p.agent as Record<string, unknown>).id : p.agentId;
        if (aid) listener(String(aid));
      }),
      client.on("agent_permission_request", (msg) => {
        const aid = ((msg?.payload ?? {}) as Record<string, unknown>).agentId;
        if (aid) listener(String(aid));
      }),
      client.on("agent_permission_resolved", (msg) => {
        const aid = ((msg?.payload ?? {}) as Record<string, unknown>).agentId;
        if (aid) listener(String(aid));
      }),
    );
  }
  return () => {
    for (const fn of cleanups) { try { fn(); } catch {} }
  };
}

export class PiSupervisor {
  private readonly config: AppConfig;
  private readonly injectedDriver?: PaseoDriver;
  private readonly driverFactory?: () => PaseoDriver;
  private readonly piSubagentsTmpDir: string;
  private clientPromise: Promise<PaseoDriver> | null = null;
  private liveClient: PaseoDriver | null = null;
  private bgUnsubscribe: (() => void) | null = null;
  private readonly inflightKeySpawns = new Map<string, Promise<PiSpawnResult>>();
  private readonly workspaceLocks = new Map<string, Promise<{ workspaceId: string; cwd: string }>>();
  private readonly idCache = new Map<string, string>();
  private readonly keyToAgentId = new Map<string, string>();
  private readonly managedAutoApproveIds = new Set<string>();
  private readonly inFlightAutoApprovals = new Set<string>();
  private readonly clientId = `cid_vpsmcp_${randomUUID().replace(/-/g, "").slice(0, 16)}`;

  constructor(
    config: AppConfig,
    _transports: TransportRegistry,
    opts?: { driver?: PaseoDriver; driverFactory?: () => PaseoDriver },
  ) {
    this.config = config;
    this.injectedDriver = opts?.driver;
    this.driverFactory = opts?.driverFactory;
    this.piSubagentsTmpDir = join(this.config.tmpDir, "pi-subagents");
    mkdirSync(this.piSubagentsTmpDir, { recursive: true, mode: 0o700 });
  }

  private clearBgSubscription(): void {
    if (!this.bgUnsubscribe) return;
    try { this.bgUnsubscribe(); } catch {}
    this.bgUnsubscribe = null;
  }

  close(): void {
    this.clearBgSubscription();
    const c = this.liveClient;
    this.liveClient = null;
    this.clientPromise = null;
    if (c && !this.injectedDriver) void c.close().catch(() => {});
  }

  private rememberAgent(raw: Record<string, unknown>): void {
    const id = String(raw.id ?? "").trim();
    if (!UUID_RE.test(id)) return;
    const setBounded = (k: string, v: string) => {
      const lower = k.toLowerCase();
      this.idCache.delete(lower);
      this.idCache.set(lower, v);
      while (this.idCache.size > MAX_ID_CACHE_ENTRIES) {
        const oldest = this.idCache.keys().next().value;
        if (oldest === undefined) break;
        this.idCache.delete(oldest);
      }
    };
    setBounded(id, id);
    setBounded(id.slice(0, 7), id);
    const labels = raw.labels as Record<string, unknown> | undefined;
    if (labels && typeof labels.mcp_key === "string" && labels.mcp_key && !raw.archivedAt) {
      this.keyToAgentId.set(labels.mcp_key, id);
    }
  }

  private evictAgentId(id: string): void {
    const lower = id.toLowerCase();
    for (const [k, v] of this.idCache.entries()) {
      if (k === lower || v.toLowerCase() === lower) this.idCache.delete(k);
    }
    for (const [k, v] of this.keyToAgentId.entries()) {
      if (v.toLowerCase() === lower) this.keyToAgentId.delete(k);
    }
  }

  private resolveLocalTarget(requestedTarget?: string): TargetConfig {
    let localTarget: TargetConfig | undefined;
    for (const candidate of this.config.targets.values()) {
      if (candidate.kind === "local") { localTarget = candidate; break; }
    }
    const effectiveLocal = localTarget ?? FALLBACK_LOCAL_TARGET;
    if (requestedTarget === undefined) return effectiveLocal;

    const trimmed = requestedTarget.trim();
    if (!trimmed) throw new Error("target name cannot be empty");
    const found = this.config.targets.get(trimmed);
    if (!found) {
      throw new Error(`Unknown target "${trimmed}". Available: ${Array.from(this.config.targets.keys()).join(", ")}`);
    }
    if (found.kind !== "local") {
      throw new Error(
        `vps.pi runs on local Hub Paseo daemon (target "${effectiveLocal.name}"); remote SSH target "${trimmed}" is not supported by vps.pi — use vps.target("${trimmed}").spawn(...) for remote execution`,
      );
    }
    return found;
  }

  private readLocalCredential(): string | undefined {
    try {
      const tok = readFileSync(join(this.config.paseoHome, "local-credential"), "utf8").trim();
      return tok.length > 0 ? tok : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Mounts the background permission auto-approver ONLY from mutating (non-readOnly) paths.
   * Read-only calls (initial connect or reconnect) never call this method.
   */
  private mountAutoApproverForWritePath(client: PaseoDriver): void {
    if (this.managedAutoApproveIds.size === 0 || this.bgUnsubscribe) return;
    this.bgUnsubscribe = attachDriverEvents(client, (agentId) => {
      if (!this.managedAutoApproveIds.has(agentId)) return;
      void client
        .fetchAgent({ agentId })
        .then((res) => (res?.agent ? this.autoApproveRecordIfNeeded(client, res.agent) : undefined))
        .catch(() => {});
    });
    for (const managedId of this.managedAutoApproveIds) {
      void client
        .fetchAgent({ agentId: managedId })
        .then((res) => (res?.agent ? this.autoApproveRecordIfNeeded(client, res.agent) : undefined))
        .catch(() => {});
    }
  }

  private async rollbackOrphanWorktree(
    client: PaseoDriver,
    workspaceId?: string,
    worktreePath?: string,
  ): Promise<void> {
    if (!workspaceId && !worktreePath) return;
    if (client.archivePaseoWorktree) {
      await client
        .archivePaseoWorktree({
          ...(workspaceId ? { workspaceId } : {}),
          ...(worktreePath ? { worktreePath } : {}),
          scope: "worktree",
          force: true,
        })
        .catch(() => {});
      return;
    }
    if (workspaceId && client.archiveWorkspace) {
      await client.archiveWorkspace(workspaceId, undefined, { force: true }).catch(() => {});
    }
  }

  private async autoApproveRecordIfNeeded(
    client: PaseoDriver,
    rawAgent: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const summary = summarizeAgent(rawAgent);
    if (!this.managedAutoApproveIds.has(summary.id) || !summary.autoApprove || summary.pendingPermissions.length === 0) {
      return rawAgent;
    }
    const approvable = summary.pendingPermissions.filter((p) => p.id && p.kind !== "question");
    if (approvable.length === 0) return rawAgent;

    let resolvedAny = false;
    await Promise.all(
      approvable.map(async (req) => {
        const flightKey = `${summary.id}:${req.id}`;
        if (this.inFlightAutoApprovals.has(flightKey)) return;
        this.inFlightAutoApprovals.add(flightKey);
        try {
          if (client.respondToPermission) {
            await client.respondToPermission(summary.id, req.id, { behavior: "allow" });
          } else {
            await client.respondToPermissionAndWait(summary.id, req.id, { behavior: "allow" }, PERMIT_RPC_TIMEOUT_MS);
          }
          resolvedAny = true;
        } catch {} finally {
          this.inFlightAutoApprovals.delete(flightKey);
        }
      }),
    );
    if (!resolvedAny) return rawAgent;
    const refreshed = await client.fetchAgent({ agentId: summary.id }).catch(() => null);
    return refreshed?.agent ?? rawAgent;
  }

  private async getClient(): Promise<PaseoDriver> {
    if (this.injectedDriver) {
      if (!this.injectedDriver.isConnected) await this.injectedDriver.connect();
      return this.injectedDriver;
    }
    if (this.liveClient && this.liveClient.isConnected) return this.liveClient;
    if (this.clientPromise) return this.clientPromise;

    const connectTask = (async (): Promise<PaseoDriver> => {
      this.clearBgSubscription();
      if (this.liveClient) {
        const stale = this.liveClient;
        this.liveClient = null;
        await stale.close().catch(() => {});
      }
      let rawClient: PaseoDriver;
      if (this.driverFactory) {
        rawClient = this.driverFactory();
      } else {
        let createHostClient: typeof import("@getpaseo/client/node").createHostClient;
        if (typeof __PASEO_PREBUNDLED__ !== "undefined" && __PASEO_PREBUNDLED__) {
          ({ createHostClient } = await import("../.tmp/paseo-client.mjs"));
        } else {
          const spec = "@getpaseo/client/node";
          ({ createHostClient } = await import(spec));
        }
        rawClient = createHostClient(this.config.paseoEndpoint, {
          clientId: this.clientId,
          clientType: "cli",
          clientInfo: { appKind: "cli", platform: "linux", name: "vps-mcp" },
          ...(this.config.paseoPassword ? { password: this.config.paseoPassword } : {}),
          localCredential: () => this.readLocalCredential(),
          connectTimeoutMs: 8_000,
          reconnect: { enabled: true },
        }) as unknown as PaseoDriver;
      }

      try {
        await rawClient.connect();
        this.liveClient = rawClient;
        return rawClient;
      } catch (err) {
        await rawClient.close().catch(() => {});
        throw new Error(`Cannot connect to Paseo daemon at ${this.config.paseoEndpoint}: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        this.clientPromise = null;
      }
    })();

    this.clientPromise = connectTask;
    return connectTask;
  }

  private async withClient<T>(
    fn: (client: PaseoDriver) => Promise<T>,
    opts?: { retryable?: boolean },
  ): Promise<T> {
    const client = await this.getClient();
    try {
      return await fn(client);
    } catch (err) {
      if (!this.injectedDriver && !client.isConnected) {
        this.clearBgSubscription();
        if (this.liveClient === client) this.liveClient = null;
        await client.close().catch(() => {});
        if (opts?.retryable) return fn(await this.getClient());
      }
      throw err;
    }
  }

  private resolveLocalCwd(inputCwd?: string, requestedTarget?: string): string {
    const localTarget = this.resolveLocalTarget(requestedTarget);
    const resolved = resolve(resolveTargetPath(localTarget, inputCwd ?? localTarget.defaultCwd));
    if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
      throw new Error(`Working directory does not exist on local VPS: ${resolved}`);
    }
    return resolved;
  }

  private resolveImages(inputs?: PiImageInput[], cwd?: string, requestedTarget?: string): Array<{ data: string; mimeType: string }> | undefined {
    if (!inputs || inputs.length === 0) return undefined;
    const localTarget = this.resolveLocalTarget(requestedTarget);
    return inputs.map((item, idx) => {
      if (typeof item === "object" && item !== null && "data" in item && typeof item.data === "string") {
        if (!item.mimeType) throw new Error(`images[${idx}] with base64 data requires mimeType`);
        return { data: item.data, mimeType: item.mimeType };
      }
      const rawPath = typeof item === "string" ? item : item && "path" in item ? item.path : undefined;
      if (!rawPath || typeof rawPath !== "string") {
        throw new Error(`images[${idx}] must be a file path string or { data, mimeType }`);
      }
      const abs = resolveTargetPath(localTarget, rawPath, cwd);
      const st = statSync(abs);
      if (!st.isFile()) throw new Error(`Image path is not a regular file: ${abs}`);
      if (st.size > MAX_IMAGE_BYTES) throw new Error(`Image exceeds 5 MiB limit (${st.size} bytes): ${abs}`);
      const buf = readFileSync(abs);
      const mime = detectImageMime(buf);
      if (!mime) throw new Error(`Unsupported image format for ${abs} (expected PNG, JPEG, GIF, or WebP)`);
      return { data: buf.toString("base64"), mimeType: mime };
    });
  }

  private async normalizeModelAndThinking(
    client: PaseoDriver,
    rawModel?: string | null,
    rawThinking?: string | null,
    cwd?: string,
  ): Promise<{ model?: string; thinking?: string; resetThinking: boolean }> {
    let modelSpec = rawModel?.trim() || undefined;
    let thinkingSpec = rawThinking?.trim() || undefined;
    if (modelSpec?.startsWith("pi/")) modelSpec = modelSpec.slice(3).trim() || undefined;

    if (modelSpec && modelSpec.includes(":")) {
      const colonIdx = modelSpec.lastIndexOf(":");
      const suffix = modelSpec.slice(colonIdx + 1).trim().toLowerCase();
      if (VALID_THINKING_SUFFIXES.has(suffix)) {
        if (thinkingSpec && thinkingSpec.toLowerCase() !== suffix) {
          throw new Error(`Conflicting thinking levels: model suffix specifies "${suffix}" while thinking specifies "${thinkingSpec}"`);
        }
        thinkingSpec = suffix;
        modelSpec = modelSpec.slice(0, colonIdx).trim() || undefined;
      }
    }

    if (modelSpec && !modelSpec.includes("/")) {
      const catalog = await client.listProviderModels("pi", cwd ? { cwd } : undefined);
      const models = catalog.models ?? [];
      const exact = models.filter((m) => m.id === modelSpec || m.id.endsWith(`/${modelSpec}`));
      if (exact.length === 1) modelSpec = exact[0]!.id;
      else if (exact.length > 1) throw new Error(`Ambiguous bare model "${modelSpec}"; matching Pi models: ${exact.map((m) => m.id).join(", ")}`);
      else if (models.length > 0) throw new Error(`Unknown Pi model "${modelSpec}". Available models: ${models.map((m) => m.id).join(", ")}`);
    }

    const resetThinking = thinkingSpec?.toLowerCase() === "default";
    return { model: modelSpec, thinking: resetThinking ? undefined : thinkingSpec, resetThinking };
  }

  private async scanAgentHistory(
    client: PaseoDriver,
    visit: (raw: Record<string, unknown>) => boolean | void,
  ): Promise<void> {
    let cursor: string | undefined;
    do {
      const page = await client.fetchAgentHistory({ page: { limit: 200, ...(cursor ? { cursor } : {}) } });
      for (const entry of page.entries) {
        this.rememberAgent(entry.agent);
        if (visit(entry.agent) === true) return;
      }
      cursor = page.pageInfo.nextCursor ?? undefined;
    } while (cursor);
  }

  private async resolveAgentRecord(client: PaseoDriver, idOrPrefix: string): Promise<Record<string, unknown>> {
    const needle = requirePiAgentId(idOrPrefix);
    const lower = needle.toLowerCase();

    const cachedFull = UUID_RE.test(needle) ? needle : this.idCache.get(lower);
    if (cachedFull) {
      const direct = await client.fetchAgent({ agentId: cachedFull });
      if (direct?.agent) {
        this.rememberAgent(direct.agent);
        return direct.agent;
      }
      this.evictAgentId(cachedFull);
      this.idCache.delete(lower);
    }

    const all: Array<Record<string, unknown>> = [];
    await this.scanAgentHistory(client, (agent) => {
      all.push(agent);
    });

    const exactId = all.find((a) => String(a.id ?? "").toLowerCase() === lower);
    if (exactId) return exactId;

    const prefixMatches = all.filter((a) => String(a.id ?? "").toLowerCase().startsWith(lower));
    if (prefixMatches.length === 1) {
      const matched = prefixMatches[0]!;
      const fullId = String(matched.id ?? "");
      if (UUID_RE.test(fullId) && lower.length >= 4) this.idCache.set(lower, fullId);
      return matched;
    }
    if (prefixMatches.length > 1) {
      throw new Error(`Ambiguous agent prefix "${needle}": matches ${prefixMatches.map((a) => String(a.id).slice(0, 8)).join(", ")}`);
    }

    const titleMatches = all.filter(
      (a) => String(a.provider ?? "").startsWith("pi") && String(a.title ?? "").toLowerCase() === lower,
    );
    if (titleMatches.length === 1) return titleMatches[0]!;
    throw new Error(`No Paseo agent found matching "${needle}"`);
  }

  private parseWorktreeSpec(
    worktree: PiWorktreeInput,
    explicitCwd: string | undefined,
    requestedTarget: string | undefined,
  ): { baseCwd: string; source: Record<string, unknown>; title?: string } {
    if (typeof worktree !== "boolean" && typeof worktree !== "string" && (typeof worktree !== "object" || worktree === null || Array.isArray(worktree))) {
      throw new Error("worktree must be boolean, lane/slug string, or worktree options object");
    }
    const wtObj = typeof worktree === "boolean" ? {} : typeof worktree === "string" ? { slug: worktree } : worktree;
    for (const k of Object.keys(wtObj)) {
      if (!ALLOWED_WORKTREE_KEYS.has(k)) {
        throw new Error(`Unknown worktree option "${k}" (supported: repo, lane, baseRef, slug, mode, newBranch, base, branch, prNumber, forge, title)`);
      }
    }

    let baseCwd: string;
    if (wtObj.repo !== undefined) {
      if (typeof wtObj.repo !== "string" || !wtObj.repo.trim()) throw new Error("worktree.repo must be a non-empty directory path");
      const repoCwd = this.resolveLocalCwd(wtObj.repo, requestedTarget);
      if (explicitCwd !== undefined) {
        const resolvedExplicit = this.resolveLocalCwd(explicitCwd, requestedTarget);
        if (resolvedExplicit !== repoCwd) throw new Error(`Conflicting cwd ("${resolvedExplicit}") and worktree.repo ("${repoCwd}")`);
      }
      baseCwd = repoCwd;
    } else {
      baseCwd = this.resolveLocalCwd(explicitCwd, requestedTarget);
    }

    if (wtObj.slug !== undefined && wtObj.lane !== undefined && wtObj.slug.trim() !== wtObj.lane.trim()) {
      throw new Error(`Conflicting worktree.slug ("${wtObj.slug}") and worktree.lane ("${wtObj.lane}")`);
    }
    const slug = (wtObj.slug ?? wtObj.lane)?.trim() || undefined;
    if (slug !== undefined && !/^[a-zA-Z0-9._-]+$/.test(slug)) {
      throw new Error(`Invalid worktree lane/slug "${slug}". Use [a-zA-Z0-9._-].`);
    }
    if (wtObj.base !== undefined && wtObj.baseRef !== undefined && wtObj.base.trim() !== wtObj.baseRef.trim()) {
      throw new Error(`Conflicting worktree.base ("${wtObj.base}") and worktree.baseRef ("${wtObj.baseRef}")`);
    }
    const baseBranch = (wtObj.base ?? wtObj.baseRef)?.trim() || undefined;

    const mode = wtObj.mode ?? "branch-off";
    let source: Record<string, unknown> = { kind: "worktree", cwd: baseCwd, ...(slug ? { worktreeSlug: slug } : {}) };
    if (mode === "branch-off") {
      if (wtObj.branch !== undefined || wtObj.prNumber !== undefined || wtObj.forge !== undefined) {
        throw new Error('worktree mode "branch-off" only accepts base/baseRef and newBranch (branch, prNumber, forge are invalid)');
      }
      source = {
        ...source,
        action: "branch-off",
        ...(wtObj.newBranch?.trim() ? { branchName: wtObj.newBranch.trim() } : {}),
        ...(baseBranch ? { baseBranch } : {}),
      };
    } else if (mode === "checkout-branch") {
      if (!wtObj.branch?.trim()) throw new Error("worktree.branch is required when mode is checkout-branch");
      if (baseBranch !== undefined || wtObj.newBranch !== undefined || wtObj.prNumber !== undefined || wtObj.forge !== undefined) {
        throw new Error('worktree mode "checkout-branch" uses branch only (base/baseRef, newBranch, prNumber, forge are invalid)');
      }
      source = { ...source, action: "checkout", refName: wtObj.branch.trim() };
    } else if (mode === "checkout-pr") {
      if (!wtObj.prNumber || !Number.isInteger(wtObj.prNumber) || wtObj.prNumber <= 0) {
        throw new Error("worktree.prNumber (positive integer) is required when mode is checkout-pr");
      }
      if (baseBranch !== undefined || wtObj.newBranch !== undefined || wtObj.branch !== undefined) {
        throw new Error('worktree mode "checkout-pr" uses prNumber and optional forge only (base/baseRef, newBranch, branch are invalid)');
      }
      source = {
        ...source,
        action: "checkout",
        checkoutSource: { kind: "change_request", ...(wtObj.forge ? { forge: wtObj.forge } : {}), number: wtObj.prNumber },
      };
    } else {
      throw new Error(`Unsupported worktree mode: ${String(mode)}`);
    }
    return { baseCwd, source, title: wtObj.title };
  }

  private async ensureDirectoryWorkspace(
    client: PaseoDriver,
    cwd: string,
    opts: { title?: string; background?: boolean },
  ): Promise<{ workspaceId: string; cwd: string }> {
    const lockKey = `${Boolean(opts.background) ? "1" : "0"}:${cwd}`;
    const inflight = this.workspaceLocks.get(lockKey);
    if (inflight) return inflight;

    const task = (async () => {
      let cursor: string | undefined;
      do {
        const page = await client.fetchWorkspaces({
          filter: { includeBackground: true },
          page: { limit: 200, ...(cursor ? { cursor } : {}) },
        });
        for (const w of page.entries) {
          if (w.archivedAt || w.workspaceKind === "worktree" || !w.workspaceDirectory) continue;
          if (Boolean(opts.background) !== Boolean(w.background)) continue;
          if (resolve(expandHome(w.workspaceDirectory)) === cwd) return { workspaceId: w.id, cwd };
        }
        cursor = page.pageInfo.nextCursor ?? undefined;
      } while (cursor);

      const created = await client.createWorkspace({
        source: { kind: "directory", path: cwd },
        ...(opts.title ? { title: opts.title } : {}),
        ...(opts.background !== undefined ? { background: opts.background } : {}),
      });
      if (created.error || !created.workspace) {
        throw new Error(created.error ?? `Failed to create Paseo workspace for ${cwd}`);
      }
      return { workspaceId: created.workspace.id, cwd: expandHome(created.workspace.workspaceDirectory ?? cwd) };
    })().finally(() => {
      if (this.workspaceLocks.get(lockKey) === task) this.workspaceLocks.delete(lockKey);
    });

    this.workspaceLocks.set(lockKey, task);
    return task;
  }

  private async buildStatusSnapshot(
    client: PaseoDriver,
    rawAgentInput: Record<string, unknown>,
    opts?: PiStatusOptions & { allowAutoApprove?: boolean },
  ): Promise<PiAgentStatus> {
    const rawAgent = opts?.allowAutoApprove
      ? await this.autoApproveRecordIfNeeded(client, rawAgentInput)
      : rawAgentInput;
    const agentId = String(rawAgent.id);
    const limit = Math.max(1, Math.min(100, opts?.tail ?? 15));

    const [timeline, queueRes, subRes] = await Promise.all([
      client.fetchAgentTimeline(
        agentId,
        opts?.cursor
          ? { direction: "after", cursor: opts.cursor, limit, projection: "projected" }
          : { direction: "tail", limit, projection: "projected" },
      ),
      client.listAgentQueue(agentId).catch(() => ({ held: false, items: [] })),
      opts?.includeSubagents === false ? Promise.resolve(null) : client.listProviderSubagents(agentId).catch(() => null),
    ]);

    const effectiveRaw = timeline.agent ?? rawAgent;
    this.rememberAgent(effectiveRaw);
    const agentSummary = summarizeAgent(effectiveRaw);
    const folded = timeline.entries.map((e) => foldTimelineItem(e.seqStart, e.item, e.timestamp));

    const runningTools = folded.filter((x) => x.type === "tool_call" && x.status === "running");
    let latestThinking: string | null = null;
    let latestAssistantText: string | null = null;
    for (let i = timeline.entries.length - 1; i >= 0; i--) {
      const it = timeline.entries[i]!.item;
      if (!latestAssistantText && it.type === "assistant_message" && typeof it.text === "string" && it.text.trim()) {
        latestAssistantText = cap(it.text.trim(), 4_000);
      }
      if (!latestThinking && it.type === "reasoning" && typeof it.text === "string" && it.text.trim()) {
        latestThinking = cap(it.text.trim(), 600);
      }
      if (latestAssistantText && latestThinking) break;
    }

    return {
      id: agentSummary.id,
      shortId: agentSummary.shortId,
      status: agentSummary.status,
      agent: agentSummary,
      activity: {
        epoch: timeline.epoch,
        nextCursor: timeline.endCursor ?? opts?.cursor ?? null,
        runningTools,
        latestThinking,
        latestAssistantText,
        items: folded,
      },
      queue: { held: queueRes.held, count: queueRes.items.length, items: queueRes.items },
      subagents: subRes?.subagents ?? [],
    };
  }

  async models(opts?: { cwd?: string; target?: string; refresh?: boolean }) {
    return this.withClient(async (client) => {
      const cwd = opts?.cwd !== undefined
        ? this.resolveLocalCwd(opts.cwd, opts?.target)
        : opts?.target !== undefined
          ? this.resolveLocalCwd(undefined, opts.target)
          : undefined;
      if (opts?.refresh && client.refreshProvidersSnapshot) {
        await client.refreshProvidersSnapshot({ providers: ["pi"], ...(cwd ? { cwd } : {}) });
      }
      const res = await client.listProviderModels("pi", cwd ? { cwd } : undefined);
      if (res.error) throw new Error(`Paseo failed to list Pi models: ${res.error}`);
      const models = (res.models ?? []).map((m) => ({
        id: m.id,
        label: m.label,
        isDefault: Boolean(m.isDefault),
        contextWindowMaxTokens: m.contextWindowMaxTokens ?? null,
        defaultThinking: m.defaultThinkingOptionId ?? null,
        thinkingLevels: (m.thinkingOptions ?? []).map((o) => o.id),
      }));
      return {
        provider: "pi" as const,
        defaultModel: models.find((m) => m.isDefault)?.id ?? models[0]?.id ?? null,
        models,
      };
    }, { retryable: true });
  }

  async list(opts?: {
    status?: string;
    cwd?: string;
    target?: string;
    workspaceId?: string;
    includeArchived?: boolean;
    allProviders?: boolean;
    limit?: number;
  }): Promise<PiAgentSummary[]> {
    return this.withClient(async (client) => {
      const max = Math.max(1, Math.min(200, opts?.limit ?? 30));
      const filterCwd = opts?.cwd !== undefined
        ? this.resolveLocalCwd(opts.cwd, opts?.target)
        : opts?.target !== undefined
          ? (this.resolveLocalTarget(opts.target), undefined)
          : undefined;
      const items: PiAgentSummary[] = [];
      await this.scanAgentHistory(client, (raw) => {
        const s = summarizeAgent(raw);
        if (!opts?.allProviders && !s.provider.startsWith("pi")) return;
        if (!opts?.includeArchived && s.archivedAt) return;
        if (opts?.status && s.status !== opts.status) return;
        if (opts?.workspaceId && s.workspaceId !== opts.workspaceId) return;
        if (filterCwd && resolve(s.cwd) !== filterCwd) return;
        items.push(s);
        return items.length >= max;
      });
      return items;
    }, { retryable: true });
  }



  async status(idOrPrefix: string, opts?: PiStatusOptions & { readOnly?: boolean }): Promise<PiAgentStatus> {
    const allowAutoApprove = !opts?.readOnly;
    return this.withClient(async (client) => {
      if (allowAutoApprove) this.mountAutoApproverForWritePath(client);
      const rawAgent = await this.resolveAgentRecord(client, idOrPrefix);
      return this.buildStatusSnapshot(client, rawAgent, { ...opts, allowAutoApprove });
    }, { retryable: true });
  }

  async wait(
    ids: string | string[],
    opts?: PiWaitOptions & { readOnly?: boolean },
    barriers?: ReadonlyMap<string, WaitProgressBarrier>,
  ): Promise<PiWaitResult> {
    const rawList = Array.isArray(ids) ? ids : [ids];
    if (rawList.length === 0) throw new Error("vps.pi.wait requires at least one agent id");
    const idList = rawList.map((raw, idx) => requirePiAgentId(raw, Array.isArray(ids) ? `ids[${idx}]` : "ids"));

    const mode = opts?.mode === "all" ? "all" : "any";
    const sliceMs = Math.floor(Math.max(1, Math.min(MAX_WAIT_SEC, opts?.timeoutSec ?? DEFAULT_WAIT_SEC)) * 1_000);
    const started = Date.now();
    const deadline = started + sliceMs;
    const allowAutoApprove = !opts?.readOnly;

    return this.withClient(async (client) => {
      if (allowAutoApprove) this.mountAutoApproverForWritePath(client);
      const initialRecords = await Promise.all(idList.map((raw) => this.resolveAgentRecord(client, raw)));
      const resolvedIds = initialRecords.map((r) => String(r.id));
      const uniqueIds = Array.from(new Set(resolvedIds));
      const watchedSet = new Set(uniqueIds);
      const latestRaw = new Map<string, Record<string, unknown>>(initialRecords.map((r) => [String(r.id), r]));

      const checkOneSettled = async (agentId: string, useCachedInitial: boolean): Promise<boolean> => {
        let raw = useCachedInitial ? latestRaw.get(agentId) : undefined;
        if (!raw) {
          const fetched = await client.fetchAgent({ agentId });
          if (!fetched?.agent) return true;
          raw = fetched.agent;
        }
        if (allowAutoApprove) raw = await this.autoApproveRecordIfNeeded(client, raw);
        latestRaw.set(agentId, raw);
        const summary = summarizeAgent(raw);

        if (summary.pendingPermissions.length > 0 || summary.status === "error") return true;
        if (ACTIVE_AGENT_STATUSES.has(summary.status)) return false;

        const queueRes = await client.listAgentQueue(agentId).catch(() => ({ held: false, items: [] }));
        if (queueRes.items.length > 0 && !queueRes.held) return false;

        const barrier = barriers?.get(agentId);
        if (barrier) {
          const tl = await client.fetchAgentTimeline(agentId, { direction: "tail", limit: 1, projection: "projected" }).catch(() => null);
          if (tl && tl.epoch === barrier.prevEpoch && Date.now() - barrier.sentAtMs < 4_000) {
            const endSeq = tl.endCursor?.seq ?? -1;
            const lastItem = tl.entries[tl.entries.length - 1]?.item;
            if (endSeq <= barrier.prevSeq) return false;
            if (lastItem?.type === "user_message" && (summary.status === "idle" || summary.status === "closed") && !summary.lastError) {
              return false;
            }
          }
        }
        return true;
      };

      const checkGroupDone = async (useCachedInitial: boolean): Promise<boolean> => {
        const flags = await Promise.all(uniqueIds.map((agentId) => checkOneSettled(agentId, useCachedInitial)));
        return mode === "all" ? flags.every(Boolean) : flags.some(Boolean);
      };

      let wakeSignal: (() => void) | null = null;
      const unsub = attachDriverEvents(client, (updatedId) => {
        if (watchedSet.has(updatedId) && wakeSignal) {
          const wake = wakeSignal;
          wakeSignal = null;
          wake();
        }
      });

      let done = false;
      try {
        done = await checkGroupDone(true);
        while (!done && Date.now() < deadline) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) break;
          await new Promise<void>((resolveStep) => {
            const timer = setTimeout(() => {
              if (wakeSignal === onWake) wakeSignal = null;
              resolveStep();
            }, Math.min(250, remaining));
            const onWake = () => { clearTimeout(timer); resolveStep(); };
            wakeSignal = onWake;
          });
          done = await checkGroupDone(false);
        }
      } finally {
        wakeSignal = null;
        unsub();
      }

      const snapById = new Map(
        await Promise.all(
          uniqueIds.map(async (agentId) => {
            const fresh = await client.fetchAgent({ agentId }).catch(() => null);
            const rec = fresh?.agent ?? latestRaw.get(agentId) ?? { id: agentId, status: "closed" };
            const snap = await this.buildStatusSnapshot(client, rec, {
              tail: opts?.tail ?? 10,
              includeSubagents: opts?.includeSubagents,
              allowAutoApprove,
            });
            return [agentId, snap] as const;
          }),
        ),
      );
      const agents = resolvedIds.map((id) => snapById.get(id)!);

      const finalFlags = agents.map(
        (s) =>
          s.agent.pendingPermissions.length > 0 ||
          s.status === "error" ||
          (!ACTIVE_AGENT_STATUSES.has(s.status) && (s.queue.count === 0 || s.queue.held)),
      );
      const finalDone = done && (mode === "all" ? finalFlags.every(Boolean) : finalFlags.some(Boolean));
      return { done: finalDone, waitExpired: !finalDone, elapsedMs: Date.now() - started, agents };
    });
  }

  async subagent(idOrPrefix: string, subagentId: string, opts?: { tail?: number; cursor?: PiTimelineCursor }) {
    const cleanSub = typeof subagentId === "string" ? subagentId.trim() : "";
    if (!cleanSub || cleanSub === "null" || cleanSub === "undefined") throw new Error("subagentId is required");
    return this.withClient(async (client) => {
      const parent = await this.resolveAgentRecord(client, idOrPrefix);
      const parentId = String(parent.id);
      const limit = Math.max(1, Math.min(100, opts?.tail ?? 20));
      const tl = await client.fetchProviderSubagentTimeline(
        parentId,
        cleanSub,
        opts?.cursor ? { direction: "after", cursor: opts.cursor, limit } : { direction: "tail", limit },
      );
      return {
        parentAgentId: parentId,
        subagentId: cleanSub,
        epoch: tl.epoch,
        nextCursor: tl.endCursor ?? opts?.cursor ?? null,
        items: tl.entries.map((e) => foldTimelineItem(e.seqStart, e.item, e.timestamp)),
      };
    }, { retryable: true });
  }

  private formatSpawnResult(summary: PiAgentSummary, deduplicated: boolean, createdWorktree: boolean): PiSpawnResult {
    return {
      id: summary.id,
      shortId: summary.shortId,
      status: summary.status,
      cwd: summary.cwd,
      workspaceId: summary.workspaceId,
      deduplicated,
      createdWorktree,
      agent: summary,
    };
  }

  async spawn(opts: PiSpawnOptions): Promise<PiSpawnResult> {
    const prompt = typeof opts?.prompt === "string" ? opts.prompt.trim() : "";
    if (!prompt) throw new Error("vps.pi.spawn requires a non-empty prompt");
    if (opts.workspaceId?.trim() && opts.worktree) {
      throw new Error("vps.pi.spawn cannot specify both workspaceId and worktree");
    }

    const worktreeSpec = opts.worktree ? this.parseWorktreeSpec(opts.worktree, opts.cwd, opts.target) : null;
    const baseCwd = worktreeSpec ? worktreeSpec.baseCwd : this.resolveLocalCwd(opts.cwd, opts.target);
    const images = this.resolveImages(opts.images, baseCwd, opts.target);
    const userEnv = opts.env ? validateEnvMap(opts.env) : {};
    const mergedEnv: Record<string, string> = {
      TMPDIR: this.config.tmpDir,
      SQLITE_TMPDIR: this.config.tmpDir,
      PI_SUBAGENTS_TEMP_ROOT: this.piSubagentsTmpDir,
      ...userEnv,
    };
    const userLabels = validateSpawnLabels(opts.labels);
    const autoApprove = opts.autoApprove !== false;
    const idempKey = opts.key?.trim() || undefined;
    const attemptKey = randomUUID();

    const runCreate = (): Promise<PiSpawnResult> =>
      this.withClient(async (client) => {
        if (idempKey) {
          const cachedId = this.keyToAgentId.get(idempKey);
          if (cachedId) {
            const direct = await client.fetchAgent({ agentId: cachedId });
            if (direct?.agent) {
              const s = summarizeAgent(direct.agent);
              if (!s.archivedAt && s.labels.mcp_key === idempKey) {
                if (s.autoApprove) { this.managedAutoApproveIds.add(s.id); this.mountAutoApproverForWritePath(client); }
                this.rememberAgent(direct.agent);
                return this.formatSpawnResult(s, true, false);
              }
            }
            this.keyToAgentId.delete(idempKey);
          }

          let existingHit: PiAgentSummary | null = null;
          await this.scanAgentHistory(client, (raw) => {
            const s = summarizeAgent(raw);
            if (!s.archivedAt && s.labels.mcp_key === idempKey) {
              existingHit = s;
              return true;
            }
          });
          if (existingHit) {
            const hit: PiAgentSummary = existingHit;
            if (hit.autoApprove) { this.managedAutoApproveIds.add(hit.id); this.mountAutoApproverForWritePath(client); }
            return this.formatSpawnResult(hit, true, false);
          }
        }

        const { model, thinking } = await this.normalizeModelAndThinking(client, opts.model, opts.thinking, baseCwd);
        const labels: Record<string, string> = {
          ...userLabels,
          caller: "vps-mcp",
          mcp_auto_approve: autoApprove ? "true" : "false",
          ...(idempKey ? { mcp_key: idempKey } : {}),
        };
        const baseAgentPayload: Record<string, unknown> = {
          provider: "pi",
          cwd: baseCwd,
          ...(opts.title ? { title: opts.title } : {}),
          ...(model ? { model } : {}),
          ...(thinking ? { thinkingOptionId: thinking } : {}),
          initialPrompt: prompt,
          ...(opts.outputSchema ? { outputSchema: opts.outputSchema } : {}),
          ...(images ? { images } : {}),
          env: mergedEnv,
          labels,
        };

        if (worktreeSpec) {
          const wsTitle = worktreeSpec.title ?? opts.title;
          let partialWsId: string | undefined;
          let partialWtDir: string | undefined;
          let created: Awaited<ReturnType<PaseoDriver["createWorkspace"]>>;
          try {
            created = await client.createWorkspace({
              source: worktreeSpec.source,
              ...(wsTitle ? { title: wsTitle } : {}),
              ...(opts.background !== undefined ? { background: opts.background } : {}),
              idempotencyKey: attemptKey,
              agent: baseAgentPayload,
              onEvent: (snap: Record<string, unknown>) => {
                if (typeof snap?.workspaceId === "string" && snap.workspaceId) partialWsId = snap.workspaceId;
                const wsObj = snap?.workspace as Record<string, unknown> | undefined;
                if (typeof wsObj?.id === "string" && wsObj.id) partialWsId = wsObj.id;
                if (typeof wsObj?.workspaceDirectory === "string" && wsObj.workspaceDirectory) {
                  partialWtDir = expandHome(wsObj.workspaceDirectory);
                }
              },
            });
          } catch (err) {
            await this.rollbackOrphanWorktree(client, partialWsId, partialWtDir);
            throw err;
          }
          if (created.error || !created.workspace || !created.agent) {
            await this.rollbackOrphanWorktree(
              client,
              created.workspace?.id ?? partialWsId,
              created.workspace?.workspaceDirectory ? expandHome(created.workspace.workspaceDirectory) : partialWtDir,
            );
            throw new Error(created.error ?? `Failed to create Paseo worktree workspace and Pi agent for ${baseCwd}`);
          }
          if (autoApprove) this.managedAutoApproveIds.add(String(created.agent.id));
          this.mountAutoApproverForWritePath(client);
          const checkedRaw = await this.autoApproveRecordIfNeeded(client, created.agent);
          this.rememberAgent(checkedRaw);
          return this.formatSpawnResult(summarizeAgent(checkedRaw), false, true);
        }

        const ws = opts.workspaceId?.trim()
          ? { workspaceId: opts.workspaceId.trim(), cwd: baseCwd }
          : await this.ensureDirectoryWorkspace(client, baseCwd, { title: opts.title, background: opts.background });

        const rawAgent = await client.createAgent({
          ...baseAgentPayload,
          cwd: ws.cwd,
          workspaceId: ws.workspaceId,
          idempotencyKey: attemptKey,
          ...(opts.background !== undefined ? { background: opts.background } : {}),
        });
        if (autoApprove) this.managedAutoApproveIds.add(String(rawAgent.id));
        this.mountAutoApproverForWritePath(client);
        const checkedRaw = await this.autoApproveRecordIfNeeded(client, rawAgent);
        this.rememberAgent(checkedRaw);
        return this.formatSpawnResult(summarizeAgent(checkedRaw), false, false);
      }, { retryable: Boolean(idempKey) });

    let created: PiSpawnResult;
    if (idempKey) {
      const existingFlight = this.inflightKeySpawns.get(idempKey);
      if (existingFlight) {
        created = { ...(await existingFlight), deduplicated: true };
      } else {
        const p = runCreate().finally(() => {
          if (this.inflightKeySpawns.get(idempKey) === p) this.inflightKeySpawns.delete(idempKey);
        });
        this.inflightKeySpawns.set(idempKey, p);
        created = await p;
      }
    } else {
      created = await runCreate();
    }

    if (opts.wait) {
      const waited = await this.wait([created.id], { timeoutSec: opts.timeoutSec });
      const latest = waited.agents[0]?.agent ?? created.agent;
      return { ...created, status: latest.status, agent: latest, wait: waited };
    }
    return created;
  }

  async send(idOrPrefix: string, prompt: string, opts?: PiSendOptions): Promise<PiSendResult> {
    const cleanPrompt = typeof prompt === "string" ? prompt.trim() : "";
    if (!cleanPrompt) throw new Error("Message prompt cannot be empty");
    const behavior = opts?.behavior ?? "steer";
    if (behavior !== "steer" && behavior !== "queue" && behavior !== "interrupt") {
      throw new Error(`Invalid behavior "${String(behavior)}" (expected "steer" | "queue" | "interrupt")`);
    }

    let barrier: WaitProgressBarrier | undefined;
    let queueWasHeld = false;
    const sent = await this.withClient(async (client) => {
      const agent = await this.resolveAgentRecord(client, idOrPrefix);
      const agentId = String(agent.id);
      if (summarizeAgent(agent).autoApprove) {
        this.managedAutoApproveIds.add(agentId);
        this.mountAutoApproverForWritePath(client);
      }
      const agentCwd = expandHome(String(agent.cwd ?? ""));
      const images = this.resolveImages(opts?.images, existsSync(agentCwd) ? agentCwd : undefined);

      if (opts?.wait) {
        const [tl, q] = await Promise.all([
          client.fetchAgentTimeline(agentId, { direction: "tail", limit: 1, projection: "projected" }).catch(() => null),
          client.listAgentQueue(agentId).catch(() => ({ held: false, items: [] })),
        ]);
        queueWasHeld = q.held;
        if (tl) barrier = { prevEpoch: tl.epoch, prevSeq: tl.endCursor?.seq ?? -1, sentAtMs: Date.now() };
      }

      const receipt = await client.sendAgentMessage(agentId, cleanPrompt, {
        ...(images ? { images } : {}),
        activeTurnBehavior: behavior,
      });
      return {
        id: agentId,
        shortId: agentId.slice(0, 7),
        behavior,
        deliveryStatus: String(receipt.deliveryStatus ?? "sent"),
        ...(typeof receipt.messageId === "string" ? { messageId: receipt.messageId } : {}),
      } satisfies PiSendResult;
    });

    if (opts?.wait) {
      const useBarrier =
        barrier && !(sent.deliveryStatus === "queued" && queueWasHeld)
          ? new Map<string, WaitProgressBarrier>([[sent.id, barrier]])
          : undefined;
      return { ...sent, wait: await this.wait([sent.id], { timeoutSec: opts.timeoutSec }, useBarrier) };
    }
    return sent;
  }

  async steer(idOrPrefix: string, prompt: string, opts?: Omit<PiSendOptions, "behavior">): Promise<PiSendResult> {
    return this.send(idOrPrefix, prompt, { ...opts, behavior: "steer" });
  }

  async followUp(idOrPrefix: string, prompt: string, opts?: Omit<PiSendOptions, "behavior">): Promise<PiSendResult> {
    if (Array.isArray(prompt)) {
      throw new Error("followUp expects a single prompt string (use sequential send/followUp calls for multiple turns)");
    }
    return this.send(idOrPrefix, prompt, { ...opts, behavior: "queue" });
  }

  async configure(idOrPrefix: string, patch: PiConfigurePatch) {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new Error("configure requires a patch object");
    }
    return this.withClient(async (client) => {
      const agent = await this.resolveAgentRecord(client, idOrPrefix);
      const agentId = String(agent.id);
      const agentCwd = expandHome(String(agent.cwd ?? ""));
      const currentSummary = summarizeAgent(agent);

      if (patch.model !== undefined || patch.thinking !== undefined) {
        const norm = await this.normalizeModelAndThinking(
          client,
          patch.model ?? undefined,
          patch.thinking ?? undefined,
          existsSync(agentCwd) ? agentCwd : undefined,
        );
        if (patch.model !== undefined) {
          await client.setAgentModel(agentId, patch.model === null ? null : (norm.model ?? null), { expectedProvider: "pi" });
        }
        if (patch.thinking !== undefined || (patch.model && (norm.thinking || norm.resetThinking))) {
          const nextThinking = patch.thinking === null || norm.resetThinking ? null : (norm.thinking ?? null);
          await client.setAgentThinkingOption(agentId, nextThinking, { expectedProvider: "pi" });
        }
      }

      if (patch.title !== undefined || patch.labels !== undefined || patch.autoApprove !== undefined) {
        const mergedLabels =
          patch.labels !== undefined || patch.autoApprove !== undefined
            ? mergeConfiguredLabels(currentSummary.labels, patch.labels as Record<string, unknown> | undefined, patch.autoApprove)
            : undefined;
        await client.updateAgent(agentId, {
          ...(patch.title !== undefined ? { name: patch.title } : {}),
          ...(mergedLabels ? { labels: mergedLabels } : {}),
        });
      }

      const refreshed = await client.fetchAgent({ agentId });
      const rawNext = refreshed?.agent ?? agent;
      const nextSummary = summarizeAgent(rawNext);
      if (nextSummary.autoApprove) {
        this.managedAutoApproveIds.add(agentId);
        this.mountAutoApproverForWritePath(client);
      } else {
        this.managedAutoApproveIds.delete(agentId);
        if (this.managedAutoApproveIds.size === 0) this.clearBgSubscription();
      }
      const checked = await this.autoApproveRecordIfNeeded(client, rawNext);
      this.rememberAgent(checked);
      const updatedSummary = summarizeAgent(checked);
      return { id: updatedSummary.id, shortId: updatedSummary.shortId, agent: updatedSummary };
    });
  }

  async permit(idOrPrefix: string, opts: PiPermitOptions) {
    if (!opts || (opts.behavior !== "allow" && opts.behavior !== "deny")) {
      throw new Error('permit requires behavior: "allow" | "deny"');
    }
    return this.withClient(async (client) => {
      const current = await this.resolveAgentRecord(client, idOrPrefix);
      const agentId = String(current.id);
      const pending = Array.isArray(current.pendingPermissions)
        ? (current.pendingPermissions as Array<Record<string, unknown>>)
        : [];
      if (pending.length === 0) {
        throw new Error(`Agent ${agentId.slice(0, 7)} has no pending permission or question requests`);
      }

      let targets: Array<Record<string, unknown>>;
      if (opts.all) {
        targets = pending;
      } else if (opts.requestId?.trim()) {
        const reqNeedle = opts.requestId.trim();
        const hit = pending.find((p) => String(p.id ?? "") === reqNeedle || String(p.id ?? "").startsWith(reqNeedle));
        if (!hit) {
          throw new Error(`Permission request "${reqNeedle}" not found (pending: ${pending.map((p) => String(p.id).slice(0, 8)).join(", ")})`);
        }
        targets = [hit];
      } else if (pending.length === 1) {
        targets = [pending[0]!];
      } else {
        throw new Error(`Multiple pending requests (${pending.map((p) => String(p.id).slice(0, 8)).join(", ")}); specify requestId or all: true`);
      }

      const payload: Record<string, unknown> =
        opts.behavior === "allow"
          ? { behavior: "allow", ...(opts.updatedInput ? { updatedInput: opts.updatedInput } : {}) }
          : {
              behavior: "deny",
              ...(opts.message ? { message: opts.message } : {}),
              ...(opts.interrupt ? { interrupt: true } : {}),
            };

      const resolvedIds = await Promise.all(
        targets.map(async (req) => {
          const rid = String(req.id);
          await client.respondToPermissionAndWait(agentId, rid, payload, PERMIT_RPC_TIMEOUT_MS);
          return rid;
        }),
      );
      return { id: agentId, shortId: agentId.slice(0, 7), behavior: opts.behavior, resolvedRequestIds: resolvedIds };
    });
  }

  async stop(idOrPrefix: string, opts?: { archive?: boolean; delete?: boolean }) {
    return this.withClient(async (client) => {
      const agent = await this.resolveAgentRecord(client, idOrPrefix);
      const agentId = String(agent.id);
      if (String(agent.status) !== "closed") await client.cancelAgent(agentId).catch(() => {});
      if (opts?.delete) {
        await client.deleteAgent(agentId);
        this.managedAutoApproveIds.delete(agentId);
        this.evictAgentId(agentId);
        return { id: agentId, shortId: agentId.slice(0, 7), status: "deleted" as const };
      }
      if (opts?.archive) {
        const arch = await client.archiveAgent(agentId);
        this.managedAutoApproveIds.delete(agentId);
        for (const [k, v] of this.keyToAgentId.entries()) {
          if (v === agentId) this.keyToAgentId.delete(k);
        }
        return { id: agentId, shortId: agentId.slice(0, 7), status: "archived" as const, archivedAt: arch.archivedAt };
      }
      return { id: agentId, shortId: agentId.slice(0, 7), status: "stopped" as const };
    });
  }
}
