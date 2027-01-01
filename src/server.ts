import { makeMcpServer, tool } from "./mcp.ts";
import { z } from "zod";
import { loadConfig, type AppConfig } from "./config.ts";
import { createFleetHubApp } from "./enroll.ts";
import { OAuthProvider } from "./oauth.ts";
import { PiSupervisor } from "./pi.ts";
import { RpcHub } from "./rpc-hub.ts";
import { Operations } from "./operations.ts";
import { TargetFacade } from "./target.ts";
const jsonError = (error: string, status: number) => Response.json({ error }, { status });
const CODEMODE_DOC = [
  "Async JS on the Hub (full Bun privileges). Return only the useful result.",
  "await api() lists methods; await api('vps.exec','ops') gives signatures.",
  "return tools.vps.exec({targets:['local'],argv:['hostname']}) // local = Hub node.",
  "return tools.ops.recipes({}) // reuse a suite with ops.check then ops.collect by key.",
  "Prefer one script and bounded batches. Long work: vps.spawn, vps.agent_start.",
  "Keep target, key and id. Timeout does not cancel remote work. Do not blindly resubmit.",
].join("\n");
export function createVpsMcpApp(
  config: AppConfig, deps?: { paseoDriverFactory?: (ep: string) => unknown },
) {
  const oauth = new OAuthProvider(config), hub = new RpcHub(config);
  const targets = new TargetFacade(config, hub);
  const pi = new PiSupervisor(config, { driverFactory: deps?.paseoDriverFactory });
  const operations = new Operations(config, hub, targets, pi);
  const { runner } = operations;
  const localFleet = createFleetHubApp(config, { oauth, targets, pi });
  const codemode = tool(
      "codemode", CODEMODE_DOC,
      z.object({
        code: z.string(), inputs: z.record(z.string(), z.unknown()).optional(),
        timeout_ms: z.number().optional(), max_output_bytes: z.number().int().min(1024).optional(),
      }),
      async ({ code, inputs, timeout_ms, max_output_bytes }) => {
        const res = (await runner.run(code, {
          inputs, timeoutMs: timeout_ms, maxOutputBytes: max_output_bytes,
        })) as {
          ok: boolean; durationMs: number; error?: string; output: string; logs: string[];
          images: Array<{ dataBase64: string; mimeType: string }>;
        };
        const imgs = (res.images ?? []).map((i) => ({
          type: "image" as const, data: i.dataBase64, mimeType: i.mimeType,
        }));
        if (!res.ok) {
          const tail = res.logs?.length ? "\n--- console ---\n" + res.logs.join("\n") : "";
          const message = `Error (${res.durationMs}ms): ${res.error}${tail}`;
          const limit = Math.min(config.maxOutputChars, max_output_bytes ?? 24576);
          const text = Buffer.byteLength(message) <= limit ? message :
            Buffer.from(message).subarray(0, limit - 32).toString() + "\n[truncated]";
          return { isError: true, content: [{
            type: "text", text,
          }] };
        }
        return { content: [{ type: "text", text: res.output || "(empty result)" }, ...imgs] };
      },
      { readOnlyHint: false, idempotentHint: false, destructiveHint: true, openWorldHint: true },
    );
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
    if (url.pathname === "/mcp" && req.method !== "POST") {
      return new Response(null, { status: 405, headers: { allow: "POST" } });
    }
    const native = url.pathname === "/v1/operations";
    if (req.method !== "POST" || (!native && url.pathname !== "/mcp" && url.pathname !== "/")) {
      return new Response("Not found", { status: 404 });
    }
    if (config.authMode === "none" && (!["127.0.0.1", "localhost", "[::1]"].includes(
      url.hostname,
    ) || req.headers.has("origin"))) return jsonError("Loopback client required", 403);
    const mcp = url.pathname === "/mcp";
    const role = mcp ? await oauth.mcpRole(req) : await oauth.verifyBearerCluster(req) && "fleet";
    if (!role) return oauth.unauthorizedResponse(mcp);
    if (native) {
      if (req.headers.has("origin") || !req.headers.get("content-type")?.startsWith(
        "application/json",
      )) return jsonError("Native JSON client required", 403);
      try {
        const { name, input } = z.strictObject({ name: z.string(), input: z.unknown().optional() })
          .parse(await req.json());
        if (name === "catalog") return Response.json({ version: 1, tools: operations.catalog });
        const images: import("./types.ts").ImageResult[] = [];
        const result = await operations.call(name, input, {
          deadline: Date.now() + (config.maxTimeoutMs ?? 120000), images,
        });
        const image = images[0];
        return Response.json(image ? { ...result as object, image: {
          type: "image", mimeType: image.mimeType, data: image.dataBase64,
        } } : result);
      } catch (e) {
        return jsonError(e instanceof Error ? e.message : String(e), 400);
      }
    }
    const { WebStandardStreamableHTTPServerTransport } = await import(
      "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
    );
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined, enableJsonResponse: true,
    });
    const mcpServer = makeMcpServer(role === "fleet" ? codemode : undefined,
      mcp ? config.memory : undefined);
    await mcpServer.connect(transport);
    try { return await transport.handleRequest(req); }
    finally { await mcpServer.close(); }
  };
  const close = async (): Promise<void> => {
    operations.close();
    pi.close();
    hub.close();
    oauth.close();
  };
  if (import.meta.main) {
    const servers: Array<ReturnType<typeof Bun.serve>> = [];
    for (const hostname of config.mcpHosts) {
      try {
        servers.push(Bun.serve({
          hostname, port: config.port, fetch: handleFetch, websocket: hub.websocket,
          idleTimeout: Math.min(255, Math.ceil((config.maxTimeoutMs ?? 120000) / 1000) + 10),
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
  return { config, oauth, hub, targets, pi, operations, runner, handleFetch, close };
}
if (import.meta.main) createVpsMcpApp(loadConfig());
