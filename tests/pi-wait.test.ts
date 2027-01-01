import { describe, expect, test } from "bun:test";
import { PiSupervisor } from "../src/pi.ts";
import { loadConfig } from "../src/config.ts";
import { parseArgs, waitLoop } from "../bin/vps-pi-wait.ts";

const id = "abcdef0123456789";
function fixture(statuses: string[]) {
  let n = 0, timelineCalls = 0;
  const agent = () => ({ id, status: statuses[Math.min(n++, statuses.length - 1)],
    lastUsage: { contextWindowUsedTokens: 42 }, title: "test" });
  const client = {
    ensureConnected() {}, subscribe() {}, close() {},
    fetchAgent: async () => ({ agent: agent() }),
    fetchAgentHistory: async () => ({ entries: [] }),
    listAgentQueue: async () => ({ items: [] }),
    listProviderSubagents: async () => ({ subagents: [] }),
    fetchAgentTimeline: async () => {
      timelineCalls++;
      return { entries: [{ seqStart: 1, timestamp: "now", item: {
        type: "assistant_message", text: "x".repeat(600),
      } }], endCursor: null };
    },
  };
  const supervisor = new PiSupervisor({ ...loadConfig({ VPS_MCP_ADMIN_SECRET: "test-admin-secret", VPS_MCP_AUTH_MODE: "none" }),
    dataDir: "", paseoEndpoint: "ws://localhost" } as any,
  { driverFactory: () => client as any });
  return { supervisor, calls: () => timelineCalls };
}

describe("pi.wait", () => {
  test("compact waits without timeline polling and emits bounded summary", async () => {
    const f = fixture(["running", "running", "idle"]);
    const result: any = await f.supervisor.dispatch("wait", [id, { timeoutSec: 2 }]);
    expect(result.done).toBe(true);
    expect(result.matchedIds).toEqual([id]);
    expect(result.agents[0].settled).toBe(true);
    expect(result.agents[0].ctxTokens).toBe(42);
    expect(result.agents[0].lastAssistantTail.length).toBeLessThanOrEqual(400);
    expect(result.agents[0].activity).toBeUndefined();
    expect(f.calls()).toBe(1);
    f.supervisor.close();
  });
  for (const options of [{ compact: false }, { verbose: true }]) {
    test(`legacy full status ${JSON.stringify(options)}`, async () => {
      const f = fixture(["idle"]);
      const result: any = await f.supervisor.dispatch("wait", [id, { timeoutSec: 1, ...options }]);
      expect(result.agents[0].activity.items.length).toBeGreaterThan(0);
      f.supervisor.close();
    });
  }
});

test("wait CLI parses args and slices waits at 150 seconds", async () => {
  expect(parseArgs(["--mode", "all", "--timeout", "300", id]).timeout).toBe(300);
  expect(parseArgs(["--notify", id]).notify).toBe(true);
  expect(() => parseArgs([id, "--target"])).toThrow("node name");
  const calls: number[] = [];
  const supervisor = { dispatch: async (_: string, args: any[]) => {
    calls.push(args[1].timeoutSec);
    return { done: calls.length === 3, elapsedMs: args[1].timeoutSec * 1000,
      matchedIds: [id], agents: [] };
  } } as any;
  let clock = 0;
  const result = await waitLoop(supervisor, parseArgs(["--timeout", "300", id]),
    () => (clock += 10000));
  expect(calls.length).toBeGreaterThan(1);
  expect(Math.max(...calls)).toBeLessThanOrEqual(150);
  expect(result.done).toBe(true);
});
