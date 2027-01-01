import { expect, test } from "bun:test";
import { loadConfig } from "../src/config.ts";
import { PiSupervisor } from "../src/pi.ts";
import { Operations } from "../src/operations.ts";
import { CodeModeRunner } from "../src/runner.ts";
import { compileMihomoYaml, defaultEgressPolicy } from "../src/net-policy.ts";
import { waitLoop } from "../bin/vps-pi-wait.ts";

const config = loadConfig({ VPS_MCP_AUTH_MODE: "none", VPS_MCP_DATA_DIR: process.env.TMPDIR });
function fixture() {
  const events = new Set<(e: any) => void>();
  let reads = 0, approvals = 0;
  const client = {
    subscribe(listener: (e: any) => void) {
      events.add(listener);
      return () => events.delete(listener);
    },
    fetchAgent: async (id: string) => {
      reads++;
      return { agent: { id, status: id === "working" ? "running" : "idle",
        pendingPermissions: id === "ask" ? [{ id: "question" }] : [] } };
    },
    fetchAgentTimeline: async () => ({ entries: [] }),
    listProviderSubagents: async () => ({ subagents: [] }),
    listAgentQueue: async (id: string) => {
      if (id === "lost") throw new Error("connection lost");
      return { items: id === "queued" ? [{}] : [] };
    },
    createAgent: async () => ({ id: "managed", status: "running" }),
    respondToPermission: async () => { approvals++; },
    fetchAgents: async ({ page }: any) => page.cursor ? {
      entries: [{ agent: { provider: "pi", id: "question", status: "idle",
        pendingPermissions: [{ id: "waiting" }] } }], pageInfo: { hasMore: false },
    } : {
      entries: [
        { agent: { id: "active", status: "running", provider: "pi", title: "private" } },
        { agent: { id: "other", status: "running", provider: "not-pi" } },
        { agent: { id: "archive", status: "idle", provider: "pi", archivedAt: "yesterday" } },
        { agent: { id: "closed", status: "closed", provider: "pi" } },
      ], pageInfo: { hasMore: true, nextCursor: "next" },
    },
  };
  const pi = new PiSupervisor(config, { driverFactory: () => client });
  const operations = new Operations(config, {} as never, {} as never, pi);
  const runner = new CodeModeRunner({ config, operations });
  return { pi, runner, events, client, reads: () => reads, approvals: () => approvals };
}

test("wait distinguishes attention, queue loss, queued work, and real settlement", async () => {
  const { pi } = fixture();
  const result: any = await pi.dispatch("wait", [["ask", "lost", "queued", "finished"],
    { mode: "all", timeoutSec: 0 }]);
  expect(result.done).toBe(false);
  expect(result.ready).toBe(true);
  expect(result.waitExpired).toBe(false);
  expect(result.matchedIds).toEqual(["finished"]);
  expect(result.attentionIds).toEqual(["ask"]);
  expect(result.unknownIds).toEqual(["lost"]);
  expect(result.agents.map((a: any) => a.settled)).toEqual([false, false, false, true]);
  expect(result.agents[1].queueCount).toBeNull();
  const any: any = await pi.dispatch("wait", [["ask", "finished"], { mode: "any" }]);
  expect(any.done).toBe(true);
  expect(any.attentionIds).toEqual(["ask"]);
  const verbose: any = await pi.dispatch("wait", ["lost", { verbose: true }]);
  expect(verbose.agents[0].queue).toBeNull();
  expect(verbose.unknownIds).toEqual(["lost"]);
  await expect(pi.dispatch("wait", [[], { mode: "all" }])).rejects.toThrow("agent ID");
  await expect(pi.dispatch("wait", ["finished", { timeoutSec: "NaN" }])).rejects.toThrow("timeout");
  pi.close();
});

test("Paseo notification wakes matching wait and is rechecked against current state", async () => {
  const { pi, events, client, reads } = fixture();
  const original = client.fetchAgent;
  const promise = pi.dispatch("wait", ["working", { timeoutSec: 2 }]);
  await Bun.sleep(25);
  expect(events.size).toBe(1);
  for (const listener of events) listener({ type: "agent_update", agentId: "other" });
  await Bun.sleep(15);
  expect(reads()).toBe(1);
  client.fetchAgent = async id => ({ agent: { ...(await original(id)).agent, status: "idle" } });
  for (const listener of [...events]) listener({ type: "agent_update", agentId: "working" });
  const result: any = await promise;
  expect(result.done).toBe(true);
  expect(result.elapsedMs).toBeLessThan(1400);
  expect(reads()).toBe(2);
  expect(events.size).toBe(0);
  pi.close();
});

test("bounded waits return before Code Mode's deadline without cancelling remote work", async () => {
  const { runner, pi, events } = fixture();
  const result: any = await runner.run(`
    return await tools.vps.session_wait({ target: "local", ids: ["working"], timeoutSec: 120 });
  `, { timeoutMs: 750 });
  expect(result.ok).toBe(true);
  expect(result.value.waitExpired).toBe(true);
  expect(result.value.done).toBe(false);
  expect(events.size).toBe(0);
  const help: any = await runner.run("return await api('vps.wait')");
  expect(help.ok).toBe(true);
  const signature = help.output.split("\n")[0];
  expect(signature).toMatch(/^tools\.vps\.wait\(\{/);
  expect(signature).toContain("target:string");
  expect(signature).toContain("ids:string[]");
  expect(signature).toContain("untilPattern?:string");
  expect(signature).toContain("timeoutSec?:integer");
  pi.close();
});

test("CLI checks once at zero and returns attention without waiting the entire interval", async () => {
  const { pi, reads } = fixture();
  for (const timeout of [0, 300]) {
    const result = await waitLoop(pi, { ids: ["ask"], mode: "all", compact: true,
      target: "local", timeout });
    expect(result.attentionIds).toEqual(["ask"]);
    expect(result.done).toBe(false);
  }
  expect(reads()).toBe(2);
  pi.close();
});

test("waiting never auto-approves tools or questions", async () => {
  const { pi, approvals } = fixture();
  const result: any = await pi.dispatch("wait", ["ask", { timeoutSec: 0 }]);
  expect(result.attentionIds).toEqual(["ask"]);
  expect(approvals()).toBe(0);
  pi.close();
});

test("dashboard counts open Pi across pages without exporting history or messages", async () => {
  const { pi } = fixture();
  expect(await pi.overview("local")).toEqual({ active: 1, attention: 1, total: 2 });
  expect(await pi.overview("unconfigured")).toBeNull();
  pi.close();
});

test("Mihomo fixed tunnels use TCP; private data paths remain direct", () => {
  const policy = defaultEgressPolicy();
  const lanes = policy.lanes.map(l => l.localPort ? { ...l, tunnelTarget: "example.com:443" } : l);
  const yaml = compileMihomoYaml({ ...policy, lanes }, { publicUrl: "https://example.org" });
  expect(yaml).toContain("network: [tcp]");
  expect(yaml).not.toContain("tcp, udp");
  expect(yaml.indexOf("IP-CIDR,10.0.0.0/8,DIRECT")).toBeGreaterThan(0);
  expect(yaml.indexOf("IP-CIDR,10.0.0.0/8,DIRECT")).toBeLessThan(yaml.indexOf("MATCH,"));
});
