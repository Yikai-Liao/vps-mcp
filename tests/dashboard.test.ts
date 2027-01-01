import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { createFleetHubApp } from "../src/enroll.ts";
import type { TargetProbe } from "../src/types.ts";
import { TargetFacade } from "../src/target.ts";
import { viewer } from "../bin/fleet-dashboard.ts";

const config = loadConfig({
  VPS_MCP_DATA_DIR: join(tmpdir(), "dashboard-" + crypto.randomUUID()),
  VPS_MCP_ADMIN_SECRET: "mock-admin", VPS_MCP_AUTH_MODE: "none",
  VPS_MCP_CLIPROXY_API_KEY: "not-used",
});
const page = "/fleet/dashboard", api = "/fleet/api/dashboard";
const request = (path: string, init?: RequestInit) => new Request("http://fleet" + path, init);
const admin = (path = api) => request(path, {
  headers: { authorization: "Bearer " + config.adminSecret },
});
const node = (name: string, online: boolean): TargetProbe => ({
  name, online, kind: "edge", tier: "trusted", maxJobs: 10,
  defaultCwd: "/private/path", error: "private cmd", hostname: "private hostname",
});
const unavailable = (name: string, online: boolean | null) => ({
  name, online, mihomo: null, findings: null, pi: null,
});

describe("Fleet dashboard", () => {
  test("local viewer has no administrative routes or cross-origin access", async () => {
    let reads = 0;
    const serve = viewer(8792, async () => ({ count: ++reads }));
    const host = "127.0.0.1:8792";
    const get = (path: string, headers = {}, method = "GET") => serve(new Request(
      `http://${host}${path}`, { headers: { host, ...headers }, method }));
    for (const headers of [{ host: "unexpected" }, { origin: "https://example.com" },
      { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }]) {
      expect((await get(api, headers)).status).toBe(403);
    }
    expect((await get(api, {}, "POST")).status).toBe(403);
    for (const path of ["/fleet", "/mcp", "/fleet/api/nodes", "/enroll/sub.yaml"]) {
      expect((await get(path)).status).toBe(404);
    }
    const html = await (await get(page)).text();
    expect(html).toContain("本机只读");
    expect(html).not.toContain('href="/fleet"');
    expect(reads).toBe(0);
    const response = await get(api, { "sec-fetch-site": "same-origin" });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ count: 1 });
  });

  test("shares Fleet login and cookie, protects data and keeps admin actions", async () => {
    let calls = 0;
    const app = createFleetHubApp(config, { targets: {
      targets: async () => { calls++; return []; }, dispatch: async () => null,
    } });
    expect((await app(request(page))).status).toBe(403);
    expect((await app(request(api))).status).toBe(403);
    expect((await app(request(api, { headers: { authorization: "Bearer wrong" } }))).status)
      .toBe(403);
    expect(calls).toBe(0);
    const login = await app(request(page, { headers: { accept: "text/html" } }));
    const html = await login.text();
    expect(html).toContain('action="/fleet/login"');
    expect(html).toContain('name="next" value="/fleet/dashboard"');
    expect(html).not.toContain(api);
    const submit = (next: string) => app(request("/fleet/login", {
      method: "POST", body: new URLSearchParams({ next, secret: config.adminSecret }),
    }));
    expect((await submit("//other.example")).headers.get("location")).toBe("/fleet");
    const success = await submit(page);
    expect(success.status).toBe(303);
    expect(success.headers.get("location")).toBe(page);
    const headers = { cookie: success.headers.get("set-cookie")!.split(";")[0]! };
    const dashboard = await app(request(page, { headers }));
    expect(dashboard.status).toBe(200);
    expect(dashboard.headers.get("cache-control")).toBe("no-store");
    const body = await dashboard.text();
    expect(body).toContain("机器状态看板");
    expect(body).toContain(api);
    expect(body).not.toContain("/fleet/api/state");
    expect(body).not.toContain(config.adminSecret);
    const data = await app(request(api, { headers }));
    expect(data.status).toBe(200);
    expect(data.headers.get("cache-control")).toBe("no-store");
    expect((await data.json()).nodes).toEqual([]);
    const control = await (await app(admin("/fleet"))).text();
    expect(control).toContain('href="/fleet/dashboard"');
    expect(control).toContain("/fleet/api/state");
    expect(control).toContain("/fleet/api/oauth");
    expect(control).toContain("/fleet/api/policy");
    expect(control.match(/name=csrf/g)).toHaveLength(3);
    expect(control).not.toContain("{{");
  });

  test("only audits online nodes; Pi and old agents degrade independently", async () => {
    const audits: unknown[] = [], piCalls: string[] = [];
    const counts = { active: 1, attention: 2, total: 4 };
    const app = createFleetHubApp(config, {
      targets: {
        targets: async () => [node("one", true), node("old", true), node("down", false)],
        dispatch: async (...args) => {
          audits.push(args);
          return { nodes: [
            { target: "old", ok: false, findings: [], error: "unsupported net.status private",
              mihomo: { running: false } },
            { target: "one", ok: true, findings: [{ detail: "private IP" }],
              mihomo: { running: true, mode: "rule", tunEnabled: false, cfgPath: "private",
                secret: "private", groups: [{ delayMs: 70, now: "private" }, { delayMs: 123 }] } },
          ] };
        },
      },
      pi: { overview: async (name) => {
        piCalls.push(name);
        if (name === "one") throw new Error("private message");
        if (name === "old") return null;
        return { ...counts, message: "private", token: "private", cmd: "private" };
      } },
    });
    const response = await app(admin(api + "?target=never"));
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(audits).toEqual([["net.audit", [{ targets: ["one", "old"] }], []]]);
    expect(piCalls).toEqual(["one", "old", "down"]);
    expect(data).toEqual({ checkedAt: expect.any(String), inventory: "live", nodes: [
      { name: "one", online: true, findings: 1, warnings: ["OTHER"], pi: null,
        mihomo: { running: true, mode: "rule", tunEnabled: false, delayMs: 123 } },
      unavailable("old", true), { ...unavailable("down", false), pi: counts },
    ] });
  });

  test("filters malformed telemetry and distinguishes unreachable from unknown", async () => {
    const app = createFleetHubApp(config, { targets: {
      targets: async () => [node("one", true), node("two", true)],
      dispatch: async () => ({ nodes: [
        { target: "one", ok: true, findings: [], mihomo: { running: false, cfgPath: "private" } },
        { target: "two", ok: true, mihomo: { running: true, mode: "private", tunEnabled: "private",
          groups: [{ delayMs: "private", name: "AI_US", region: "private" }, { delayMs: -1 }] } },
      ] }),
    } });
    expect((await (await app(admin())).json()).nodes).toEqual([
      { name: "one", online: true, pi: null, findings: 0,
        mihomo: { running: false, mode: null, tunEnabled: null, delayMs: null } },
      { name: "two", online: true, pi: null, findings: null,
        mihomo: { running: true, mode: null, tunEnabled: null, delayMs: null } },
    ]);
  });

  test("only known legacy agents get the fixed unit probe; never treat it as an exit test", async () => {
    const probed: string[] = [];
    const hub = {
      async call(name: string, method: string, params: unknown) {
        if (method === "net.status") {
          if (name === "denied") throw new Error("permission denied");
          if (name === "modern") return { mihomo: { running: true, groups: [
            { name: "AI_US", region: "JP", now: "private" },
          ] }, findings: [{ code: "AI_REGION_DRIFT", detail: "private" },
            { code: "AI_REGION_DRIFT" }, { code: "private" }] };
          throw new Error("method not found");
        }
        expect(method).toBe("proc.exec");
        expect(params).toEqual({ cwd: "/", timeoutSec: 2, argv: ["systemctl", "--user", "show",
          "vps-fleet-mihomo.service", "-p", "LoadState,ActiveState"] });
        probed.push(name);
        if (name === "missing") return { exitCode: 0, stdout: "LoadState=not-found\nActiveState=inactive" };
        if (name === "broken") return { exitCode: 1, stdout: "LoadState=loaded\nActiveState=active" };
        return { exitCode: 0, stdout: `private\nLoadState=loaded\nActiveState=${name}\n` };
      },
    };
    const facade = new TargetFacade(config, hub as any);
    const names = ["active", "failed", "missing", "broken", "denied", "modern"];
    const app = createFleetHubApp(config, { targets: {
      targets: async () => names.map(name => node(name, true)), dispatch: facade.dispatch.bind(facade),
    } });
    const snapshot = await (await app(admin())).json() as any;
    expect(probed.sort()).toEqual(["active", "broken", "failed", "missing"]);
    expect(JSON.stringify(snapshot)).not.toContain("private");
    const [up, down, missing, broken, denied, modern] = snapshot.nodes;
    expect(up.mihomo).toEqual({ serviceOnly: true, running: true, mode: null, delayMs: null, tunEnabled: null });
    expect(up.findings).toBeNull();
    expect(down.mihomo.running).toBe(false);
    for (const n of [missing, broken, denied]) expect(n.mihomo).toBeNull();
    expect(modern.mihomo.region).toBe("JP");
    expect(modern.warnings).toEqual(["AI_REGION_DRIFT", "OTHER"]);
    expect(modern.findings).toBe(2);
  });

  test("skips empty audits and does not invent standalone connectivity", async () => {
    let dispatches = 0;
    const dispatch = async () => { dispatches++; };
    const offline = createFleetHubApp(config, { targets: {
      targets: async () => [node("edge", false)], dispatch,
    } });
    expect((await (await offline(admin())).json()).nodes).toEqual([unavailable("edge", false)]);
    const standalone = createFleetHubApp({ ...config, peers: [{ id: "peer", token: "private" }] });
    const data = await (await standalone(admin())).json();
    expect(data.inventory).toBe("unavailable");
    expect(data.nodes).toEqual([unavailable("local", null), unavailable("peer", null)]);
    const failing = createFleetHubApp(config, { targets: {
      targets: async () => { throw new Error("private"); }, dispatch,
    } });
    expect((await (await failing(admin())).json()).nodes).toEqual([unavailable("local", null)]);
    expect(dispatches).toBe(0);
  });

  test("coalesces concurrent requests, retries failed audits on the next refresh", async () => {
    let lists = 0, audits = 0;
    const app = createFleetHubApp(config, { targets: {
      targets: async () => { lists++; return [node("one", true)]; },
      dispatch: async () => { audits++; throw new Error("private command"); },
    } });
    const both = await Promise.all([app(admin()), app(admin())]);
    for (const response of both) {
      expect((await response.json()).nodes).toEqual([unavailable("one", true)]);
    }
    expect([lists, audits]).toEqual([1, 1]);
    await app(admin());
    expect([lists, audits]).toEqual([2, 2]);
  });
});
