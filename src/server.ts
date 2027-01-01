import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { loadConfig, type AppConfig } from "./config.ts";
import { createFleetHubApp } from "./enroll.ts";
import { OAuthProvider } from "./oauth.ts";
import { PiSupervisor } from "./pi.ts";
import { RpcHub } from "./rpc-hub.ts";
import { CodeModeRunner } from "./runner.ts";
import { TargetFacade } from "./target.ts";
const CODEMODE_DOC = [
  "Async JS on the hub (not a sandbox); return a result. inputs is frozen.",
  "Set target and cwd once: t is bound to them (default local). fs/fetch run on the hub.",
  "Discover: return await vps.targets(). Remote: return await t.run('hostname').",
  "Use t.spawn for long jobs, t.pi.spawn for Pi agents. Keep the returned ID.",
  "Signatures: return vps.help('target') or ask for 'pi' or 'net'. Filter results to 24 KiB.",
  "Timeout does not cancel remote work. Check existing IDs before retrying.",
].join("\n");
export function createVpsMcpApp(
  config: AppConfig, deps?: { paseoDriverFactory?: (ep: string) => unknown },
) {
  const oauth = new OAuthProvider(config), hub = new RpcHub(config);
  const targets = new TargetFacade(config, hub);
  const pi = new PiSupervisor(config, { driverFactory: deps?.paseoDriverFactory });
  const runner = new CodeModeRunner({ config, targets, pi });
  const localFleet = createFleetHubApp(config, { oauth, targets, pi });
  const makeMcpServer = (): McpServer => {
    const server = new McpServer({ name: "vps-mcp", version: "1.0.0" });
    server.tool(
      "codemode", CODEMODE_DOC,
      {
        code: z.string(), inputs: z.record(z.string(), z.unknown()).optional(),
        target: z.string().optional(), cwd: z.string().optional(),
        timeout_ms: z.number().optional(), max_output_bytes: z.number().int().min(1024).optional(),
      },
      { readOnlyHint: false, idempotentHint: false, destructiveHint: true, openWorldHint: false },
      async ({ code, inputs, target, cwd, timeout_ms, max_output_bytes }) => {
        const res = (await runner.run(code, {
          inputs, target, cwd, timeoutMs: timeout_ms, maxOutputBytes: max_output_bytes,
        })) as {
          ok: boolean; durationMs: number; error?: string; output: string; logs: string[];
          images: Array<{ dataBase64: string; mimeType: string }>;
        };
        const imgs = res.images.map((i) => ({
          type: "image" as const, data: i.dataBase64, mimeType: i.mimeType,
        }));
        if (!res.ok) {
          const tail = res.logs.length ? "\n--- console ---\n" + res.logs.join("\n") : "";
          return { isError: true, content: [{
            type: "text", text: `Error (${res.durationMs}ms): ${res.error}${tail}`,
          }] };
        }
        return { content: [{ type: "text", text: res.output || "(empty result)" }, ...imgs] };
      },
    );
    return server;
  };
  const handleFetch = async (
    req: Request, serverRef?: Bun.Server<{ nodeId: string; laneId: string }>,
  ): Promise<any> => {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/health") return Response.json({ ok: true });
    const proxy = async (upstream: string): Promise<Response | null> => {
      try {
        const body = req.method === "GET" || req.method === "HEAD" ? undefined : req.body;
        return await fetch(upstream, {
          method: req.method, headers: req.headers, body, redirect: "manual",
          // @ts-expect-error Bun supports streaming request bodies.
          duplex: "half",
        });
      } catch { return null; }
    };
    if (url.pathname.startsWith("/fleet/llm/")) {
      const rest = url.pathname.slice("/fleet/llm".length) + url.search;
      return (await proxy(`http://127.0.0.1:${config.llmGuardPort}${rest}`)) ??
        Response.json({ error: "LLM gateway unavailable" }, { status: 502 });
    }
    if (req.method === "GET" && url.pathname === "/fleet/ws") {
      if (!serverRef) return new Response("Upgrade required", { status: 426 });
      return hub.handleEdgeUpgrade(req, serverRef, req.headers.get("x-fleet-lane") ?? "default");
    }
    if (url.pathname === "/fleet/dashboard" || url.pathname.startsWith("/fleet/api/")) {
      return localFleet(req);
    }
    if (url.pathname === "/enroll.sh" || url.pathname.startsWith("/enroll/") ||
      url.pathname === "/fleet" || url.pathname.startsWith("/fleet/")) {
      if (config.fleetPort > 0 && config.fleetPort !== config.port) {
        const cloned = req.clone();
        const proxied = await proxy(
          `http://${config.fleetHost}:${config.fleetPort}${url.pathname}${url.search}`,
        );
        if (proxied) return proxied;
        return localFleet(cloned);
      }
      return localFleet(req);
    }
    const oauthResponse = await oauth.handleRequest(req, url);
    if (oauthResponse) return oauthResponse;
    if (req.method !== "POST" || (url.pathname !== "/mcp" && url.pathname !== "/")) {
      return new Response("Not found", { status: 404 });
    }
    if (!(await oauth.verifyBearerCluster(req))) return oauth.unauthorizedResponse();
    const { WebStandardStreamableHTTPServerTransport } = await import(
      "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
    );
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined, enableJsonResponse: true,
    });
    const mcpServer = makeMcpServer();
    await mcpServer.connect(transport);
    try { return await transport.handleRequest(req, { parsedBody: await req.json() }); }
    finally { await mcpServer.close(); }
  };
  const close = async (): Promise<void> => { pi.close(); hub.close(); oauth.close(); };
  if (import.meta.main) {
    const servers: Array<ReturnType<typeof Bun.serve>> = [];
    for (const hostname of config.mcpHosts) {
      try {
        servers.push(Bun.serve({
          hostname, port: config.port, fetch: handleFetch, websocket: hub.websocket,
        }));
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (hostname === config.host || code !== "EADDRNOTAVAIL") throw error;
      }
    }
    const shutdown = (): void => {
      for (const s of servers) s.stop(true);
      void close().finally(() => process.exit(0));
    };
    process.once("SIGINT", shutdown); process.once("SIGTERM", shutdown);
  }
  return { config, oauth, hub, targets, pi, runner, handleFetch, close };
}
if (import.meta.main) createVpsMcpApp(loadConfig());
