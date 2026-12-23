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
    `Async JavaScript body; return a result. inputs is frozen. t = vps.target(target ?? "local", {cwd}).
Runs on the hub in Bun's Node-compatible runtime; Buffer, fetch and await import("node:fs/promises") are available. Node fs and fetch always run on the hub; use t.* for remote nodes. This is not a security sandbox.
type Cwd = {cwd?: string}; type Cmd = string | string[];
type Run = Cwd & {env?: Record<string,string>, stdin?: string, timeoutSec?: number, heavy?: boolean};
type Job = {id:string, target:string, cwd:string, cmd:string, status:string, pid:number, exitCode:number|null, startedAt:number, elapsedMs:number};
type Target = {
 read(path:string, opts?:Cwd & {offset?:number,limit?:number}):Promise<{path:string,content:string,fromLine:number,toLine:number,totalLines:number,sha256:string,truncated:boolean}>;
 image(path:string, opts?:Cwd):Promise<{attached:boolean,index:number,path:string,mimeType:string,bytes:number}>;
 write(path:string, content:string, opts?:Cwd & {expectedSha256?:string}):Promise<{path:string,bytes:number,sha256:string}>;
 edit(path:string, oldText:string, newText:string, opts?:Cwd & {expectedSha256?:string}):Promise<{path:string,editsApplied:number,sha256:string}>;
 edit(path:string, edits:{oldText:string,newText:string}[], opts?:Cwd & {expectedSha256?:string}):Promise<{path:string,editsApplied:number,sha256:string}>;
 grep(pattern:string,path?:string|Cwd & {glob?:string,limit?:number},opts?:Cwd & {glob?:string,limit?:number}):Promise<string>;
 find(glob:string,path?:string|Cwd & {includeHidden?:boolean,respectGitignore?:boolean,limit?:number},opts?:Cwd & {includeHidden?:boolean,respectGitignore?:boolean,limit?:number}):Promise<string[]>;
 exec(cmd:Cmd,opts?:Run):Promise<{exitCode:number,stdout:string,stderr:string,durationMs:number,timedOut:boolean}>;
 run(cmd:Cmd,opts?:Cwd & {env?:Record<string,string>,stdin?:string,timeoutSec?:number,tailLines?:number}):Promise<unknown>;
 spawn(cmd:Cmd,opts?:Cwd & {env?:Record<string,string>,stdin?:string,key?:string,heavy?:boolean,worktree?:{repo:string,lane:string,baseRef?:string}}):Promise<Job>;
 agents(cwd?:string):Promise<unknown>; skills(cwd?:string):Promise<unknown>; skill(name:string,relPath?:string,cwd?:string):Promise<unknown>; pi:typeof vps.pi;
 worktree:{ensure(repo:string,lane:string,baseRef?:string):Promise<unknown>,remove(repo:string,lane:string):Promise<unknown>};
};
vps.target(name?:string,defaults?:Cwd):Target; vps.targets():Promise<unknown[]>;
vps.jobs.list(opts?:{target?:string,status?:"running"|"all",limit?:number,tailLines?:number}):Promise<Job[]>;
vps.jobs.get(id:string,opts?:{target?:string,tailLines?:number}):Promise<Job>;
vps.jobs.wait(ids:string|string[],opts?:{target?:string,untilPattern?:string,timeoutSec?:number,mode?:"any"|"all",tailLines?:number}):Promise<{done:boolean,waitExpired:boolean,matched:boolean,matchedJobId:string,matchedLine:string,elapsedMs:number,jobs:Job[]}>;
vps.jobs.logs(id:string,opts?:{target?:string,offset?:number,limit?:number}):Promise<{id:string,text:string,totalBytes:number,nextOffset:number}>;
vps.jobs.cancel(id:string,opts?:{target?:string}):Promise<Job>; vps.jobs.spawn(target:string,cmd:Cmd,opts?:object):Promise<Job> (legacy; prefer t.spawn).
vps.help("pi") returns Pi agent API signatures; vps.pi and t.pi expose those methods.
read lines are 1-based. exec timeoutSec is 1..18; use spawn for longer tasks. grep limit is per file; output is capped at 100 lines and 300 characters per line. find returns relative paths, excludes .git, respects ignore files, and requires an explicit limit if over 200 matches. run defaults to 30 seconds; set timeout_ms above run timeoutSec. exec stdout/stderr are each limited to 24 KiB with head and tail retained. Output defaults to 24 KiB; max_output_bytes can increase it up to the configured cap. cwd defaults to target defaultCwd, not the client workspace. Filter large results before returning. Timed-out remote calls may continue.`,
    { code: z.string(), inputs: z.record(z.string(), z.unknown()).optional(), target: z.string().optional(), cwd: z.string().optional(), timeout_ms: z.number().optional(), max_output_bytes: z.number().int().min(1024).optional() },
    {
      readOnlyHint: false,
      idempotentHint: false,
      destructiveHint: true,
      openWorldHint: false,
    },
    async ({ code, inputs, target, cwd, timeout_ms, max_output_bytes }) => {
      const result = await runner.run(code, { inputs, target, cwd, timeoutMs: timeout_ms, maxOutputBytes: max_output_bytes }) as {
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
