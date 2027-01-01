import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createLeanHostClient } from "@getpaseo/client/node";
import type { AppConfig } from "./config.ts";
import type { NodeManifest, PiAgentStatus, PiAgentSummary } from "./types.ts";
export type { PiAgentStatus, PiAgentSummary } from "./types.ts";
type Client = ReturnType<typeof createLeanHostClient>;
type Row = Record<string, any>;
const obj = (v: unknown): Row => (v && typeof v === "object" ? (v as Row) : {});
const normTarget = (t: unknown, cfg?: AppConfig): string => {
  const v = typeof t === "string" ? t : "";
  return !v || v === "local" || v === (cfg?.localNodeId || "local") ||
    (cfg?.localAliases ?? []).includes(v) ? "local" : v;
};
const active = (s: string) => s === "running" || s === "initializing";
const pending = (a: Row) => (a.pendingPermissions ?? []).filter((p: Row) => !p.approved);
const summarize = (v: unknown, target?: string): PiAgentSummary => {
  const a = obj(v), id = String(a.id ?? ""), labels = obj(a.labels) as Record<string, string>;
  return {
    id, shortId: id.slice(0, 7), title: a.title ?? a.name ?? null,
    provider: String(a.provider ?? "pi"), model: a.model ?? null,
    thinking: a.effectiveThinkingOptionId ?? a.thinkingOptionId ?? null,
    status: String(a.status ?? "unknown"), cwd: String(a.cwd ?? ""),
    workspaceId: a.workspaceId ?? null, labels: target ? { ...labels, target } : labels,
    autoApprove: labels.mcp_auto_approve === "true", background: Boolean(a.background),
    pendingPermissions: Array.isArray(a.pendingPermissions) ? a.pendingPermissions : [],
    usage: a.lastUsage ?? null, lastError: typeof a.lastError === "string" ? a.lastError : null,
    createdAt: a.createdAt ?? null, updatedAt: a.updatedAt ?? null,
    archivedAt: a.archivedAt ?? null,
  };
};
const WAIT_OPTS = ["target", "timeoutSec", "mode", "tail", "includeSubagents",
  "compact", "verbose"];
const PI_ALLOWED: Record<string, string[]> = {
  providers: ["target", "cwd", "refresh"],
  models: ["target", "provider", "cwd", "refresh"],
  list: ["target", "includeArchived", "status", "cwd", "limit", "verbose"],
  status: ["target", "tail", "includeSubagents"], subagent: ["target", "tail"],
  wait: WAIT_OPTS,
};
export class PiSupervisor {
  private readonly clients = new Map<string, Client>();
  private readonly agentTargets = new Map<string, string>();
  constructor(
    private readonly config: AppConfig,
    private readonly deps?: { driverFactory?: (endpoint: string, target?: string) => any },
  ) { this.clientFor("local"); }
  private manifestFor(target: string): NodeManifest | null {
    const p = join(this.config.dataDir, "nodes", target + ".json");
    try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; }
  }
  private defaultCwdFor(target: string): string {
    return target === "local" ? this.config.defaultCwd
      : this.manifestFor(target)?.defaultCwd || "/";
  }
  private clientFor(rawTarget?: unknown): { target: string; client: Client } {
    const target = normTarget(rawTarget, this.config), existing = this.clients.get(target);
    if (target.includes("/") || target.includes("\\")) throw new Error("Invalid agent target");
    if (existing) existing.ensureConnected?.();
    if (existing) return { target, client: existing };
    let rawEndpoint = this.config.paseoEndpoint, password: string | undefined;
    if (target !== "local") {
      const m = this.manifestFor(target);
      if (!m?.paseoEndpoint) throw new Error(`Paseo endpoint not configured for target: ${target}`);
      rawEndpoint = m.paseoEndpoint; password = m.paseoPassword ?? undefined;
    }
    const endpoint = rawEndpoint.replace(/^http/, "ws");
    const credPath = join(process.env.PASEO_HOME || join(homedir(), ".paseo"), "local-credential");
    const client: Client = this.deps?.driverFactory
      ? (this.deps.driverFactory(endpoint, target) as Client)
      : target === "local"
        ? createLeanHostClient(endpoint, {
            clientId: "vps-mcp", clientType: "cli",
            localCredential: () => {
              try { return readFileSync(credPath, "utf8").trim() || undefined; }
              catch { return undefined; }
            },
          })
      : createLeanHostClient(endpoint, {
          clientId: `vps-mcp-${target}`, clientType: "cli", password,
        });
    this.clients.set(target, client);
    client.ensureConnected?.();
    return { target, client };
  }
  runTarget(name: string) {
    const { client, target } = this.clientFor(name);
    return { client, target, cwd: this.defaultCwdFor(target) };
  }
  // Injection is host-wide, not a createAgent flag. Never patch a shared host.
  async checkPrompt(client: Client) {
    const { config } = await client.getDaemonConfig();
    if (config.tools?.enabled !== false || config.mcp?.injectIntoAgents !== false) {
      throw new Error("Agent host must disable tool injection before submitting prompts");
    }
  }
  /** Dashboard counts only. A missing Paseo endpoint is not an idle worker. */
  async overview(target: string) {
    try {
      const { client } = this.clientFor(target);
      const counts = { active: 0, attention: 0, total: 0 }, end = Date.now() + 2500;
      const seen = new Set<string>();
      await client.connect?.(); // Background support is advertised during the handshake.
      const includeBackground = client.supportsBackgroundWorkspaces?.() ?? false;
      let cursor: string | undefined;
      while (Date.now() < end) {
        const page = await client.fetchAgents({ timeout: Math.max(1, end - Date.now()),
          includeBackground, page: { limit: 200, cursor } });
        for (const { agent: a } of page.entries) {
          if (a.provider !== "pi" || a.archivedAt || a.status === "closed" || seen.has(a.id)) {
            continue;
          }
          seen.add(a.id);
          counts.total++;
          if (active(a.status)) counts.active++;
          if (pending(a).length) counts.attention++;
        }
        if (!page.pageInfo.hasMore) return counts;
        if (!page.pageInfo.nextCursor || page.pageInfo.nextCursor === cursor) break;
        cursor = page.pageInfo.nextCursor;
      }
      return null;
    } catch { return null; }
  }
  private remember(id: string, target: string): void {
    this.agentTargets.set(id, target); this.agentTargets.set(id.slice(0, 7), target);
  }
  private async resolve(id: string, requestedTarget?: unknown) {
    const hinted = requestedTarget ? normTarget(requestedTarget, this.config)
      : this.agentTargets.get(id) ?? this.agentTargets.get(id.slice(0, 7));
    const cands = hinted ? [hinted] : [...this.clients.keys()];
    let lastErr: Error | undefined;
    for (const name of cands) {
      try {
        const { target, client } = this.clientFor(name), direct = await client.fetchAgent(id);
        if (direct?.agent) {
          this.remember(String((direct.agent as Row).id ?? id), target);
          return { raw: direct.agent as Row, target, client };
        }
        if (id.length < 4) throw new Error("Agent id prefix must contain at least 4 characters");
        const matches = (await client.fetchAgentHistory()).entries.map((e) => e.agent)
          .filter((e) => String(e.id).startsWith(id));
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
      client.listAgentQueue(agent.id).catch(() => null),
      opts.includeSubagents === false ? Promise.resolve(null)
        : client.listProviderSubagents(agent.id).catch(() => null),
    ]);
    const items = timeline.entries.map((e) => ({
      ...e.item, seq: e.seqStart, timestamp: e.timestamp,
    })) as Row[];
    const latest = (type: string): string | null => {
      const hit = [...timeline.entries].reverse().find((e) =>
        e.item.type === type && typeof obj(e.item).text === "string");
      return hit ? String(obj(hit.item).text) : null;
    };
    return {
      id: agent.id, shortId: agent.shortId, status: agent.status, agent,
      activity: {
        epoch: timeline.epoch, nextCursor: timeline.endCursor ?? null,
        runningTools: items.filter((i) => i.type === "tool_call" && i.status === "running"),
        latestThinking: latest("reasoning"), latestAssistantText: latest("assistant_message"),
        items,
      },
      queue: Array.isArray(queue?.items)
        ? { held: queue!.held, count: queue!.items.length, items: queue!.items as Row[] } : null,
      subagents: (children?.subagents ?? []) as Row[],
    };
  }
  async dispatch(method: string, args: unknown[], deadline = Infinity): Promise<unknown> {
    const idx = ["providers", "models", "list"].includes(method) ? 0
      : method === "subagent" ? 2 : 1;
    const val = args[idx], allowed = PI_ALLOWED[method];
    if (allowed && val !== undefined) {
      if (!val || typeof val !== "object" || Array.isArray(val)) {
        throw new TypeError(`pi.${method}: options must be an object`);
      }
      for (const k of Object.keys(val)) if (!allowed.includes(k)) {
        throw new TypeError(`pi.${method}: unknown option "${k}" (allowed: ${allowed.join(", ")})`);
      }
    }
    const opts: Row = { ...obj(val), deadline };
    if (method === "wait" && opts.timeoutSec !== undefined &&
        (!Number.isFinite(opts.timeoutSec) || opts.timeoutSec < 0)) {
      throw new TypeError("Pi wait timeoutSec must be a finite nonnegative number");
    }
    if (opts.provider !== undefined &&
        (typeof opts.provider !== "string" || !opts.provider.trim())) {
      throw new TypeError("provider must be a nonempty string");
    }
    switch (method) {
      case "providers":
      case "models": {
        const { target, client } = this.clientFor(opts.target);
        const cwd = opts.cwd ?? this.defaultCwdFor(target);
        if (opts.refresh) await client.refreshProvidersSnapshot({ cwd });
        if (method === "providers") {
          const { entries } = await client.getProvidersSnapshot({ cwd });
          const providers = entries.map(({ provider, label, enabled, status, error }) =>
            ({ provider, label, enabled, status, error }));
          return { target, providers };
        }
        const provider = opts.provider ?? "pi";
        const res = await client.listProviderModels(provider, { cwd });
        if (res.error) throw new Error(res.error);
        return { target, provider,
          defaultModel: res.models?.find((m) => m.isDefault)?.id ?? null,
          models: res.models ?? [] };
      }
      case "list": {
        const { target, client } = this.clientFor(opts.target);
        const hist = (await client.fetchAgentHistory()).entries;
        let agents = hist.map((e) => summarize(e.agent, target))
          .filter((a) => (opts.includeArchived || !a.archivedAt) &&
            (!opts.status || a.status === opts.status) && (!opts.cwd || a.cwd === opts.cwd));
        for (const a of agents) this.remember(a.id, target);
        if (typeof opts.limit === "number") agents = agents.slice(0, Math.max(0, opts.limit));
        return opts.verbose ? agents : agents.map((a) => ({
          id: a.id, shortId: a.shortId, status: a.status, provider: a.provider,
          model: a.model, cwd: a.cwd,
          title: typeof a.title === "string" ? a.title.slice(0, 80) : a.title,
          updatedAt: a.updatedAt,
        }));
      }
      case "status": {
        const { raw, target, client } = await this.resolve(String(args[0]), opts.target);
        return this.statusOf(raw, target, client, opts);
      }
      case "subagent": {
        const { raw, client } = await this.resolve(String(args[0]), opts.target);
        const res = await client.fetchProviderSubagentTimeline(
          String(raw.id), String(args[1]), { direction: "tail", limit: Number(opts.tail ?? 20) },
        );
        return { parentAgentId: raw.id, subagentId: String(args[1]), epoch: res.epoch,
          nextCursor: res.endCursor ?? null, items: res.rows };
      }
      case "wait": return this.wait(args[0] as string | string[], opts);
      default: throw new Error(`Unsupported vps.pi method: ${method}`);
    }
  }
  private async wait(ids: string | string[], opts: Row) {
    const started = Date.now(), names = Array.isArray(ids) ? ids : [ids];
    if (!names.length || names.some(id => typeof id !== "string" || !id.trim())) {
      throw new TypeError("pi.wait requires at least one agent ID");
    }
    const end = Math.min(opts.deadline, started + Math.min(150, opts.timeoutSec ?? 18) * 1000);
    for (;;) {
      const rows = await Promise.all(names.map(async id => {
        const { raw, target, client } = await this.resolve(id, opts.target);
        const status = String(raw.status), pendingCount = pending(raw).length;
        const terminal = ["idle", "error", "closed"].includes(status);
        const queue = terminal ? await client.listAgentQueue(raw.id).catch(() => null) : null;
        const unknown = terminal ? !Array.isArray(queue?.items) : !active(status);
        const settled = !unknown && !pendingCount && queue?.items.length === 0 &&
          !raw.activeTurn && !raw.nextTurnPending && !raw.backgroundWork?.runningCount;
        return { raw, target, client, status, pendingCount, queue, unknown, settled };
      }));
      const matchedIds = rows.filter(a => a.settled).map(a => a.raw.id);
      const attentionIds = rows.filter(a => a.pendingCount).map(a => a.raw.id);
      const unknownIds = rows.filter(a => a.unknown).map(a => a.raw.id);
      const done = matchedIds.length >= (opts.mode === "all" ? names.length : 1);
      const left = end - Date.now();
      if (!done && !attentionIds.length && !unknownIds.length && left > 0) {
        // Events are hints. Recheck queue state on wake and periodically after a lost event.
        const wake = new AbortController();
        const off = rows.map(a => a.client.subscribe?.(event => {
          if ("agentId" in event && event.agentId === a.raw.id && event.type !== "agent_stream") {
            wake.abort();
          }
        }));
        const reconcile = off.some(Boolean) ? 3000 : 500;
        try { await delay(Math.min(left, reconcile), null, { signal: wake.signal }); }
        catch (e) { if (!wake.signal.aborted) throw e; }
        finally { for (const remove of off) remove?.(); }
        continue;
      }
      const agents = await Promise.all(rows.map(async a => {
        if (opts.compact === false || opts.verbose) {
          return { ...await this.statusOf(a.raw, a.target, a.client, opts), settled: a.settled };
        }
        const timeline = await a.client.fetchAgentTimeline(a.raw.id, {
          direction: "tail", limit: Math.min(8, Number(opts.tail ?? 6)), projection: "projected",
        }).catch(() => null);
        const text = timeline?.entries.findLast(e => e.item.type === "assistant_message");
        const { id, shortId, title, usage, lastError } = summarize(a.raw, a.target);
        return { id, shortId, title, lastError, target: a.target, status: a.status,
          settled: a.settled, ctxTokens: obj(usage).contextWindowUsedTokens ?? null,
          pendingPermissionsCount: a.pendingCount, queueCount: a.queue?.items?.length ?? null,
          lastAssistantTail: obj(text?.item).text?.slice(-400) ?? null };
      }));
      const ready = done || attentionIds.length > 0 || unknownIds.length > 0;
      return { done, ready, waitExpired: !ready, elapsedMs: Date.now() - started,
        matchedIds, attentionIds, unknownIds, agents };
    }
  }
  close(): void {
    for (const c of this.clients.values()) void c.close?.();
    this.clients.clear();
  }
}
