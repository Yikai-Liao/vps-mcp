import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuns } from "../src/agent-runs.ts";
import { loadConfig } from "../src/config.ts";
import { PiSupervisor } from "../src/pi.ts";

const input = {
  key: "task", target: "edge", provider: "custom", model: "pi/opaque:x", prompt: "hello",
};
const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), "runs-"));
  cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
  mkdirSync(join(dataDir, "nodes"));
  writeFileSync(join(dataDir, "nodes/edge.json"), JSON.stringify({
    paseoEndpoint: "ws://edge", defaultCwd: "/remote",
  }));
  const config = { ...loadConfig({ VPS_MCP_AUTH_MODE: "none" }), dataDir };
  const calls: any[] = [], entries: any[] = [];
  const agent: any = { status: "running", pendingPermissions: [] };
  const flags = { tools: { enabled: false }, mcp: { injectIntoAgents: false } };
  const driver = {
    getDaemonConfig: async () => ({ config: flags }),
    supportsBackgroundWorkspaces: () => true,
    getProvidersSnapshot: async () => ({ entries: [{ provider: "custom", status: "ready" }] }),
    listProviderModels: async (id: string) => ({ models: [{ id, isDefault: true }] }),
    createAgent: async (request: any) => {
      calls.push(request);
      return Object.assign(agent, { id: request.agentId ?? "legacy", labels: request.labels,
        provider: request.provider, model: request.model });
    },
    fetchAgent: async () => ({ agent }),
    fetchAgentTimeline: async (_: string, opts: any) => {
      expect(opts.limit).toBe(0);
      return { entries };
    },
    listAgentQueue: async () => ({ items: [] as unknown[] }),
    cancelAgent: async () => {},
  };
  function open() {
    const pi = new PiSupervisor(config, {
      driverFactory: ep => ep === "ws://edge" ? driver : {},
    });
    const runs = new AgentRuns(pi, config);
    cleanup.push(() => { runs.close(); pi.close(); });
    return { pi, runs };
  }
  return { ...open(), open, calls, flags, driver, agent, entries };
}

test("provider discovery without creating a session", async () => {
  const { pi, calls } = fixture();
  const opts = { target: "edge" };
  const explicit = { ...opts, provider: input.provider };
  expect(await pi.dispatch("providers", [opts])).toMatchObject({
    providers: [{ provider: "custom", status: "ready" }],
  });
  expect(await pi.dispatch("models", [explicit])).toMatchObject({ defaultModel: "custom" });
  expect(await pi.dispatch("models", [opts])).toMatchObject({ defaultModel: "pi" });
  expect(calls).toEqual([]);
});

test("enabled host injection fails closed without sending", async () => {
  const { runs, flags, calls } = fixture();
  flags.tools.enabled = true;
  await expect(runs.start(input)).rejects.toThrow("injection");
  flags.tools.enabled = false;
  flags.mcp.injectIntoAgents = true;
  await expect(runs.start(input)).rejects.toThrow("injection");
  flags.mcp.injectIntoAgents = false;
  Reflect.deleteProperty(flags.tools, "enabled");
  await expect(runs.start(input)).rejects.toThrow("injection");
  expect(calls).toHaveLength(0);
});

test("never fall back to visible tasks on an older Paseo host", async () => {
  const { runs, driver, calls } = fixture();
  driver.supportsBackgroundWorkspaces = () => false;
  await expect(runs.start(input)).rejects.toThrow("background");
  expect(await runs.lookup(input.key)).toBeNull();
  expect(calls).toHaveLength(0);
});

test("Antigravity effort is model-specific, confirmed and recoverable", async () => {
  const { runs, driver, agent, open, calls, entries } = fixture();
  const request = { ...input, provider: "antigravity", model: "gemini-helium:xhigh" };
  Object.assign(driver, {
    listProviderModels: async (provider: string, opts: { cwd: string }) => {
      expect([provider, opts.cwd]).toEqual([request.provider, "/remote"]);
      return { models: [
        { id: "gemini-helium", thinkingOptions: [{ id: "high" }, { id: "xhigh" }] },
        { id: "other", thinkingOptions: [{ id: "high" }] },
      ] };
    },
  });
  for (const model of ["other:xhigh", "gemini-helium:", "gemini-helium:typo", "bad:high"]) {
    await expect(runs.start({ ...request, model })).rejects.toThrow(/Unsupported|Unknown/);
  }
  expect(calls).toHaveLength(0);
  const { id } = await runs.start(request);
  expect(calls[0]).toMatchObject({ model: "gemini-helium", thinkingOptionId: "xhigh",
    background: true, initialPrompt: input.prompt });
  await expect(runs.start({ ...request, model: "gemini-helium" })).rejects.toThrow("key");
  agent.status = "idle";
  agent.thinkingOptionId = "xhigh";
  entries.push({ item: { type: "user_message", clientMessageId: id } },
    { item: { type: "assistant_message", text: "done" } });
  const recovered = open().runs;
  driver.listProviderModels = async () => { throw new Error("offline"); };
  for (const effective of [undefined, "high"]) {
    agent.effectiveThinkingOptionId = effective;
    expect(await recovered.start(request)).toMatchObject({ state: "blocked",
      error: expect.stringContaining("Cannot confirm") });
  }
  agent.effectiveThinkingOptionId = "xhigh";
  expect(await recovered.result(id)).toMatchObject({ state: "completed", model: "gemini-helium",
    thinkingOptionId: "xhigh", effectiveThinkingOptionId: "xhigh", output: "done" });
  expect(calls).toHaveLength(1);
});

test("a literal Antigravity model ID wins over the effort shorthand", async () => {
  const { runs, driver, calls } = fixture();
  const model = "literal:high";
  driver.listProviderModels = async () => ({ models: [{ id: model, isDefault: true }] });
  await runs.start({ ...input, provider: "antigravity", model });
  expect(calls[0].model).toBe(model);
  expect(calls[0].thinkingOptionId).toBeUndefined();
});

test("one durable submission across connections, frozen full answer", async () => {
  const { runs, open, calls, entries, agent, pi } = fixture();
  const [a, b] = await Promise.all([runs.start(input), open().runs.start(input)]);
  expect(a.id).toBe(b.id);
  expect(calls[0]).toMatchObject({ agentId: a.id, idempotencyKey: a.id, clientMessageId: a.id,
    initialPrompt: input.prompt, model: input.model, provider: input.provider, cwd: "/remote",
    background: true,
    toolPolicy: { preapproved: [], unmatched: "ask" }, labels: { mcp_auto_approve: "false" } });
  const steer = pi.dispatch("steer", [agent.id, "no", { target: "edge" }]);
  await expect(steer).rejects.toThrow("Unsupported");
  await expect(runs.start({ ...input, prompt: "changed" })).rejects.toThrow("key");
  await expect(runs.start({ ...input, target: "local" })).rejects.toThrow("key");
  agent.status = "idle";
  const text = "reply".repeat(600);
  entries.push({ item: { type: "user_message", clientMessageId: a.id } },
    { item: { type: "assistant_message", text } });
  expect(await runs.result(a.id)).toMatchObject({ state: "completed", output: text });
  entries.push({ item: { type: "assistant_message", text: "unrelated" } });
  expect((await open().runs.start(input)).output).toBe(text);
  expect(calls).toHaveLength(1);
});

test("definitive create failures survive restart without a session", async () => {
  const { runs, driver, open } = fixture();
  driver.createAgent = async req => {
    req.onEvent({ phase: "failed", error: "unsupported model", outcomeUnknown: false });
    throw new Error("create failed");
  };
  const a = await runs.start(input);
  expect(a).toMatchObject({ state: "failed", error: "unsupported model" });
  expect(await open().runs.result(a.id)).toEqual(a);
});

test("lost create receipt recovered by selected ID, no synthetic message", async () => {
  const { runs, driver, calls, open } = fixture();
  const create = driver.createAgent;
  driver.createAgent = async req => {
    await create(req);
    throw new Error("connection lost");
  };
  expect(await runs.lookup(input.key)).toBeNull();
  const a = await runs.start(input);
  expect(a).toMatchObject({ state: "blocked", error: "connection lost" });
  expect(await open().runs.lookup(input.key)).toMatchObject({ id: a.id, state: "running" });
  expect(await open().runs.start(input)).toMatchObject({ id: a.id, state: "running" });
  expect(calls).toHaveLength(1);
});

test("pending permissions, unrelated output and provider failures do not pass", async () => {
  const { agent, runs, entries } = fixture();
  agent.pendingPermissions = [{ id: "ask" }];
  const a = await runs.start(input);
  expect(a).toMatchObject({ state: "blocked", pendingPermissions: ["ask"] });
  agent.pendingPermissions = [];
  agent.status = "idle";
  entries.push({ item: { type: "user_message", clientMessageId: "other" } },
    { item: { type: "assistant_message", text: "unrelated" } });
  expect((await runs.result(a.id)).state).toBe("blocked");
  agent.lastError = "model rejected request";
  expect(await runs.result(a.id)).toMatchObject({ state: "failed", error: agent.lastError });
});

test("even a matching user receipt cannot authorize an unrelated assistant turn", async () => {
  const { runs, agent, entries } = fixture();
  const { id } = await runs.start(input);
  agent.status = "idle";
  entries.push({ turnId: "t1", item: { type: "user_message", clientMessageId: id } },
    { turnId: "t2", item: { type: "assistant_message", text: "other" } });
  expect((await runs.result(id)).state).toBe("blocked");
  entries.pop();
  entries.push({ turnId: "t1", item: { type: "error", message: "bad model" } });
  expect(await runs.result(id)).toMatchObject({ state: "failed", error: "bad model" });
});

test("Antigravity: no second prompt or cancel during an open tool, including recovery", async () => {
  const { runs, driver, agent, calls, entries, open } = fixture();
  const mutations: string[] = [];
  Object.assign(driver, {
    sendAgentMessage: () => mutations.push("prompt"),
    cancelAgent: () => mutations.push("cancel"),
    respondToPermission: () => mutations.push("approve"),
  });
  const request = { ...input, provider: "antigravity", model: "gemini-helium" };
  const { id } = await runs.start(request);
  expect(calls[0].thinkingOptionId).toBeUndefined();
  agent.status = "idle";
  entries.push({ item: { type: "user_message", clientMessageId: id } },
    { item: { type: "assistant_message", text: "Working" } },
    { item: { type: "tool_call", callId: "t", status: "running" } });
  const other = open();
  for (const read of [runs.status(id), other.runs.result(id), other.runs.start(request)]) {
    expect((await read).state).toBe("running");
  }
  entries.push({ item: { type: "tool_call", callId: "t", status: "completed" } },
    { item: { type: "assistant_message", text: "Done" } });
  expect(await runs.result(id)).toMatchObject({ state: "completed", output: "Working\n\nDone" });
  expect(calls).toHaveLength(1);
  expect(mutations).toEqual([]);
});

test("stop requires positive acknowledgement and observed settlement", async () => {
  const { runs, driver, agent, open } = fixture();
  const { id } = await runs.start(input);
  driver.cancelAgent = async () => { throw new Error("offline"); };
  expect(await runs.stop(id)).toMatchObject({ state: "blocked", error: "offline" });
  driver.cancelAgent = async () => {};
  expect(await runs.stop(id)).toMatchObject({ state: "running", stopRequested: true });
  agent.status = "idle";
  driver.listAgentQueue = async () => ({ items: [{}] });
  expect((await runs.status(id)).state).toBe("blocked");
  driver.listAgentQueue = async () => ({ items: [] });
  expect((await open().runs.status(id)).state).toBe("stopped");
});
