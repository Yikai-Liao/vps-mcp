import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { type AppConfig } from "./config.ts";
import { ContextResolver } from "./context.ts";
import { DriveDataPlane } from "./gdrive.ts";
import { JobSupervisor } from "./jobs.ts";
import { OAuthProvider } from "./oauth.ts";
import { type PaseoDriver, PiSupervisor } from "./pi.ts";
import { CodeModeSandbox } from "./sandbox.ts";
import { TransportRegistry } from "./transport.ts";

/**
 * HTTP + MCP Streamable HTTP server wiring.
 *
 * Exposes a minimal 2-tool Code Mode surface:
 * - codemode_read (readOnlyHint: true) for inspection, AGENTS.md/skill discovery, job polling, Drive reads.
 * - codemode (readOnlyHint: false) for file edits, short exec, detached job spawning, worktrees, Drive push/pull.
 *
 * Stateless POST-only WebStandardStreamableHTTPServerTransport with JSON responses avoids
 * session loss across restarts and Cloudflare Tunnel SSE idle drops.
 */

const READ_TOOL_DESCRIPTION = [
  "Run an async JavaScript body in an isolated QuickJS sandbox for READ-ONLY inspection across all configured VPS nodes, job status/logs, and Google Drive.",
  "No code fences; return a value or use console.log(). Supports Promise.all / Promise.allSettled for parallel multi-VPS fan-out.",
  "",
  "Available API (vps):",
  '- await vps.targets() -> list configured VPS targets with online status & load',
  '- const t = vps.target(name = "local")',
  "  - await t.agents(cwd?) -> read AGENTS.md chain on that VPS (global -> project)",
  "  - await t.skills(cwd?) -> list available SKILL.md catalog on that VPS",
  "  - await t.skill(name, relPath?, cwd?) -> read SKILL.md or referenced file inside that skill",
  "  - await t.read(path, { offset?, limit?, cwd? })",
  "  - await t.image(path, { cwd? }) -> attach a PNG/JPEG/WebP/GIF image (<=5 MiB, max 4/call) directly to the MCP response for visual inspection",
  "  - await t.grep(pattern, path?, { cwd?, maxLines? })",
  "  - await t.find(glob, path?, { cwd?, maxResults? })",
  "- await vps.jobs.list({ target?, status?, limit? })",
  '- await vps.jobs.wait(ids, { mode?: "any"|"all", timeoutSec?: <=20, tailLines? }) -> returns snapshots even if still running (waitExpired: true)',
  "- await vps.jobs.logs(id, { offset?, limit? })",
  "- await vps.drive.ls(remotePath?) -> list Google Drive files under bridge root (returns fileId & url)",
  "- await vps.drive.readText(remotePath, { maxBytes? })",
  "- await vps.pi.models({ cwd?, refresh? }) -> list available Pi models & valid thinking levels via Paseo",
  "- await vps.pi.list({ status?, cwd?, workspaceId?, includeArchived?, limit? }) -> list Paseo Pi sessions",
  "- await vps.pi.status(id, { tail?, cursor?, includeSubagents?, includeWorkflows? }) -> folded progress, active tools, thinking, queue & workflows",
  '- await vps.pi.wait(ids, { mode?: "any"|"all", timeoutSec?: <=20, tail? }) -> bounded wait waking early on idle/permission/error',
  "- await vps.pi.subagent(id, subagentId, { tail?, cursor? }) / vps.pi.workflowStep(runId, stepKey, { maxEntries? })",
  "",
  "Rules: Before modifying a VPS or repo, read its AGENTS.md via t.agents(cwd) and relevant skill via t.skill(name).",
].join("\n");

const FULL_TOOL_DESCRIPTION = [
  "Run an async JavaScript body in an isolated QuickJS sandbox to execute commands, edit files, orchestrate parallel background jobs across multiple VPS nodes, and transfer artifacts via Google Drive.",
  "Rule: Before modifying a VPS or repo, inspect its AGENTS.md via t.agents(cwd) and relevant skills via t.skills(cwd) / t.skill(name).",
  "No code fences; return a value or use console.log(). Hard script timeout <= 20s: NEVER run long builds/tests inside exec(); spawn them as detached jobs and wait in bounded slices.",
  "",
  "Available API (vps) includes all codemode_read methods PLUS:",
  '- const t = vps.target(name = "local")',
  "  - await t.write(path, content, { cwd? })",
  "  - await t.edit(path, [{ oldText, newText }], { cwd? }) -> exact unique match replace",
  "  - await t.exec(cmd, { cwd?, timeoutSec?: <=18, heavy?, env? }) -> short commands only",
  "  - await t.spawn(cmd, { cwd?, worktree?: { repo, lane, baseRef? }, key?, heavy? }) -> detached job surviving disconnects; use worktree for parallel writers on the same repo, and heavy:true for heavy builds",
  "  - await t.worktree.ensure(repo, lane, baseRef?) / remove(repo, lane)",
  "- await vps.jobs.spawn(target, cmd, opts?)",
  "- await vps.jobs.cancel(id, { removeWorktree? })",
  "- await vps.drive.push(target, localPath, remotePath) -> single-file upload; returns { remote, fileId, url, size }",
  "- await vps.drive.pull(target, remotePath, localPath) -> single-file download",
  "- await vps.drive.publishManifest(runId, payload) -> publish JSON summary to Drive",
  "- Drive rule: NEVER sync directories or many small files one-by-one; ALWAYS archive & compress first (prefer tar --zstd -cf, fallback tar -czf) into one file, push/pull it, then extract.",
  "- await vps.pi.spawn({ prompt, cwd?, model?, thinking?, worktree?, workspaceId?, title?, outputSchema?, images?, env?, labels?, key?, wait?, timeoutSec? }) -> stateful Paseo Pi subagent (co-visible in Paseo UI)",
  '- await vps.pi.steer(id, prompt, { images?, wait? }) / followUp(id, prompts, opts?) / interrupt(id, prompt?, opts?) / send(id, prompt, { behavior: "steer"|"queue"|"interrupt" })',
  "- await vps.pi.configure(id, { model?, thinking?, mode?, title?, labels?, withdrawQueueId?, promoteQueueId? })",
  '- await vps.pi.permit(id, { behavior: "allow"|"deny", requestId?, all?, updatedInput?, message?, interrupt? })',
  "- await vps.pi.workflow({ script? | workflow? | tasks?, args?, cwd?, agentId?, model?, thinking?, worktree?, title?, wait? }) -> run pi-subagents JS workflows (runs.run / runs.all / runs.lanes / runs.steer)",
  "- await vps.pi.stop(id, { archive?, delete? })",
  "",
  "Pattern for 4-5+ parallel long tasks:",
  "1) Spawn all jobs in one Promise.all with distinct worktree lanes or targets and idempotency keys.",
  '2) Poll with vps.jobs.wait(ids, { mode: "any", timeoutSec: 18 }) across turns until done.',
].join("\n");

function isLoopbackHost(hostHeader: string | null): boolean {
  if (!hostHeader) return true;
  const host = hostHeader.replace(/:\d+$/, "").toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]";
}

function isLoopbackOrigin(originHeader: string | null): boolean {
  if (!originHeader) return true;
  try {
    const u = new URL(originHeader);
    return u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1";
  } catch {
    return false;
  }
}

export interface VpsMcpApp {
  config: AppConfig;
  transports: TransportRegistry;
  context: ContextResolver;
  jobs: JobSupervisor;
  drive: DriveDataPlane;
  pi: PiSupervisor;
  oauth: OAuthProvider;
  sandbox: CodeModeSandbox;
  handleFetch(req: Request): Promise<Response>;
  close(): void;
}

export function createVpsMcpApp(config: AppConfig, deps?: { paseoDriver?: PaseoDriver }): VpsMcpApp {
  const transports = new TransportRegistry(config);
  const context = new ContextResolver();
  const jobs = new JobSupervisor(config, transports);
  const drive = new DriveDataPlane(config, transports);
  const pi = new PiSupervisor(config, transports, { driver: deps?.paseoDriver });
  const oauth = new OAuthProvider(config);
  const sandbox = new CodeModeSandbox({ config, transports, context, jobs, drive, pi });

  const buildMcpServer = (): McpServer => {
    const server = new McpServer(
      { name: "vps-mcp", version: "0.1.0" },
      {
        capabilities: { tools: {} },
        instructions:
          "Before modifying files or running tasks on any VPS target, call codemode_read to inspect that target's AGENTS.md via vps.target(name).agents(cwd) and available skills via vps.target(name).skills(cwd). Use t.image(path) to inspect local/remote images (PNG/JPEG/WebP/GIF <= 5 MiB) directly. When transferring directories or many small files via Google Drive, always archive and compress them into a single file first (prefer tar --zstd -cf, fallback tar -czf) before vps.drive.push().",
      },
    );

    const codeInputSchema = {
      code: z.string().min(1).describe("Raw async JavaScript function body (no markdown code fences)."),
      timeout_ms: z
        .number()
        .int()
        .min(1000)
        .max(20000)
        .optional()
        .describe("Optional script timeout in milliseconds (default 18000, max 20000)."),
    };

    const formatResult = (res: Awaited<ReturnType<CodeModeSandbox["run"]>>) => {
      if (!res.ok) {
        const logPart = res.logs.length > 0 ? `\n--- console ---\n${res.logs.join("\n")}` : "";
        let text = `Error (${res.durationMs}ms): ${res.error}${logPart}`;
        if (text.length > config.maxOutputChars) {
          text = `${text.slice(0, config.maxOutputChars)}\n...[error output truncated]`;
        }
        return {
          isError: true,
          content: [{ type: "text" as const, text }],
        };
      }
      const content: Array<
        | { type: "text"; text: string }
        | { type: "image"; data: string; mimeType: string }
      > = [{ type: "text", text: res.output || "(empty result)" }];
      for (const img of res.images) {
        content.push({ type: "image", data: img.dataBase64, mimeType: img.mimeType });
      }
      return { content };
    };

    if (!config.singleToolMode) {
      server.registerTool(
        "codemode_read",
        {
          title: "VPS Code Mode (Read-Only)",
          description: READ_TOOL_DESCRIPTION,
          inputSchema: codeInputSchema,
          annotations: {
            readOnlyHint: true,
            idempotentHint: true,
            destructiveHint: false,
            openWorldHint: false,
          },
        },
        async ({ code, timeout_ms }) => formatResult(await sandbox.run(code, { readOnly: true, timeoutMs: timeout_ms })),
      );
    }

    server.registerTool(
      "codemode",
      {
        title: "VPS Code Mode",
        description: FULL_TOOL_DESCRIPTION,
        inputSchema: codeInputSchema,
        annotations: {
          readOnlyHint: false,
          idempotentHint: false,
          destructiveHint: true,
          openWorldHint: true,
        },
      },
      async ({ code, timeout_ms }) => formatResult(await sandbox.run(code, { readOnly: false, timeoutMs: timeout_ms })),
    );

    return server;
  };

  const handleFetch = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);

    if (url.pathname === "/health" && req.method === "GET") {
      return new Response(JSON.stringify({ status: "ok" }), {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }

    const oauthRes = await oauth.handleRequest(req, url);
    if (oauthRes) return oauthRes;

    if (url.pathname === "/mcp" || url.pathname === "/") {
      if (config.authMode === "none") {
        if (!isLoopbackHost(req.headers.get("host")) || !isLoopbackOrigin(req.headers.get("origin"))) {
          return new Response("Forbidden (non-loopback Host/Origin in no-auth mode)", { status: 403 });
        }
      } else if (!oauth.verifyBearer(req)) {
        return oauth.unauthorizedResponse();
      }
      if (req.method !== "POST") {
        return new Response("Method Not Allowed (stateless JSON mode accepts POST only)", {
          status: 405,
          headers: { allow: "POST" },
        });
      }
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      const mcpServer = buildMcpServer();
      await mcpServer.connect(transport);
      try {
        return await transport.handleRequest(req);
      } finally {
        await mcpServer.close().catch(() => {});
      }
    }

    return new Response("Not Found", { status: 404 });
  };

  return {
    config,
    transports,
    context,
    jobs,
    drive,
    pi,
    oauth,
    sandbox,
    handleFetch,
    close() {
      pi.close();
      jobs.close();
      oauth.close();
    },
  };
}
