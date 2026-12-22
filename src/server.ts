import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { loadConfig, type AppConfig } from "./config.ts";
import { OAuthProvider } from "./oauth.ts";
import { RpcHub } from "./rpc-hub.ts";
import { TargetFacade } from "./target.ts";
import { PiSupervisor } from "./pi.ts";
import { CodeModeRunner } from "./runner.ts";

export function createVpsMcpApp(
  config: AppConfig,
  deps?: { paseoDriverFactory?: (ep: string) => any },
) {
  const oauth = new OAuthProvider(config);
  const hub = new RpcHub(config);
  const targets = new TargetFacade(config, hub);
  const pi = new PiSupervisor(config, {
    driverFactory: deps?.paseoDriverFactory,
  });
  const runner = new CodeModeRunner({ config, targets, pi });
  const makeMcpServer = (): McpServer => {
    const server = new McpServer({ name: "vps-mcp", version: "1.0.0" });
    server.tool(
    "codemode",
    [
      "Run JavaScript with vps.targets(): Promise<Target[]> and vps.target(name): Target.",
      "Target: agents(), skills(), skill(name), read(path), image(path), grep(pattern),",
      "find(path), write(path, content), edit(path, oldText, newText),",
      "write(path, content), edit(path, oldText, newText), exec(command), spawn(command),",
      "worktree.ensure(branch), worktree.remove(branch).",
      "t.exec resolves even for nonzero exitCode.",
      "t.read uses 1-based offset/limit. Script timeout is capped at 20 seconds.",
      "vps.jobs: list(), wait(id, untilPattern?), logs(id, byteOffset, byteLimit), spawn(...),",
      "cancel(id). untilPattern is a JavaScript regular expression.",
      "vps.pi: models(), list(), status(), wait(id), subagent(...), spawn(...), send(...),",
      "steer(...), followUp(...), configure(...), permit(...), stop(...).",
      "vps.pi.spawn returns top-level id; vps.pi.wait returns agents.",
    ].join("\n"),
    { code: z.string(), timeout_ms: z.number().optional() },
    {
      readOnlyHint: true,
      idempotentHint: false,
      destructiveHint: false,
      openWorldHint: false,
    },
    async ({ code, timeout_ms }) => {
      const result = await runner.run(code, { timeoutMs: timeout_ms }) as {
        ok: boolean;
        durationMs: number;
        error?: string;
        output: string;
        logs: string[];
        images: Array<{ dataBase64: string; mimeType: string }>;
        [key: string]: unknown;
      };
      const imageBlocks = result.images.map((image) => ({
        type: "image" as const,
        data: image.dataBase64,
        mimeType: image.mimeType,
      }));
      if (!result.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: "Error (" + result.durationMs + "ms): " +
            result.error + (result.logs.length ? "\n--- console ---\n" +
              result.logs.join("\n") : "") }],
        };
      }
      return { content: [{ type: "text", text: result.output || "(empty result)" },
        ...imageBlocks] };
    },
    );
    return server;
  };

  const handleFetch = async (
    req: Request,
    serverRef?: Bun.Server<{ nodeId: string; laneId: string }>,
  ): Promise<any> => {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/health") {
      return Response.json({ ok: true });
    }
    const proxy = async (upstream: string, message: string): Promise<Response> => {
      try {
        const body = req.method === "GET" || req.method === "HEAD" ? undefined : req.body;
        return await fetch(upstream, { method: req.method, headers: req.headers, body,
          // @ts-expect-error Bun supports streaming request bodies.
          duplex: "half", redirect: "manual" });
      } catch {
        return Response.json({ error: message }, { status: 502 });
      }
    };
    if (url.pathname.startsWith("/fleet/llm/")) {
      const rest = url.pathname.slice("/fleet/llm".length) + url.search;
      return proxy(`http://127.0.0.1:${config.llmGuardPort}${rest}`, "LLM gateway unavailable");
    }
    if (url.pathname !== "/fleet/ws" && (url.pathname === "/enroll.sh" ||
      url.pathname.startsWith("/enroll/") || url.pathname === "/fleet" ||
      url.pathname.startsWith("/fleet/"))) {
      const base = `http://${config.fleetHost}:${config.fleetPort}`;
      return proxy(`${base}${url.pathname}${url.search}`, "Fleet hub unavailable");
    }
    if (req.method === "GET" && url.pathname === "/fleet/ws") {
      if (!serverRef) return new Response("Upgrade required", { status: 426 });
      return hub.handleEdgeUpgrade(req, serverRef, req.headers.get("x-fleet-lane") ?? "default");
    }
    const oauthResponse = await oauth.handleRequest(req, url);
    if (oauthResponse) return oauthResponse;
    if (req.method !== "POST" ||
      (url.pathname !== "/mcp" && url.pathname !== "/")) {
      return new Response("Not found", { status: 404 });
    }
    if (!oauth.verifyBearer(req)) return oauth.unauthorizedResponse();
    const transport = new (await import(
      "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
    )).WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    const mcpServer = makeMcpServer();
    await mcpServer.connect(transport);
    try {
      return await transport.handleRequest(req, { parsedBody: await req.json() });
    } finally {
      await mcpServer.close();
    }
  };
  const close = async (): Promise<void> => {
    pi.close();
    hub.close();
    oauth.close();
  };
  if (import.meta.main) {
    const servers: Array<ReturnType<typeof Bun.serve>> = [];
    for (const hostname of config.mcpHosts) {
      try {
        servers.push(Bun.serve({ hostname, port: config.port, fetch: handleFetch,
          websocket: hub.websocket }));
      } catch (error) {
        if (hostname === config.host || (error as NodeJS.ErrnoException).code !==
          "EADDRNOTAVAIL") throw error;
      }
    }
    const shutdown = (): void => {
      for (const s of servers) s.stop(true);
      void close().finally(() => process.exit(0));
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  }
  return { config, oauth, hub, targets, pi, runner, handleFetch, close };
}

if (import.meta.main) createVpsMcpApp(loadConfig());
