import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
// Dynamic import avoids Bun single-file AOT circular hoisting between MCP SDK and Paseo Zod schemas.
import { type AppConfig, resolveTargetPath } from "./config.ts";
import { detectImageMime, type ImageMimeType, type TransportRegistry, validateEnvMap } from "./transport.ts";

/**
 * Stateful Pi subagent & workflow controller backed by the local Paseo daemon.
 *
 * Decisions hidden:
 * - Pools and auto-reconnects a single authenticated Paseo DaemonClient reading live
 *   local-credential tokens on demand, keeping every session co-visible in Paseo UI.
 * - Reuses existing non-archived local Paseo workspaces by canonical directory path
 *   to prevent sidebar pollution, creating managed git worktree workspaces only when
 *   worktree isolation is requested.
 * - Normalizes model specs ("provider/id", "pi/provider/id", bare "id", or ":thinking"
 *   suffixes), short agent ID prefixes, local image attachments, and folds verbose
 *   timeline items + pi-subagent-workflow plugin states into token-bounded snapshots.
 *
 * Caller contract & failure semantics:
 * - Read-only methods (models, list, status, wait, subagent, workflowStep) are safe
 *   inside codemode_read; mutating methods require codemode.
 * - wait() bounds slices to <=20s (default 18s), waking immediately on idle/permission/error
 *   and returning waitExpired:true when still running.
 * - steer/followUp/interrupt explicitly bind Paseo activeTurnBehavior ("steer" | "queue" |
 *   "interrupt") instead of relying on Paseo's human-default "interrupt".
 * - Validates local cwd existence upfront to avoid libuv chdir ENOENT false-positives.
 */

const VALID_THINKING_SUFFIXES = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "default",
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_WAIT_SEC = 20;
const DEFAULT_WAIT_SEC = 18;
const WORKFLOW_PLUGIN_ID = "pi-subagent-workflow";

export interface PiTimelineCursor {
  epoch: string;
  seq: number;
}

export type PiImageInput =
  | string
  | { path: string }
  | { data: string; mimeType: ImageMimeType | string };

export type PiWorktreeInput =
  | boolean
  | string
  | {
      slug?: string;
      mode?: "branch-off" | "checkout-branch" | "checkout-pr";
      newBranch?: string;
      base?: string;
      branch?: string;
      prNumber?: number;
      forge?: string;
      title?: string;
    };

export interface PiSpawnOptions {
  prompt: string;
  cwd?: string;
  model?: string;
  thinking?: string;
  mode?: string;
  title?: string;
  workspaceId?: string;
  worktree?: PiWorktreeInput;
  outputSchema?: Record<string, unknown>;
  images?: PiImageInput[];
  env?: Record<string, string>;
  labels?: Record<string, string>;
  background?: boolean;
  key?: string;
  wait?: boolean;
  timeoutSec?: number;
}

export interface PiSendOptions {
  behavior?: "steer" | "queue" | "interrupt";
  images?: PiImageInput[];
  wait?: boolean;
  timeoutSec?: number;
}

export interface PiConfigurePatch {
  model?: string | null;
  thinking?: string | null;
  mode?: string;
  title?: string;
  labels?: Record<string, string>;
  withdrawQueueId?: string;
  promoteQueueId?: string;
  promoteBehavior?: "steer" | "queue" | "interrupt";
}

export interface PiPermitOptions {
  requestId?: string;
  all?: boolean;
  behavior: "allow" | "deny";
  updatedInput?: Record<string, unknown>;
  message?: string;
  interrupt?: boolean;
}

export interface PiWorkflowTaskItem {
  agent?: string;
  task: string;
  cwd?: string;
  model?: string;
  label?: string;
}

export interface PiWorkflowOptions {
  script?: string;
  workflow?: string;
  tasks?: PiWorkflowTaskItem[];
  args?: Record<string, unknown>;
  asyncChild?: boolean;
  agentId?: string;
  behavior?: "steer" | "queue" | "interrupt";
  cwd?: string;
  model?: string;
  thinking?: string;
  title?: string;
  workspaceId?: string;
  worktree?: PiWorktreeInput;
  labels?: Record<string, string>;
  background?: boolean;
  key?: string;
  wait?: boolean;
  timeoutSec?: number;
}

export interface PiStatusOptions {
  tail?: number;
  cursor?: PiTimelineCursor;
  includeSubagents?: boolean;
  includeWorkflows?: boolean;
}

export interface PiWaitOptions {
  mode?: "any" | "all";
  timeoutSec?: number;
  tail?: number;
  includeSubagents?: boolean;
  includeWorkflows?: boolean;
}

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
      projectDisplayName?: string | null;
      workspaceKind?: string;
      workspaceDirectory?: string | null;
      status?: string;
      archivedAt?: string | null;
      background?: boolean;
    }>;
    pageInfo: { nextCursor?: string | null };
  }>;
  createWorkspace(input: Record<string, unknown>): Promise<{
    workspace?: {
      id: string;
      name?: string | null;
      workspaceDirectory?: string | null;
      workspaceKind?: string;
    } | null;
    error?: string | null;
  }>;
  fetchAgentHistory(opts?: unknown): Promise<{
    entries: Array<{ agent: Record<string, unknown> }>;
    pageInfo: { nextCursor?: string | null };
  }>;
  fetchAgent(opts: { agentId: string }): Promise<{ agent: Record<string, unknown> } | null>;
  createAgent(opts: Record<string, unknown>): Promise<Record<string, unknown>>;
  updateAgent(agentId: string, updates: { name?: string; labels?: Record<string, string> }): Promise<void>;
  setAgentModel(agentId: string, modelId: string | null, opts?: { expectedProvider?: string }): Promise<void>;
  setAgentThinkingOption(
    agentId: string,
    thinkingOptionId: string | null,
    opts?: { expectedProvider?: string },
  ): Promise<unknown>;
  setAgentMode(agentId: string, modeId: string, opts?: { expectedProvider?: string }): Promise<unknown>;
  sendAgentMessage(
    agentId: string,
    text: string,
    opts?: {
      images?: Array<{ data: string; mimeType: string }>;
      activeTurnBehavior?: "steer" | "queue" | "interrupt";
    },
  ): Promise<Record<string, unknown>>;
  cancelAgent(agentId: string): Promise<void>;
  archiveAgent(agentId: string): Promise<{ archivedAt: string }>;
  deleteAgent(agentId: string): Promise<void>;
  fetchAgentTimeline(agentId: string, opts?: Record<string, unknown>): Promise<{
    epoch: string;
    entries: Array<{
      seqStart: number;
      seqEnd?: number;
      timestamp?: string;
      turnId?: string;
      item: Record<string, unknown>;
    }>;
    startCursor: PiTimelineCursor | null;
    endCursor: PiTimelineCursor | null;
    hasOlder?: boolean;
    hasNewer?: boolean;
    agent?: Record<string, unknown> | null;
  }>;
  listAgentQueue(agentId: string): Promise<{ held: boolean; items: Array<Record<string, unknown>> }>;
  withdrawAgentQueueItem(agentId: string, messageId: string): Promise<Record<string, unknown>>;
  promoteAgentQueueItem(
    agentId: string,
    messageId: string,
    behavior: "steer" | "queue" | "interrupt",
  ): Promise<Record<string, unknown>>;
  listProviderSubagents(parentAgentId: string): Promise<{
    subagents: Array<Record<string, unknown>>;
    error: string | null;
  }>;
  fetchProviderSubagentTimeline(
    parentAgentId: string,
    subagentId: string,
    opts?: Record<string, unknown>,
  ): Promise<{
    epoch: string;
    entries: Array<{ seqStart: number; timestamp?: string; item: Record<string, unknown> }>;
    startCursor?: PiTimelineCursor | null;
    endCursor?: PiTimelineCursor | null;
  }>;
  respondToPermissionAndWait(
    agentId: string,
    requestId: string,
    response: Record<string, unknown>,
    timeout?: number,
  ): Promise<Record<string, unknown>>;
  waitForFinish(agentId: string, timeoutMs?: number): Promise<{
    status: "idle" | "error" | "permission" | "timeout";
    final: Record<string, unknown> | null;
    error: string | null;
    lastMessage: string | null;
  }>;
  observePluginRpc?(
    pluginId: string,
    method: string,
    input: unknown,
  ): {
    ready: Promise<unknown>;
    release(): Promise<void>;
  };
  invokePluginRpc?(pluginId: string, method: string, input: unknown): Promise<unknown>;
}

function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

function cap(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}...[+${text.length - maxChars} chars]`;
}

function validateLabels(labels?: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  if (!labels) return out;
  if (typeof labels !== "object" || Array.isArray(labels)) {
    throw new Error("labels must be a plain object mapping string keys to string values");
  }
  for (const [k, v] of Object.entries(labels)) {
    const key = k.trim();
    if (!key) throw new Error("label keys must be non-empty");
    out[key] = String(v ?? "");
  }
  return out;
}

function summarizeAgent(raw: Record<string, unknown>) {
  const id = String(raw.id ?? "");
  const pending = Array.isArray(raw.pendingPermissions)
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
    mode: (raw.currentModeId as string | null | undefined) ?? (raw.modeId as string | null | undefined) ?? null,
    status: String(raw.status ?? "unknown"),
    cwd: expandHome(String(raw.cwd ?? "")),
    workspaceId: raw.workspaceId ? String(raw.workspaceId) : null,
    labels: (raw.labels && typeof raw.labels === "object" ? raw.labels : {}) as Record<string, string>,
    background: Boolean(raw.background),
    backgroundWork: raw.backgroundWork ?? null,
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
      if (typeof detail.output === "string" && detail.output.trim()) {
        outputPreview = cap(detail.output.trim(), 600);
      }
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
  if (type === "reasoning") {
    return {
      seq,
      type: "reasoning" as const,
      text: cap(String(item.text ?? "").trim(), 600),
      timestamp,
    };
  }
  if (type === "assistant_message" || type === "user_message") {
    return {
      seq,
      type: type as "assistant_message" | "user_message",
      text: cap(String(item.text ?? ""), type === "assistant_message" ? 2_000 : 600),
      timestamp,
    };
  }
  if (type === "error" || type === "notification") {
    return {
      seq,
      type,
      level: item.level ? String(item.level) : undefined,
      message: cap(String(item.message ?? ""), 600),
      timestamp,
    };
  }
  if (type === "compaction") {
    return {
      seq,
      type: "compaction" as const,
      status: String(item.status ?? ""),
      preTokens: typeof item.preTokens === "number" ? item.preTokens : undefined,
      timestamp,
    };
  }
  if (type === "plugin") {
    return {
      seq,
      type: "plugin" as const,
      pluginId: String(item.pluginId ?? ""),
      kind: String(item.kind ?? ""),
      data: item.data,
      timestamp,
    };
  }
  return { seq, type, timestamp };
}

export class PiSupervisor {
  private readonly config: AppConfig;
  private readonly transports: TransportRegistry;
  private readonly injectedDriver?: PaseoDriver;
  private clientPromise: Promise<PaseoDriver> | null = null;
  private liveClient: PaseoDriver | null = null;
  private readonly inflightKeySpawns = new Map<string, Promise<unknown>>();
  private readonly clientId = `cid_vpsmcp_${randomUUID().replace(/-/g, "").slice(0, 16)}`;

  constructor(config: AppConfig, transports: TransportRegistry, opts?: { driver?: PaseoDriver }) {
    this.config = config;
    this.transports = transports;
    this.injectedDriver = opts?.driver;
  }

  close(): void {
    const c = this.liveClient;
    this.liveClient = null;
    this.clientPromise = null;
    if (c && !this.injectedDriver) {
      void c.close().catch(() => {});
    }
  }

  private readLocalCredential(): string | undefined {
    const credPath = join(this.config.paseoHome, "local-credential");
    try {
      const tok = readFileSync(credPath, "utf8").trim();
      return tok.length > 0 ? tok : undefined;
    } catch {
      return undefined;
    }
  }

  private async getClient(): Promise<PaseoDriver> {
    if (this.injectedDriver) {
      if (!this.injectedDriver.isConnected) {
        await this.injectedDriver.connect();
      }
      return this.injectedDriver;
    }
    if (this.liveClient && this.liveClient.isConnected) {
      return this.liveClient;
    }
    if (this.clientPromise) {
      return this.clientPromise;
    }

    const connectTask = (async (): Promise<PaseoDriver> => {
      if (this.liveClient) {
        await this.liveClient.close().catch(() => {});
        this.liveClient = null;
      }
      let createHostClient: typeof import("@getpaseo/client/node").createHostClient;
      if (typeof __PASEO_PREBUNDLED__ !== "undefined" && __PASEO_PREBUNDLED__) {
        ({ createHostClient } = await import("../.tmp/paseo-client.mjs"));
      } else {
        const spec = "@getpaseo/client/node";
        ({ createHostClient } = await import(spec));
      }
      const rawClient = createHostClient(this.config.paseoEndpoint, {
        clientId: this.clientId,
        clientType: "cli",
        clientInfo: { appKind: "cli", platform: "linux", name: "vps-mcp" },
        ...(this.config.paseoPassword ? { password: this.config.paseoPassword } : {}),
        localCredential: () => this.readLocalCredential(),
        connectTimeoutMs: 8_000,
        reconnect: { enabled: true },
      }) as unknown as PaseoDriver;

      try {
        await rawClient.connect();
        this.liveClient = rawClient;
        return rawClient;
      } catch (err) {
        await rawClient.close().catch(() => {});
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`Cannot connect to Paseo daemon at ${this.config.paseoEndpoint}: ${msg}`);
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
        this.liveClient = null;
        if (opts?.retryable) {
          const fresh = await this.getClient();
          return fn(fresh);
        }
      }
      throw err;
    }
  }

  private resolveLocalCwd(inputCwd?: string): string {
    const localTarget = this.transports.get("local").config;
    const resolved = resolve(resolveTargetPath(localTarget, inputCwd ?? localTarget.defaultCwd));
    if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
      throw new Error(`Working directory does not exist on local VPS: ${resolved}`);
    }
    return resolved;
  }

  private resolveImages(inputs?: PiImageInput[], cwd?: string): Array<{ data: string; mimeType: string }> | undefined {
    if (!inputs || inputs.length === 0) return undefined;
    const localTarget = this.transports.get("local").config;
    return inputs.map((item, idx) => {
      if (typeof item === "object" && item !== null && "data" in item && typeof item.data === "string") {
        if (!item.mimeType) throw new Error(`images[${idx}] with base64 data requires mimeType`);
        return { data: item.data, mimeType: item.mimeType };
      }
      const rawPath = typeof item === "string" ? item : "path" in item ? item.path : undefined;
      if (!rawPath || typeof rawPath !== "string") {
        throw new Error(`images[${idx}] must be a file path string or { data, mimeType }`);
      }
      const abs = resolveTargetPath(localTarget, rawPath, cwd);
      const st = statSync(abs);
      if (!st.isFile()) throw new Error(`Image path is not a regular file: ${abs}`);
      if (st.size > MAX_IMAGE_BYTES) {
        throw new Error(`Image exceeds 5 MiB limit (${st.size} bytes): ${abs}`);
      }
      const buf = readFileSync(abs);
      const mime = detectImageMime(buf);
      if (!mime) {
        throw new Error(`Unsupported image format for ${abs} (expected PNG, JPEG, GIF, or WebP)`);
      }
      return { data: buf.toString("base64"), mimeType: mime };
    });
  }

  private async normalizeModelAndThinking(
    client: PaseoDriver,
    rawModel?: string | null,
    rawThinking?: string | null,
    cwd?: string,
  ): Promise<{ model?: string; thinking?: string; effortDefault: boolean }> {
    let modelSpec = rawModel?.trim() || undefined;
    let thinkingSpec = rawThinking?.trim() || undefined;

    if (modelSpec?.startsWith("pi/")) {
      modelSpec = modelSpec.slice(3).trim() || undefined;
    }

    if (modelSpec && modelSpec.includes(":")) {
      const colonIdx = modelSpec.lastIndexOf(":");
      const suffix = modelSpec.slice(colonIdx + 1).trim().toLowerCase();
      if (VALID_THINKING_SUFFIXES.has(suffix)) {
        if (thinkingSpec && thinkingSpec.toLowerCase() !== suffix) {
          throw new Error(
            `Conflicting thinking levels: model suffix specifies "${suffix}" while thinking specifies "${thinkingSpec}"`,
          );
        }
        thinkingSpec = suffix;
        modelSpec = modelSpec.slice(0, colonIdx).trim() || undefined;
      }
    }

    if (modelSpec && !modelSpec.includes("/")) {
      const catalog = await client.listProviderModels("pi", cwd ? { cwd } : undefined);
      const models = catalog.models ?? [];
      const exact = models.filter((m) => m.id === modelSpec || m.id.endsWith(`/${modelSpec}`));
      if (exact.length === 1) {
        modelSpec = exact[0]!.id;
      } else if (exact.length > 1) {
        throw new Error(
          `Ambiguous bare model "${modelSpec}"; matching Pi models: ${exact.map((m) => m.id).join(", ")}`,
        );
      } else if (models.length > 0) {
        throw new Error(
          `Unknown Pi model "${modelSpec}". Available models: ${models.map((m) => m.id).join(", ")}`,
        );
      }
    }

    const effortDefault = thinkingSpec?.toLowerCase() === "default";
    return {
      model: modelSpec,
      thinking: effortDefault ? undefined : thinkingSpec,
      effortDefault,
    };
  }

  private async resolveAgentRecord(client: PaseoDriver, idOrPrefix: string): Promise<Record<string, unknown>> {
    const needle = idOrPrefix.trim();
    if (!needle) {
      throw new Error("Agent id (or prefix) is required");
    }
    if (UUID_RE.test(needle)) {
      const direct = await client.fetchAgent({ agentId: needle });
      if (direct?.agent) return direct.agent;
    }

    const all: Array<Record<string, unknown>> = [];
    let cursor: string | undefined;
    do {
      const page = await client.fetchAgentHistory({
        page: { limit: 200, ...(cursor ? { cursor } : {}) },
      });
      for (const entry of page.entries) {
        all.push(entry.agent);
      }
      cursor = page.pageInfo.nextCursor ?? undefined;
    } while (cursor);

    const lower = needle.toLowerCase();
    const exactId = all.find((a) => String(a.id ?? "").toLowerCase() === lower);
    if (exactId) return exactId;

    const prefixMatches = all.filter((a) => String(a.id ?? "").toLowerCase().startsWith(lower));
    if (prefixMatches.length === 1) return prefixMatches[0]!;
    if (prefixMatches.length > 1) {
      throw new Error(
        `Ambiguous agent prefix "${needle}": matches ${prefixMatches.map((a) => String(a.id).slice(0, 8)).join(", ")}`,
      );
    }

    const titleMatches = all.filter(
      (a) => String(a.provider ?? "").startsWith("pi") && String(a.title ?? "").toLowerCase() === lower,
    );
    if (titleMatches.length === 1) return titleMatches[0]!;

    throw new Error(`No Paseo agent found matching "${needle}"`);
  }

  private async ensureWorkspace(
    client: PaseoDriver,
    cwd: string,
    opts: { workspaceId?: string; worktree?: PiWorktreeInput; title?: string; background?: boolean },
  ): Promise<{ workspaceId: string; cwd: string; createdWorktree: boolean }> {
    if (opts.workspaceId?.trim()) {
      return { workspaceId: opts.workspaceId.trim(), cwd, createdWorktree: false };
    }

    if (opts.worktree) {
      const wtObj =
        typeof opts.worktree === "boolean"
          ? {}
          : typeof opts.worktree === "string"
            ? { slug: opts.worktree }
            : opts.worktree;
      const mode = wtObj.mode ?? "branch-off";
      let source: Record<string, unknown> = {
        kind: "worktree",
        cwd,
        ...(wtObj.slug ? { worktreeSlug: wtObj.slug } : {}),
      };
      if (mode === "branch-off") {
        source = {
          ...source,
          action: "branch-off",
          ...(wtObj.newBranch ? { branchName: wtObj.newBranch } : {}),
          ...(wtObj.base ? { baseBranch: wtObj.base } : {}),
        };
      } else if (mode === "checkout-branch") {
        if (!wtObj.branch) throw new Error("worktree.branch is required when mode is checkout-branch");
        source = { ...source, action: "checkout", refName: wtObj.branch };
      } else if (mode === "checkout-pr") {
        if (!wtObj.prNumber || !Number.isInteger(wtObj.prNumber) || wtObj.prNumber <= 0) {
          throw new Error("worktree.prNumber (positive integer) is required when mode is checkout-pr");
        }
        source = {
          ...source,
          action: "checkout",
          checkoutSource: {
            kind: "change_request",
            ...(wtObj.forge ? { forge: wtObj.forge } : {}),
            number: wtObj.prNumber,
          },
        };
      } else {
        throw new Error(`Unsupported worktree mode: ${String(mode)}`);
      }

      const created = await client.createWorkspace({
        source,
        ...(wtObj.title ?? opts.title ? { title: wtObj.title ?? opts.title } : {}),
        ...(opts.background !== undefined ? { background: opts.background } : {}),
      });
      if (!created.workspace) {
        throw new Error(created.error ?? `Failed to create Paseo worktree workspace for ${cwd}`);
      }
      return {
        workspaceId: created.workspace.id,
        cwd: expandHome(created.workspace.workspaceDirectory ?? cwd),
        createdWorktree: true,
      };
    }

    // Reuse an existing non-archived local workspace matching cwd to keep Paseo's sidebar clean.
    let cursor: string | undefined;
    do {
      const page = await client.fetchWorkspaces({
        filter: { includeBackground: true },
        page: { limit: 200, ...(cursor ? { cursor } : {}) },
      });
      for (const w of page.entries) {
        if (w.archivedAt || w.workspaceKind === "worktree" || !w.workspaceDirectory) continue;
        if (Boolean(opts.background) !== Boolean(w.background)) continue;
        if (resolve(expandHome(w.workspaceDirectory)) === cwd) {
          return { workspaceId: w.id, cwd, createdWorktree: false };
        }
      }
      cursor = page.pageInfo.nextCursor ?? undefined;
    } while (cursor);

    const created = await client.createWorkspace({
      source: { kind: "directory", path: cwd },
      ...(opts.title ? { title: opts.title } : {}),
      ...(opts.background !== undefined ? { background: opts.background } : {}),
    });
    if (!created.workspace) {
      throw new Error(created.error ?? `Failed to create Paseo workspace for ${cwd}`);
    }
    return {
      workspaceId: created.workspace.id,
      cwd: expandHome(created.workspace.workspaceDirectory ?? cwd),
      createdWorktree: false,
    };
  }

  private async readAgentWorkflows(client: PaseoDriver, agentId: string): Promise<unknown[] | undefined> {
    if (!client.observePluginRpc) return undefined;
    const sub = client.observePluginRpc(WORKFLOW_PLUGIN_ID, "workflows.watch_agent", { agentId });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const snap = (await Promise.race([
        sub.ready,
        new Promise<null>((r) => {
          timer = setTimeout(() => r(null), 800);
        }),
      ])) as { runs?: unknown[] } | null;
      return Array.isArray(snap?.runs) ? snap.runs : undefined;
    } catch {
      return undefined;
    } finally {
      if (timer) clearTimeout(timer);
      await sub.release().catch(() => {});
    }
  }

  async models(opts?: { cwd?: string; refresh?: boolean }) {
    return this.withClient(async (client) => {
      const cwd = opts?.cwd ? this.resolveLocalCwd(opts.cwd) : undefined;
      if (opts?.refresh && client.refreshProvidersSnapshot) {
        await client.refreshProvidersSnapshot({ providers: ["pi"], ...(cwd ? { cwd } : {}) });
      }
      const res = await client.listProviderModels("pi", cwd ? { cwd } : undefined);
      if (res.error) {
        throw new Error(`Paseo failed to list Pi models: ${res.error}`);
      }
      const models = (res.models ?? []).map((m) => ({
        id: m.id,
        label: m.label,
        isDefault: Boolean(m.isDefault),
        contextWindowMaxTokens: m.contextWindowMaxTokens ?? null,
        defaultThinking: m.defaultThinkingOptionId ?? null,
        thinkingLevels: (m.thinkingOptions ?? []).map((o) => o.id),
      }));
      return {
        provider: "pi",
        defaultModel: models.find((m) => m.isDefault)?.id ?? models[0]?.id ?? null,
        models,
      };
    }, { retryable: true });
  }

  async list(opts?: {
    status?: string;
    cwd?: string;
    workspaceId?: string;
    includeArchived?: boolean;
    allProviders?: boolean;
    limit?: number;
  }) {
    return this.withClient(async (client) => {
      const max = Math.max(1, Math.min(200, opts?.limit ?? 30));
      const filterCwd = opts?.cwd ? this.resolveLocalCwd(opts.cwd) : undefined;
      const items: ReturnType<typeof summarizeAgent>[] = [];
      let cursor: string | undefined;

      do {
        const page = await client.fetchAgentHistory({
          page: { limit: 200, ...(cursor ? { cursor } : {}) },
        });
        for (const entry of page.entries) {
          const s = summarizeAgent(entry.agent);
          if (!opts?.allProviders && !s.provider.startsWith("pi")) continue;
          if (!opts?.includeArchived && s.archivedAt) continue;
          if (opts?.status && s.status !== opts.status) continue;
          if (opts?.workspaceId && s.workspaceId !== opts.workspaceId) continue;
          if (filterCwd && resolve(s.cwd) !== filterCwd) continue;
          items.push(s);
          if (items.length >= max) break;
        }
        cursor = page.pageInfo.nextCursor ?? undefined;
      } while (cursor && items.length < max);

      return items;
    }, { retryable: true });
  }

  async status(idOrPrefix: string, opts?: PiStatusOptions) {
    return this.withClient(async (client) => {
      const rawAgent = await this.resolveAgentRecord(client, idOrPrefix);
      const agentId = String(rawAgent.id);
      const limit = Math.max(1, Math.min(100, opts?.tail ?? 15));

      const [freshAgent, timeline, queueRes, subRes, workflows] = await Promise.all([
        client.fetchAgent({ agentId }).catch(() => ({ agent: rawAgent })),
        client.fetchAgentTimeline(
          agentId,
          opts?.cursor
            ? { direction: "after", cursor: opts.cursor, limit, projection: "projected" }
            : { direction: "tail", limit, projection: "projected" },
        ),
        client.listAgentQueue(agentId).catch(() => ({ held: false, items: [] })),
        opts?.includeSubagents === false
          ? Promise.resolve(null)
          : client.listProviderSubagents(agentId).catch(() => null),
        opts?.includeWorkflows === false
          ? Promise.resolve(undefined)
          : this.readAgentWorkflows(client, agentId),
      ]);

      const agentSummary = summarizeAgent(freshAgent?.agent ?? timeline.agent ?? rawAgent);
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
        agent: agentSummary,
        activity: {
          epoch: timeline.epoch,
          nextCursor: timeline.endCursor ?? opts?.cursor ?? null,
          runningTools,
          latestThinking,
          latestAssistantText,
          items: folded,
        },
        queue: {
          held: queueRes.held,
          count: queueRes.items.length,
          items: queueRes.items,
        },
        ...(subRes && subRes.subagents.length > 0 ? { subagents: subRes.subagents } : {}),
        ...(workflows && workflows.length > 0 ? { workflows } : {}),
      };
    }, { retryable: true });
  }

  async wait(ids: string | string[], opts?: PiWaitOptions) {
    const idList = (Array.isArray(ids) ? ids : [ids]).map((s) => String(s).trim()).filter(Boolean);
    if (idList.length === 0) {
      throw new Error("vps.pi.wait requires at least one agent id");
    }
    const mode = opts?.mode === "all" ? "all" : "any";
    const sliceSec = Math.max(1, Math.min(MAX_WAIT_SEC, opts?.timeoutSec ?? DEFAULT_WAIT_SEC));
    const sliceMs = Math.floor(sliceSec * 1_000);
    const started = Date.now();

    const resolvedIds = await this.withClient(async (client) => {
      const records = await Promise.all(idList.map((raw) => this.resolveAgentRecord(client, raw)));
      return records.map((r) => String(r.id));
    }, { retryable: true });

    const Outcomes = await this.withClient(async (client) => {
      const tasks = resolvedIds.map((agentId) =>
        client
          .waitForFinish(agentId, sliceMs)
          .then((res) => ({
            agentId,
            waitStatus: res.status,
            error: res.error,
            lastMessage: res.lastMessage ? cap(res.lastMessage, 4_000) : null,
          }))
          .catch((err) => ({
            agentId,
            waitStatus: "error" as const,
            error: err instanceof Error ? err.message : String(err),
            lastMessage: null,
          })),
      );

      if (mode === "all") {
        return Promise.all(tasks);
      }
      const first = await Promise.race(tasks);
      return [first];
    });

    const snapshots = await Promise.all(
      resolvedIds.map((id) =>
        this.status(id, {
          tail: opts?.tail ?? 10,
          includeSubagents: opts?.includeSubagents,
          includeWorkflows: opts?.includeWorkflows,
        }),
      ),
    );

    const isSettled = (st: string, pendingCount: number) =>
      st !== "running" || pendingCount > 0;

    const done =
      mode === "all"
        ? snapshots.every((s) => isSettled(s.agent.status, s.agent.pendingPermissions.length))
        : snapshots.some((s) => isSettled(s.agent.status, s.agent.pendingPermissions.length));

    return {
      done,
      waitExpired: !done,
      elapsedMs: Date.now() - started,
      outcomes: Outcomes,
      snapshots,
    };
  }

  async subagent(idOrPrefix: string, subagentId: string, opts?: { tail?: number; cursor?: PiTimelineCursor }) {
    return this.withClient(async (client) => {
      const parent = await this.resolveAgentRecord(client, idOrPrefix);
      const parentId = String(parent.id);
      const cleanSub = subagentId.trim();
      if (!cleanSub) throw new Error("subagentId is required");
      const limit = Math.max(1, Math.min(100, opts?.tail ?? 20));
      const tl = await client.fetchProviderSubagentTimeline(
        parentId,
        cleanSub,
        opts?.cursor
          ? { direction: "after", cursor: opts.cursor, limit }
          : { direction: "tail", limit },
      );
      return {
        parentAgentId: parentId,
        subagentId: cleanSub,
        epoch: tl.epoch,
        nextCursor: tl.endCursor ?? null,
        items: tl.entries.map((e) => foldTimelineItem(e.seqStart, e.item, e.timestamp)),
      };
    }, { retryable: true });
  }

  async workflowStep(runId: string, stepKey: string, opts?: { asyncDir?: string; maxEntries?: number }) {
    return this.withClient(async (client) => {
      if (!client.invokePluginRpc) {
        throw new Error("Paseo client does not support plugin RPC");
      }
      const cleanRun = runId.trim();
      const cleanStep = stepKey.trim();
      if (!cleanRun || !cleanStep) {
        throw new Error("workflowStep requires non-empty runId and stepKey");
      }
      return client.invokePluginRpc(WORKFLOW_PLUGIN_ID, "workflows.get_step_transcript", {
        runId: cleanRun,
        stepKey: cleanStep,
        ...(opts?.asyncDir ? { asyncDir: opts.asyncDir } : {}),
        maxEntries: Math.max(1, Math.min(200, opts?.maxEntries ?? 60)),
      });
    }, { retryable: true });
  }

  async spawn(opts: PiSpawnOptions) {
    const prompt = opts?.prompt?.trim();
    if (!prompt) {
      throw new Error("vps.pi.spawn requires a non-empty prompt");
    }
    const baseCwd = this.resolveLocalCwd(opts.cwd);
    const images = this.resolveImages(opts.images, baseCwd);
    const env = opts.env ? validateEnvMap(opts.env) : undefined;
    const userLabels = validateLabels(opts.labels);

    const idempKey = opts.key?.trim() || undefined;
    const runCreate = () =>
      this.withClient(
        async (client) => {
          if (idempKey) {
            let cursor: string | undefined;
            do {
              const page = await client.fetchAgentHistory({
                page: { limit: 200, ...(cursor ? { cursor } : {}) },
              });
              for (const entry of page.entries) {
                const s = summarizeAgent(entry.agent);
                if (!s.archivedAt && s.labels.mcp_key === idempKey) {
                  return { agent: s, deduplicated: true, createdWorktree: false };
                }
              }
              cursor = page.pageInfo.nextCursor ?? undefined;
            } while (cursor);
          }

      const { model, thinking, effortDefault } = await this.normalizeModelAndThinking(
        client,
        opts.model,
        opts.thinking,
        baseCwd,
      );

      const ws = await this.ensureWorkspace(client, baseCwd, {
        workspaceId: opts.workspaceId,
        worktree: opts.worktree,
        title: opts.title,
        background: opts.background,
      });

      const labels: Record<string, string> = {
        caller: "vps-mcp",
        ...(opts.key?.trim() ? { mcp_key: opts.key.trim() } : {}),
        ...userLabels,
      };

      const rawAgent = await client.createAgent({
        provider: "pi",
        cwd: ws.cwd,
        workspaceId: ws.workspaceId,
        ...(opts.title ? { title: opts.title } : {}),
        ...(opts.mode ? { modeId: opts.mode } : {}),
        ...(model ? { model } : {}),
        ...(thinking ? { thinkingOptionId: thinking } : {}),
        initialPrompt: prompt,
        ...(opts.key?.trim() ? { idempotencyKey: opts.key.trim() } : {}),
        ...(opts.outputSchema ? { outputSchema: opts.outputSchema } : {}),
        ...(images ? { images } : {}),
        ...(env && Object.keys(env).length > 0 ? { env } : {}),
        ...(opts.background !== undefined ? { background: opts.background } : {}),
        labels,
      });

          const summary = summarizeAgent(rawAgent);
          if (effortDefault) {
            await client
              .sendAgentMessage(summary.id, "/effort default", { activeTurnBehavior: "steer" })
              .catch(() => {});
          }
          return { agent: summary, deduplicated: false, createdWorktree: ws.createdWorktree };
        },
        { retryable: Boolean(idempKey) },
      );

    let created: Awaited<ReturnType<typeof runCreate>>;
    if (idempKey) {
      const existingFlight = this.inflightKeySpawns.get(idempKey) as
        | Promise<Awaited<ReturnType<typeof runCreate>>>
        | undefined;
      if (existingFlight) {
        const shared = await existingFlight;
        created = { ...shared, deduplicated: true };
      } else {
        const p = runCreate().finally(() => {
          if (this.inflightKeySpawns.get(idempKey) === p) {
            this.inflightKeySpawns.delete(idempKey);
          }
        });
        this.inflightKeySpawns.set(idempKey, p);
        created = await p;
      }
    } else {
      created = await runCreate();
    }

    if (opts.wait) {
      const waited = await this.wait([created.agent.id], { timeoutSec: opts.timeoutSec });
      return {
        ...created,
        wait: waited,
      };
    }
    return created;
  }

  async send(idOrPrefix: string, prompt: string, opts?: PiSendOptions) {
    const cleanPrompt = prompt?.trim();
    if (!cleanPrompt) {
      throw new Error("Message prompt cannot be empty");
    }
    const behavior = opts?.behavior ?? "steer";
    if (behavior !== "steer" && behavior !== "queue" && behavior !== "interrupt") {
      throw new Error(`Invalid behavior "${String(behavior)}" (expected "steer" | "queue" | "interrupt")`);
    }

    const sent = await this.withClient(async (client) => {
      const agent = await this.resolveAgentRecord(client, idOrPrefix);
      const agentId = String(agent.id);
      const agentCwd = expandHome(String(agent.cwd ?? ""));
      const images = this.resolveImages(opts?.images, existsSync(agentCwd) ? agentCwd : undefined);
      const receipt = await client.sendAgentMessage(agentId, cleanPrompt, {
        ...(images ? { images } : {}),
        activeTurnBehavior: behavior,
      });
      return {
        id: agentId,
        shortId: agentId.slice(0, 7),
        behavior,
        deliveryStatus: receipt.deliveryStatus ?? "sent",
        receipt,
      };
    });

    if (opts?.wait) {
      const waited = await this.wait([sent.id], { timeoutSec: opts.timeoutSec });
      return { ...sent, wait: waited };
    }
    return sent;
  }

  async steer(idOrPrefix: string, prompt: string, opts?: Omit<PiSendOptions, "behavior">) {
    return this.send(idOrPrefix, prompt, { ...opts, behavior: "steer" });
  }

  async followUp(
    idOrPrefix: string,
    prompts: string | string[],
    opts?: Omit<PiSendOptions, "behavior">,
  ) {
    const list = (Array.isArray(prompts) ? prompts : [prompts]).map((p) => String(p ?? "").trim()).filter(Boolean);
    if (list.length === 0) {
      throw new Error("followUp requires at least one non-empty prompt");
    }
    const resolvedId = await this.withClient(
      async (client) => String((await this.resolveAgentRecord(client, idOrPrefix)).id),
      { retryable: true },
    );
    const receipts = [];
    for (let i = 0; i < list.length; i++) {
      const isLast = i === list.length - 1;
      const r = await this.send(resolvedId, list[i]!, {
        images: i === 0 ? opts?.images : undefined,
        behavior: "queue",
        wait: isLast ? opts?.wait : false,
        timeoutSec: opts?.timeoutSec,
      });
      receipts.push(r);
    }
    return Array.isArray(prompts) ? { queuedCount: receipts.length, receipts } : receipts[0]!;
  }

  async interrupt(idOrPrefix: string, prompt?: string, opts?: Omit<PiSendOptions, "behavior">) {
    if (prompt !== undefined && prompt.trim().length > 0) {
      return this.send(idOrPrefix, prompt, { ...opts, behavior: "interrupt" });
    }
    return this.withClient(async (client) => {
      const agent = await this.resolveAgentRecord(client, idOrPrefix);
      const agentId = String(agent.id);
      await client.cancelAgent(agentId);
      const refreshed = await client.fetchAgent({ agentId });
      return {
        id: agentId,
        shortId: agentId.slice(0, 7),
        interrupted: true,
        agent: summarizeAgent(refreshed?.agent ?? agent),
      };
    });
  }

  async configure(idOrPrefix: string, patch: PiConfigurePatch) {
    if (!patch || typeof patch !== "object") {
      throw new Error("configure requires a patch object");
    }
    return this.withClient(async (client) => {
      const agent = await this.resolveAgentRecord(client, idOrPrefix);
      const agentId = String(agent.id);
      const agentCwd = expandHome(String(agent.cwd ?? ""));

      if (patch.model !== undefined || patch.thinking !== undefined) {
        const norm = await this.normalizeModelAndThinking(
          client,
          patch.model ?? undefined,
          patch.thinking ?? undefined,
          existsSync(agentCwd) ? agentCwd : undefined,
        );
        if (patch.model !== undefined) {
          await client.setAgentModel(agentId, patch.model === null ? null : (norm.model ?? null), {
            expectedProvider: "pi",
          });
        }
        if (patch.thinking !== undefined || (patch.model && norm.thinking)) {
          if (norm.effortDefault) {
            await client.sendAgentMessage(agentId, "/effort default", { activeTurnBehavior: "steer" });
          } else {
            await client.setAgentThinkingOption(
              agentId,
              patch.thinking === null ? null : (norm.thinking ?? null),
              { expectedProvider: "pi" },
            );
          }
        }
      }

      if (patch.mode !== undefined) {
        await client.setAgentMode(agentId, patch.mode, { expectedProvider: "pi" });
      }

      if (patch.title !== undefined || patch.labels !== undefined) {
        await client.updateAgent(agentId, {
          ...(patch.title !== undefined ? { name: patch.title } : {}),
          ...(patch.labels !== undefined ? { labels: validateLabels(patch.labels) } : {}),
        });
      }

      let queueOp: Record<string, unknown> | undefined;
      if (patch.withdrawQueueId) {
        queueOp = await client.withdrawAgentQueueItem(agentId, patch.withdrawQueueId);
      } else if (patch.promoteQueueId) {
        queueOp = await client.promoteAgentQueueItem(
          agentId,
          patch.promoteQueueId,
          patch.promoteBehavior ?? "steer",
        );
      }

      const refreshed = await client.fetchAgent({ agentId });
      return {
        agent: summarizeAgent(refreshed?.agent ?? agent),
        ...(queueOp ? { queueOp } : {}),
      };
    });
  }

  async permit(idOrPrefix: string, opts: PiPermitOptions) {
    if (!opts || (opts.behavior !== "allow" && opts.behavior !== "deny")) {
      throw new Error('permit requires behavior: "allow" | "deny"');
    }
    return this.withClient(async (client) => {
      const agent = await this.resolveAgentRecord(client, idOrPrefix);
      const agentId = String(agent.id);
      const refreshed = await client.fetchAgent({ agentId });
      const current = refreshed?.agent ?? agent;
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
          throw new Error(
            `Permission request "${reqNeedle}" not found (pending: ${pending.map((p) => String(p.id).slice(0, 8)).join(", ")})`,
          );
        }
        targets = [hit];
      } else if (pending.length === 1) {
        targets = [pending[0]!];
      } else {
        throw new Error(
          `Multiple pending requests (${pending.map((p) => String(p.id).slice(0, 8)).join(", ")}); specify requestId or all:true`,
        );
      }

      const payload: Record<string, unknown> =
        opts.behavior === "allow"
          ? {
              behavior: "allow",
              ...(opts.updatedInput ? { updatedInput: opts.updatedInput } : {}),
            }
          : {
              behavior: "deny",
              ...(opts.message ? { message: opts.message } : {}),
              ...(opts.interrupt ? { interrupt: true } : {}),
            };

      const resolvedIds: string[] = [];
      for (const req of targets) {
        const rid = String(req.id);
        await client.respondToPermissionAndWait(agentId, rid, payload);
        resolvedIds.push(rid);
      }

      return {
        id: agentId,
        behavior: opts.behavior,
        resolvedRequestIds: resolvedIds,
      };
    });
  }

  async workflow(opts: PiWorkflowOptions) {
    const modeCount = [Boolean(opts?.script), Boolean(opts?.workflow), Boolean(opts?.tasks)].filter(Boolean).length;
    if (modeCount !== 1) {
      throw new Error("vps.pi.workflow requires exactly one of: script (JS body), workflow (path/name), or tasks (parallel list)");
    }

    let subagentPayload: Record<string, unknown>;
    let scriptPath: string | undefined;

    if (opts.script !== undefined) {
      const body = opts.script.trim();
      if (!body) throw new Error("workflow script cannot be empty");
      const wfId = `wf_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
      scriptPath = join(this.config.dataDir, "pi", "workflows", `${wfId}.js`);
      writeFileSync(scriptPath, `${body}\n`, { mode: 0o600 });
      subagentPayload = {
        workflow: scriptPath,
        ...(opts.args ? { args: opts.args } : {}),
        async: Boolean(opts.asyncChild),
      };
    } else if (opts.tasks !== undefined) {
      if (!Array.isArray(opts.tasks) || opts.tasks.length === 0) {
        throw new Error("workflow tasks must be a non-empty array");
      }
      subagentPayload = {
        workflow: "parallel",
        args: {
          tasks: opts.tasks.map((t, i) => {
            if (!t?.task?.trim()) throw new Error(`tasks[${i}].task must be non-empty`);
            return {
              agent: t.agent?.trim() || "general",
              task: t.task,
              ...(t.cwd ? { cwd: this.resolveLocalCwd(t.cwd) } : {}),
              ...(t.model ? { model: t.model } : {}),
              ...(t.label ? { label: t.label } : {}),
            };
          }),
        },
        async: Boolean(opts.asyncChild),
      };
    } else {
      const wfRef = opts.workflow!.trim();
      if (!wfRef) throw new Error("workflow path or resource name cannot be empty");
      subagentPayload = {
        workflow: wfRef,
        ...(opts.args ? { args: opts.args } : {}),
        async: Boolean(opts.asyncChild),
      };
    }

    const coordinatorPrompt = [
      "Execute the `subagent` tool exactly once with the following JSON arguments, wait for its result, and return a concise structured summary of the workflow outcome (do not spawn extra top-level subagents outside this call):",
      "```json",
      JSON.stringify(subagentPayload, null, 2),
      "```",
    ].join("\n");

    if (opts.agentId) {
      const dispatched = await this.send(opts.agentId, coordinatorPrompt, {
        behavior: opts.behavior ?? "queue",
        wait: opts.wait,
        timeoutSec: opts.timeoutSec,
      });
      return {
        ...dispatched,
        ...(scriptPath ? { scriptPath } : {}),
        subagentPayload,
      };
    }

    const spawned = await this.spawn({
      prompt: coordinatorPrompt,
      cwd: opts.cwd,
      model: opts.model,
      thinking: opts.thinking,
      title: opts.title ?? "Pi Workflow",
      workspaceId: opts.workspaceId,
      worktree: opts.worktree,
      labels: { kind: "workflow", ...(opts.labels ?? {}) },
      background: opts.background,
      key: opts.key,
      wait: opts.wait,
      timeoutSec: opts.timeoutSec,
    });
    return {
      ...spawned,
      ...(scriptPath ? { scriptPath } : {}),
      subagentPayload,
    };
  }

  async stop(idOrPrefix: string, opts?: { archive?: boolean; delete?: boolean }) {
    return this.withClient(async (client) => {
      const agent = await this.resolveAgentRecord(client, idOrPrefix);
      const agentId = String(agent.id);
      if (String(agent.status) === "running") {
        await client.cancelAgent(agentId).catch(() => {});
      }
      if (opts?.delete) {
        await client.deleteAgent(agentId);
        return { id: agentId, shortId: agentId.slice(0, 7), status: "deleted" as const };
      }
      if (opts?.archive) {
        const arch = await client.archiveAgent(agentId);
        return {
          id: agentId,
          shortId: agentId.slice(0, 7),
          status: "archived" as const,
          archivedAt: arch.archivedAt,
        };
      }
      return { id: agentId, shortId: agentId.slice(0, 7), status: "stopped" as const };
    });
  }
}
