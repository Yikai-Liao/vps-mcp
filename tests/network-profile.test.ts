import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("roaming omits optional mesh and tariff checks, never listener or region warnings", async () => {
  const dir = mkdtempSync(join(tmpdir(), "profile-"));
  const api = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({
    proxies: {
      PROXY: { type: "Selector", now: "Japan x2" },
      AI_US: { type: "Selector", now: "Hong Kong" },
    },
  }) });
  try {
    for (const [name, text] of Object.entries({ ip: "[]", pgrep: "", "easytier-cli": "",
      ss: "udp UNCONN 0 0 [::]:7890 [::]:*" })) {
      writeFileSync(join(dir, name), `#!/bin/sh\necho '${text}'\n`, { mode: 0o700 });
    }
    async function codes(profile: string) {
      const child = Bun.spawn([process.execPath, "-e", `
        import {handleNetRpc} from './src/agent-net.ts';
        const result = await handleNetRpc('net.status', {});
        console.log(JSON.stringify(result.findings.map(f => f.code)));
      `], { env: { PATH: dir, HOME: dir, FLEET_NET_PROFILE: profile, TMPDIR: dir,
        MIHOMO_API_URL: api.url.origin }, stdout: "pipe" });
      const text = await new Response(child.stdout).text();
      expect(await child.exited).toBe(0);
      return JSON.parse(text);
    }
    const server = await codes("");
    expect(server).toContain("ET_MESH_MISSING");
    expect(server).toContain("HIGH_RATE_EXIT");
    const laptop = await codes("roaming");
    expect(laptop).not.toContain("ET_MESH_MISSING");
    expect(laptop).not.toContain("HIGH_RATE_EXIT");
    expect(laptop).toContain("MIHOMO_LAN_OPEN");
    expect(laptop).toContain("AI_REGION_DRIFT");
  } finally {
    api.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});
