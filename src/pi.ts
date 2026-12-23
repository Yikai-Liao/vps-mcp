import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createLeanHostClient } from "@getpaseo/client/node";
import type { AppConfig } from "./config.ts";
import type { NodeManifest, PiAgentSummary, PiAgentStatus } from "./types.ts";
export type { PiAgentSummary, PiAgentStatus } from "./types.ts";

type Client = ReturnType<typeof createLeanHostClient>;
type Row = Record<string, any>;
const obj = (v: unknown): Row => v && typeof v === "object" ? v as Row : {};
const normTarget = (t: unknown, config?: AppConfig): string => {
  const value = typeof t === "string" ? t : "";
  return !value || value === "local" || value === (config?.localNodeId || "local") ||
    (config?.localAliases ?? []).includes(value) ? "local" : value;
};

const summarize = (v: unknown, target?: string): PiAgentSummary => {
  const a = obj(v), id = String(a.id ?? ""), labels = obj(a.labels) as Record<string, string>;
  return {
    id, shortId: id.slice(0, 7), title: a.title ?? a.name ?? null,
    provider: String(a.provider ?? "pi"), model: a.model ?? null,
    thinking: a.effectiveThinkingOptionId ?? a.thinkingOptionId ?? null,
    status: String(a.status ?? "unknown"), cwd: String(a.cwd ?? ""),
    workspaceId: a.workspaceId ?? null, labels: target ? { ...labels, target } : labels,
    autoApprove: labels.mcp_auto_approve !== "false", background: Boolean(a.background),
    pendingPermissions: Array.isArray(a.pendingPermissions) ? a.pendingPermissions : [],
    usage: a.lastUsage ?? null, lastError: typeof a.lastError === "string" ? a.lastError : null,
    createdAt: a.createdAt ?? null, updatedAt: a.updatedAt ?? null,
    archivedAt: a.archivedAt ?? null,
  };
};

export class PiSupervisor {
  private readonly clients = new Map<string, Client>();
  private readonly agentTargets = new Map<string, string>();
  private readonly managedAutoApprove = new Map<string, Client>();

  constructor(
    private readonly config: AppConfig,
    private readonly deps?: { driverFactory?: (endpoint: string, target?: string) => any },
  ) {
    this.clientFor("local");
  }

  private manifestFor(target: string): NodeManifest | null {
    const path = join(this.config.dataDir, "nodes", target + ".json");
    try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
  }
  private defaultCwdFor(target: string): string {
    if (target === "local") return this.config.defaultCwd;
    return this.manifestFor(target)?.defaultCwd || "/";
  }

  private clientFor(rawTarget?: unknown): { target: string; client: Client } {
    const target = normTarget(rawTarget, this.config);
    const existing = this.clients.get(target);
    if (existing) { existing.ensureConnected?.(); return { target, client: existing }; }
    let rawEndpoint = this.config.paseoEndpoint, password: string | undefined;
    if (target !== "local") {
      const manifest = this.manifestFor(target);
      if (!manifest?.paseoEndpoint) {
        throw new Error(`Paseo endpoint not configured for target: ${target}`);
      }
      rawEndpoint = manifest.paseoEndpoint;
      password = manifest.paseoPassword ?? undefined;
    }
    const endpoint = rawEndpoint.replace(/^http/, "ws");
    let client: Client;
    if (this.deps?.driverFactory) {
      client = this.deps.driverFactory(endpoint, target) as Client;
    } else if (target === "local") {
      const paseoHome = process.env.PASEO_HOME || join(homedir(), ".paseo");
      const credential = join(paseoHome, "local-credential");
      client = createLeanHostClient(endpoint, {
        clientId: "vps-mcp", clientType: "cli",
        localCredential: () => {
          try { return readFileSync(credential, "utf8").trim() || undefined; }
          catch { return undefined; }
        },
      });
    } else {
      client = createLeanHostClient(endpoint, {
        clientId: "vps-mcp-" + target, clientType: "cli", password,
      });
    }
    client.subscribe?.((event: any) => {
      if (event.type === "agent_permission_request") {
        void this.handlePermissionRequest(event.agentId, event.request, client);
      }
    });
    this.clients.set(target, client);
    client.ensureConnected?.();
    return { target, client };
  }

  async handlePermissionRequest(agentId: string, request: any, via?: Client): Promise<boolean> {
    const client = this.managedAutoApprove.get(agentId) ??
      (via && this.managedAutoApprove.has(agentId) ? via : undefined);
    if (!client || request?.type === "question") return false;
    await client.respondToPermission(agentId, request.requestId, { behavior: "allow" });
    return true;
  }

  private remember(id: string, target: string): void {
    this.agentTargets.set(id, target);
    this.agentTargets.set(id.slice(0, 7), target);
  }

  private async resolve(id: string, requestedTarget?: unknown): Promise<{
    raw: Row; target: string; client: Client;
  }> {
    const hinted = requestedTarget ? normTarget(requestedTarget, this.config)
      : this.agentTargets.get(id) ?? this.agentTargets.get(id.slice(0, 7));
    const candidates = hinted ? [hinted] : ["local", ...[...this.clients.keys()]
      .filter((k) => k !== "local")];
    let lastErr: Error | undefined;
    for (const name of candidates) {
      try {
        const { target, client } = this.clientFor(name);
        const direct = await client.fetchAgent(id);
        if (direct?.agent) {
          this.remember(String((direct.agent as Row).id ?? id), target);
          return { raw: direct.agent as Row, target, client };
        }
        if (id.length < 4) throw new Error("Agent id prefix must contain at least 4 characters");
        const entries = (await client.fetchAgentHistory()).entries.map((e) => e.agent);
        const matches = entries.filter((e) => String(e.id).startsWith(id));
        if (matches.length > 1) {
          throw new Error(`Agent id "${id}" matched ${matches.length} agents`);
        }
        if (matches.length === 1) {
          this.remember(String((matches[0] as Row).id), target);
          return { raw: matches[0] as Row, target, client };
        }
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err));
        if (hinted) throw lastErr;
      }
    }
    throw lastErr ?? new Error(`Agent id "${id}" matched 0 agents`);
  }

  private async statusOf(
    raw: Row, target: string, client: Client, opts: Row = {},
  ): Promise<PiAgentStatus> {
    const agent = summarize(raw, target);
    const limit = Math.max(1, Math.min(200, Number(opts.tail ?? 20)));
    const [timeline, queue, children] = await Promise.all([
      client.fetchAgentTimeline(agent.id, { direction: "tail", limit, projection: "projected" }),
      client.listAgentQueue(agent.id).catch(() => ({ held: false, items: [] })),
      opts.includeSubagents === false ? Promise.resolve(null)
        : client.listProviderSubagents(agent.id).catch(() => null),
    ]);
    const items = timeline.entries.map((entry) => ({
      ...entry.item, seq: entry.seqStart, timestamp: entry.timestamp,
    })) as Row[];
    const latest = (type: string): string | null => {
      const entry = [...timeline.entries].reverse().find((item) =>
        item.item.type === type && typeof obj(item.item).text === "string");
      return entry ? String(obj(entry.item).text) : null;
    };
    return {
      id: agent.id, shortId: agent.shortId, status: agent.status, agent,
      activity: {
        epoch: timeline.epoch, nextCursor: timeline.endCursor ?? null,
        runningTools: items.filter((i) => i.type === "tool_call" && i.status === "running"),
        latestThinking: latest("reasoning"), latestAssistantText: latest("assistant_message"),
        items,
      },
      queue: { held: queue.held, count: queue.items.length, items: queue.items as Row[] },
      subagents: (children?.subagents ?? []) as Row[],
    };
  }

  async dispatch(method: string, args: unknown[]): Promise<unknown> {
    const allowed: Record<string, string[]> = {
      models: ["target", "cwd", "refresh"], list: ["target", "includeArchived", "status", "cwd", "limit", "verbose"],
      status: ["target", "tail", "includeSubagents"], subagent: ["target", "tail"],
      wait: ["target", "timeoutSec", "mode", "tail", "includeSubagents"],
      spawn: ["target", "cwd", "labels", "autoApprove", "key", "model", "thinking", "title", "prompt", "background", "workspaceId", "worktree", "wait", "timeoutSec", "mode", "tail", "includeSubagents"],
      send: ["target", "behavior", "wait", "timeoutSec", "mode", "tail", "includeSubagents"],
      steer: ["target", "wait", "timeoutSec", "mode", "tail", "includeSubagents"],
      followUp: ["target", "wait", "timeoutSec", "mode", "tail", "includeSubagents"],
      configure: ["target", "model", "thinking", "title", "labels", "autoApprove"],
      permit: ["target", "all", "requestId", "behavior", "selectedActionId", "updatedInput", "message"],
      stop: ["target", "delete", "archive"],
    };
    const optionsIndex = ["models", "list", "spawn"].includes(method) ? 0 :
      ["subagent", "send", "steer", "followUp"].includes(method) ? 2 : 1;
    const value = args[optionsIndex];
    if (allowed[method] && value !== undefined) {
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`pi.${method}: options must be an object`);
      for (const key of Object.keys(value)) {
        if (!allowed[method]!.includes(key)) throw new TypeError(`pi.${method}: unknown option "${key}" (allowed: ${allowed[method]!.join(", ")})`);
      }
    }
    switch (method) {
      case "models": {
        const opts = obj(args[0]), { target, client } = this.clientFor(opts.target);
        const cwd = opts.cwd ?? this.defaultCwdFor(target);
        if (opts.refresh) await client.refreshProvidersSnapshot({ cwd });
        const result = await client.listProviderModels("pi", { cwd });
        const defaultModel = result.models?.find((m) => m.isDefault)?.id ?? null;
        return { target, provider: "pi", defaultModel, models: result.models ?? [] };
      }
      case "list": {
        const opts = obj(args[0]), { target, client } = this.clientFor(opts.target);
        let agents = (await client.fetchAgentHistory()).entries
          .map((e) => summarize(e.agent, target))
          .filter((a) => (opts.includeArchived || !a.archivedAt) &&
            (!opts.status || a.status === opts.status) && (!opts.cwd || a.cwd === opts.cwd));
        for (const a of agents) this.remember(a.id, target);
        if (typeof opts.limit === "number") agents = agents.slice(0, Math.max(0, opts.limit));
        if (opts.verbose) return agents;
        return agents.map((a) => ({id:a.id, shortId:a.shortId, status:a.status, model:a.model,
          cwd:a.cwd, title:typeof a.title === "string" ? a.title.slice(0, 80) : a.title, updatedAt:a.updatedAt}));
      }
      case "status": {
        const opts = obj(args[1]);
        const { raw, target, client } = await this.resolve(String(args[0]), opts.target);
        return this.statusOf(raw, target, client, opts);
      }
      case "subagent": {
        const opts = obj(args[2]);
        const { raw, client } = await this.resolve(String(args[0]), opts.target);
        const res = await client.fetchProviderSubagentTimeline(
          String(raw.id), String(args[1]), { direction: "tail", limit: Number(opts.tail ?? 20) },
        );
        return { parentAgentId: raw.id, subagentId: String(args[1]), epoch: res.epoch,
          nextCursor: res.endCursor ?? null, items: res.rows };
      }
      case "wait": return this.wait(args[0] as string | string[], obj(args[1]));
      case "spawn": return this.spawn(obj(args[0]));
      case "send":
      case "steer":
      case "followUp": return this.send(method, String(args[0]), String(args[1]), obj(args[2]));
      case "configure": return this.configure(String(args[0]), obj(args[1]));
      case "permit": return this.permit(String(args[0]), obj(args[1]));
      case "stop": return this.stop(String(args[0]), obj(args[1]));
      default: throw new Error(`Unsupported vps.pi method: ${method}`);
    }
  }

  private async wait(ids: string | string[], opts: Row) {
    const started = Date.now(), names = Array.isArray(ids) ? ids : [ids];
    const timeout = Math.max(0, Math.min(20, Number(opts.timeoutSec ?? 18))) * 1000;
    let agents: PiAgentStatus[] = [];
    while (Date.now() - started < timeout) {
      agents = await Promise.all(names.map(async (id) => {
        const { raw, target, client } = await this.resolve(id, opts.target);
        return this.statusOf(raw, target, client, opts);
      }));
      const settled = agents.map((a) =>
        (!["initializing", "running"].includes(a.status) && a.queue.count === 0) ||
        a.agent.pendingPermissions.some((r) => !r.approved));
      const done = opts.mode === "all" ? settled.every(Boolean) : settled.some(Boolean);
      if (done) return { done: true, waitExpired: false, elapsedMs: Date.now() - started, agents };
      await new Promise((r) => setTimeout(r, 250));
    }
    return { done: false, waitExpired: true, elapsedMs: Date.now() - started, agents };
  }

  private async spawn(input: Row): Promise<Row> {
    const { target, client } = this.clientFor(input.target);
    const labels = { ...obj(input.labels), caller: "vps-mcp", target,
      mcp_auto_approve: String(input.autoApprove !== false),
      ...(input.key ? { mcp_key: input.key } : {}) };
    if (input.key) {
      const dup = (await client.fetchAgentHistory()).entries
        .map((e) => summarize(e.agent, target))
        .find((a) => !a.archivedAt && a.labels.mcp_key === input.key);
      if (dup) {
        this.remember(dup.id, target);
        return { ...dup, target, deduplicated: true, createdWorktree: false, agent: dup };
      }
    }
    let model = typeof input.model === "string" ? input.model.replace(/^pi\//, "") : undefined;
    const suffix = model?.lastIndexOf(":") ?? -1;
    const thinking = input.thinking ?? (suffix > 0 ? model?.slice(suffix + 1) : undefined);
    if (suffix > 0) model = model?.slice(0, suffix);
    const request: Row = {
      provider: "pi", model, cwd: input.cwd ?? this.defaultCwdFor(target), title: input.title,
      thinkingOptionId: thinking, initialPrompt: input.prompt, labels,
      background: input.background ?? false,
    };
    let raw: Row, workspaceId = input.workspaceId ?? null, createdWorktree = false;
    if (input.worktree) {
      const res = await client.createWorkspace({ source: typeof input.worktree === "object"
        ? input.worktree : { cwd: request.cwd }, title: input.title, agent: request });
      if (!res.agent) throw new Error(res.error ?? "Workspace creation failed");
      raw = res.agent as Row; workspaceId = res.workspace?.id ?? null; createdWorktree = true;
    } else {
      if (!workspaceId) {
        const ws = await client.fetchWorkspaces();
        workspaceId = ws.entries.find((w) => w.workspaceDirectory === request.cwd)?.id ?? null;
      }
      raw = await client.createAgent({ ...request, workspaceId: workspaceId ?? undefined }) as Row;
    }
    const agent = summarize(raw, target);
    this.remember(agent.id, target);
    if (input.autoApprove !== false) this.managedAutoApprove.set(agent.id, client);
    const result = { id: agent.id, shortId: agent.shortId, target, status: agent.status,
      cwd: agent.cwd, workspaceId, deduplicated: false, createdWorktree, agent };
    return input.wait ? { ...result, wait: await this.wait(agent.id, { ...input, target }) }
      : result;
  }

  private async send(method: string, id: string, prompt: string, opts: Row) {
    const { raw, target, client } = await this.resolve(id, opts.target);
    const behavior = method === "steer" ? "steer"
      : method === "followUp" ? "queue" : opts.behavior ?? "steer";
    const receipt = await client.sendAgentMessage(String(raw.id), prompt, {
      activeTurnBehavior: behavior,
    });
    const result = { id: raw.id, shortId: String(raw.id).slice(0, 7), target, behavior,
      deliveryStatus: receipt.deliveryStatus ?? "sent", messageId: receipt.messageId };
    return opts.wait ? { ...result, wait: await this.wait(String(raw.id), { ...opts, target }) }
      : result;
  }

  private async configure(id: string, patch: Row) {
    const { raw, target, client } = await this.resolve(id, patch.target);
    if (patch.model !== undefined) {
      await client.setAgentModel(String(raw.id), patch.model, { expectedProvider: "pi" });
    }
    if (patch.thinking !== undefined) {
      await client.setAgentThinkingOption(String(raw.id), patch.thinking, {
        expectedProvider: "pi",
      });
    }
    if (patch.title !== undefined || patch.labels || patch.autoApprove !== undefined) {
      const labels = { ...obj(raw.labels), ...obj(patch.labels) };
      if (patch.autoApprove !== undefined) labels.mcp_auto_approve = String(patch.autoApprove);
      await client.updateAgent(String(raw.id), {
        ...(patch.title !== undefined ? { name: patch.title } : {}), labels,
      });
    }
    const updated = summarize((await client.fetchAgent(String(raw.id)))?.agent ?? raw, target);
    if (updated.autoApprove) this.managedAutoApprove.set(updated.id, client);
    else this.managedAutoApprove.delete(updated.id);
    return { id: updated.id, shortId: updated.shortId, target, agent: updated };
  }

  private async permit(id: string, opts: Row) {
    const { raw, target, client } = await this.resolve(id, opts.target);
    const pending = Array.isArray(raw.pendingPermissions) ? raw.pendingPermissions : [];
    const chosen = opts.all ? pending : pending.filter((item: Row) =>
      !opts.requestId || String(item.id).startsWith(String(opts.requestId)));
    if (!chosen.length) throw new Error("No matching pending permission request");
    const resolvedRequestIds = await Promise.all(chosen.map(async (item: Row) => {
      const response = { behavior: opts.behavior, selectedActionId: opts.selectedActionId,
        updatedInput: opts.updatedInput, message: opts.message };
      await client.respondToPermissionAndWait(String(raw.id), String(item.id), response, 8000);
      return String(item.id);
    }));
    return { id: raw.id, shortId: String(raw.id).slice(0, 7), target, behavior: opts.behavior,
      resolvedRequestIds };
  }

  private async stop(id: string, opts: Row) {
    const { raw, target, client } = await this.resolve(id, opts.target);
    if (!["closed", "idle", "error"].includes(String(raw.status))) {
      await client.cancelAgent(String(raw.id));
    }
    if (opts.delete) await client.deleteAgent(String(raw.id));
    else if (opts.archive) await client.archiveAgent(String(raw.id));
    else {
      this.managedAutoApprove.delete(String(raw.id));
      return { id: raw.id, shortId: String(raw.id).slice(0, 7), target, status: "stopped" };
    }
    this.managedAutoApprove.delete(String(raw.id));
    return { id: raw.id, shortId: String(raw.id).slice(0, 7), target,
      status: opts.delete ? "deleted" : "archived" };
  }

  close(): void {
    for (const client of this.clients.values()) void client.close?.();
    this.clients.clear();
    this.managedAutoApprove.clear();
  }
}
