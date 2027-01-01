import { expect, test } from "bun:test";
import { loadConfig } from "../src/config.ts";
import { PiSupervisor, type PiAgentSummary, type PiAgentStatus } from "../src/pi.ts";

test("PiSupervisor reads models and agents from the local Paseo daemon", async () => {
  const config = loadConfig({
    PASEO_ENDPOINT: "http://127.0.0.1:6767",
    VPS_MCP_ADMIN_SECRET: "live-test-secret",
    VPS_DEFAULT_CWD: process.cwd(),
  });
  const supervisor = new PiSupervisor(config);
  try {
    const models = await supervisor.dispatch("models", []) as {
      provider: string; models: Array<{ id?: string; modelId?: string }>;
    };
    expect(models.provider).toBe("pi");
    expect(models.models.length).toBeGreaterThan(0);
    const sol = /^(openai|openai-codex)\/gpt-6\.2-sol$/;
    expect(models.models.some(model => sol.test(model.id ?? model.modelId ?? ""))).toBe(true);

    const agents = await supervisor.dispatch("list", [{ limit: 5 }]) as PiAgentSummary[];
    expect(Array.isArray(agents)).toBe(true);
    for (const agent of agents) {
      expect(agent.shortId).toBeString();
      expect(agent.status).toBeString();
    }
    if (agents.length) {
      const status = await supervisor.dispatch("status", [agents[0]!.shortId, { tail: 2 }]) as PiAgentStatus;
      expect(status.id).toBe(agents[0]!.id);
      expect(status.activity).toBeDefined();
      expect(status.queue).toBeDefined();
    }
  } finally {
    supervisor.close();
  }
});
