import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { AppConfig } from "./config.ts";
import type { PiSupervisor } from "./pi.ts";

type Client = ReturnType<PiSupervisor["runTarget"]>["client"];
type Agent = Awaited<ReturnType<Client["createAgent"]>>;
type Input = {
  key: string;
  target: string;
  provider: string;
  model?: string;
  cwd?: string;
  prompt: string;
  title?: string;
};
export interface AgentRun {
  id: string;
  agentId: string;
  target: string;
  provider: string;
  model?: string;
  thinkingOptionId?: string;
  effectiveThinkingOptionId?: string;
  cwd: string;
  state: "queued" | "running" | "completed" | "failed" | "stopped" | "blocked";
  pendingPermissions?: string[];
  stopRequested?: boolean;
  output?: string;
  error?: string;
}
type RecordRow = {
  id: string;
  digest: string;
  promptHash: string;
  run: string;
  canceled: number;
  final: string | null;
};
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const message = (e: unknown) => e instanceof Error ? e.message : String(e);

// Pi passes the entire model selector through Fleet. Only Antigravity reserves a suffix;
// a literal catalog ID (including a colon) always wins over the shorthand.
async function modelOptions(client: Client, provider: string, cwd: string, model?: string) {
  if (provider !== "antigravity" || !model?.includes(":")) return { model };
  const { models, error } = await client.listProviderModels(provider, { cwd });
  if (error) throw new Error(error);
  if (models?.some(m => m.id === model)) return { model };
  const colon = model.lastIndexOf(":");
  const base = model.slice(0, colon), thinkingOptionId = model.slice(colon + 1);
  const entry = models?.find(m => m.id === base);
  if (!entry) throw new Error(`Unknown Antigravity model: ${base}`);
  const options = entry.thinkingOptions?.map(o => o.id) ?? [];
  if (!options.includes(thinkingOptionId)) {
    throw new Error(`Unsupported effort for ${base}: ${thinkingOptionId || "(empty)"}; ` +
      `available: ${options.join(", ") || "none"}`);
  }
  return { model: base, thinkingOptionId };
}

// One dedicated session, one initial prompt. Read the whole projected window once settled;
// never attribute an arbitrary tail (or a later manual turn) to the submitted task.
async function answer(client: Client, run: AgentRun, promptHash: string): Promise<AgentRun> {
  const page = await client.fetchAgentTimeline(run.agentId, {
    direction: "tail", projection: "projected", limit: 0,
  });
  if (page.gap || page.hasOlder || page.hasNewer || page.staleCursor || page.error ||
      (page.agentId && page.agentId !== run.agentId)) {
    throw new Error("Incomplete task timeline");
  }
  const latest = page.agent;
  if (latest && (latest.id !== run.agentId || latest.activeTurn || latest.nextTurnPending ||
      latest.pendingPermissions?.length || latest.lastError || latest.attentionReason === "error" ||
      !["idle", "closed"].includes(latest.status))) {
    throw new Error("Task changed during result lookup; recheck status");
  }
  let found = false, turn: string | undefined;
  const parts: string[] = [];
  const activeTools = new Set<string>();
  for (const { item, turnId } of page.entries) {
    if (item.type === "user_message") {
      const ours = item.clientMessageId ? item.clientMessageId === run.id
        : hash(item.text) === promptHash;
      if (found || !ours) throw new Error("Ambiguous task timeline");
      found = true;
      turn = turnId;
    } else if (item.type === "tool_call") {
      if (item.status === "running") activeTools.add(item.callId);
      else activeTools.delete(item.callId);
    } else if (item.type === "error") {
      return { ...run, state: "failed", error: item.message };
    } else if (item.type === "assistant_message") {
      if (!found || (turn && turnId && turnId !== turn)) {
        throw new Error("Unrelated assistant message");
      }
      turn ??= turnId;
      parts.push(item.text);
    }
  }
  // ACP can report end_turn while a tool is still running. Do not freeze a partial reply.
  if (activeTools.size) return { ...run, state: "running" };
  if (!parts.some(s => s.trim())) throw new Error("No confirmed task answer yet");
  return { ...run, state: "completed", output: parts.join("\n\n") };
}

export class AgentRuns {
  private readonly db: Database;
  constructor(private readonly pi: PiSupervisor, config: AppConfig) {
    mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
    const path = join(config.dataDir, "agent-runs.sqlite");
    this.db = new Database(path);
    chmodSync(path, 0o600);
    this.db.exec(`PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, keyHash TEXT NOT NULL UNIQUE, digest TEXT NOT NULL,
        promptHash TEXT NOT NULL, run TEXT NOT NULL, canceled INTEGER DEFAULT 0, final TEXT
      )`);
  }
  close() { this.db.close(); }

  async start(input: Input): Promise<AgentRun> {
    const { key, target, provider, model, cwd, title, prompt } = input;
    for (const value of [key, target, provider, prompt]) {
      if (typeof value !== "string" || !value.trim()) throw new Error("Missing task input");
    }
    for (const value of [model, cwd, title]) {
      if (value !== undefined && (typeof value !== "string" || !value.trim())) {
        throw new Error("Invalid model, cwd or title");
      }
    }
    const digest = hash(JSON.stringify([target, provider, model, cwd, title, prompt]));
    const keyHash = hash(key);
    const lookup = this.db.query<RecordRow, [string]>("SELECT * FROM runs WHERE keyHash=?");
    const reuse = (row: RecordRow) => {
      if (row.digest !== digest) throw new Error("Task key already used for another request");
      return this.status(row.id);
    };
    const previous = lookup.get(keyHash);
    if (previous) return reuse(previous);
    const host = this.pi.runTarget(target);
    await this.pi.checkPrompt(host.client);
    if (!host.client.supportsBackgroundWorkspaces()) {
      throw new Error("Paseo host does not support background tasks; update the host");
    }
    const selection = await modelOptions(host.client, provider, cwd ?? host.cwd, model);
    // Commit identity before submission. Only the unique insert winner may issue create.
    // The caller-selected UUID also makes an unacknowledged create directly recoverable.
    const id = randomUUID();
    const run: AgentRun = {
      id, agentId: id, target: host.target, provider, ...selection,
      cwd: cwd ?? host.cwd, state: "queued",
    };
    const insert = this.db.query(`INSERT INTO runs(id,keyHash,digest,promptHash,run)
      VALUES(?,?,?,?,?) ON CONFLICT(keyHash) DO NOTHING`);
    if (!insert.run(id, keyHash, digest, hash(prompt), JSON.stringify(run)).changes) {
      return reuse(lookup.get(keyHash)!);
    }
    let agent: Agent | undefined;
    try {
      const create = host.client.createAgent({
        agentId: id, idempotencyKey: id, clientMessageId: id, provider, ...selection,
        cwd: run.cwd, title, initialPrompt: prompt, background: true,
        labels: { caller: "vps-mcp", mcp_run: id, mcp_auto_approve: "false" },
        toolPolicy: { preapproved: [], unmatched: "ask" },
        onEvent: snapshot => {
          if (snapshot.phase !== "failed" || snapshot.outcomeUnknown) return;
          const failed: AgentRun = { ...run, state: "failed",
            error: snapshot.error ?? "Task creation failed" };
          this.db.query("UPDATE runs SET final=? WHERE id=? AND final IS NULL")
            .run(JSON.stringify(failed), id);
        },
      });
      // SDK reconnect recovery has no deadline. Return an ID without abandoning its receipt.
      agent = await Promise.race([create, delay(8000, undefined, { ref: false })]);
      if (!agent?.id) throw new Error("Submission not confirmed; recheck this task ID");
      run.agentId = agent.id;
    } catch (e) {
      if (lookup.get(keyHash)?.final) return this.status(id);
      run.state = "blocked";
      run.error = message(e);
    }
    this.db.query("UPDATE runs SET run=? WHERE id=?").run(JSON.stringify(run), id);
    return agent ? this.inspect(id, false, agent) : run;
  }

  async lookup(key: string) {
    const row = this.db.query<{ id: string }, [string]>(
      "SELECT id FROM runs WHERE keyHash=?",
    ).get(hash(key));
    return row ? this.status(row.id) : null;
  }
  status(id: string) { return this.inspect(id); }
  result(id: string) { return this.inspect(id); }
  stop(id: string) { return this.inspect(id, true); }

  private async inspect(id: string, stop = false, initial?: Agent): Promise<AgentRun> {
    const row = this.db.query<RecordRow, [string]>("SELECT * FROM runs WHERE id=?").get(id);
    if (!row) throw new Error("Unknown task id");
    if (row.final) return JSON.parse(row.final);
    const run: AgentRun = JSON.parse(row.run);
    if (row.canceled) run.stopRequested = true;
    let result: AgentRun;
    try {
      const { client } = this.pi.runTarget(run.target);
      const agent = initial ?? (await client.fetchAgent(run.agentId))?.agent;
      if (!agent || agent.id !== run.agentId || (agent.provider && agent.provider !== run.provider)
          || (agent.labels?.mcp_run && agent.labels.mcp_run !== id)) {
        throw new Error(run.error ?? "Task session not confirmed");
      }
      delete run.error;
      run.effectiveThinkingOptionId = agent.effectiveThinkingOptionId ?? undefined;
      const pending = agent.pendingPermissions?.map(p => p.id) ?? [];
      const busy = agent.status === "running" || agent.status === "initializing" ||
        agent.activeTurn || agent.nextTurnPending || agent.waitingOn ||
        agent.backgroundWork?.runningCount;
      if (agent.status === "error" || agent.lastError || agent.attentionReason === "error") {
        result = { ...run, state: "failed", error: agent.lastError || "Agent failed" };
      } else if (stop && (busy || pending.length) && !row.canceled) {
        await client.cancelAgent(run.agentId);
        this.db.query("UPDATE runs SET canceled=1 WHERE id=?").run(id);
        return this.status(id); // Cancellation acknowledgement alone isn't settlement.
      } else if (pending.length) {
        return { ...run, state: "blocked", pendingPermissions: pending,
          error: "Permission needed" };
      } else if (agent.providerUnavailable) {
        throw new Error("Agent provider unavailable");
      } else if (busy) {
        return { ...run, state: agent.status === "initializing" ? "queued" : "running" };
      } else {
        if (agent.status !== "idle" && agent.status !== "closed") {
          throw new Error("Unknown agent state");
        }
        const queue = await client.listAgentQueue(run.agentId);
        if (!Array.isArray(queue.items) || queue.items.length) {
          throw new Error("Cannot confirm an empty task queue");
        }
        // A requested option is not evidence that the provider actually used it.
        if (!row.canceled && run.thinkingOptionId &&
            (agent.model !== run.model || run.effectiveThinkingOptionId !== run.thinkingOptionId)) {
          throw new Error(`Cannot confirm ${run.model}:${run.thinkingOptionId}; Paseo reports ` +
            `${agent.model ?? "unknown"}:${run.effectiveThinkingOptionId ?? "unknown"}`);
        }
        result = row.canceled ? { ...run, state: "stopped" }
          : await answer(client, run, row.promptHash);
      }
    } catch (e) {
      return { ...run, state: "blocked", error: run.error ?? message(e) };
    }
    if (result.state === "running") return result;
    const save = this.db.query(`UPDATE runs SET final=?
      WHERE id=? AND final IS NULL AND canceled=?`);
    return save.run(JSON.stringify(result), id, row.canceled).changes ? result : this.status(id);
  }
}
