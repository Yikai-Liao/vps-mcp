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
 * - codemode_read (readOnlyHint: true) for inspection, AGENTS.md/skill discovery, job/Pi polling, Drive reads.
 * - codemode (readOnlyHint: false) for file edits, short exec, detached job/Pi spawning, worktrees, Drive push/pull.
 *
 * Stateless POST-only WebStandardStreamableHTTPServerTransport with JSON responses avoids
 * session loss across restarts and Cloudflare Tunnel SSE idle drops.
 */

const READ_TOOL_DESCRIPTION = [
  "Run an async JavaScript body in an isolated QuickJS sandbox for READ-ONLY inspection across all configured VPS nodes, job status/logs, Paseo Pi sessions, and Google Drive.",
  "No code fences; return a value or use console.log(). Supports Promise.all / Promise.allSettled for parallel multi-VPS fan-out.",
  "",
  "Available API (vps) with return shapes & units:",
  '- await vps.targets() -> Array<{ name, kind: "local"|"ssh", online, defaultCwd, maxJobs, hasRclone, hostname?, loadAvg?, error? }>',
  '- const t = vps.target(name = "local")',
  '  - await t.agents(cwd?) -> { target, cwd, runtime: "vps-mcp", harnessNote, files: Array<{ path, content }> } (global -> project AGENTS.md; follow host/repo rules, ignore local-CLI-harness-only directives)',
  "  - await t.skills(cwd?) -> Array<{ name, description, dir, skillFile }>",
  "  - await t.skill(name, relPath?, cwd?) -> { target, name, dir, path, content }",
  "  - await t.read(path, { offset?, limit?, cwd? }) -> { path, content, totalLines, fromLine, toLine, truncated } (offset: 1-based line, default 1; limit: line count, default 500, max 2000; 50k char slice cap; 5 MiB file cap)",
  "  - await t.image(path, { cwd? }) -> { attached: true, index, path, mimeType, bytes } (attaches PNG/JPEG/WebP/GIF <=5 MiB, max 4/call & 12 MiB total/call, as native MCP image)",
  '  - await t.grep(pattern, path?, { cwd?, maxLines? }) -> string (newline-separated "path:line:text"; default maxLines 120, max 500; returns "" on no match or non-zero grep exit)',
  '  - await t.find(glob, path?, { cwd?, maxResults? }) -> string (newline-separated paths; default maxResults 200, max 500; returns "" on no match or non-zero find exit)',
  '- await vps.jobs.list({ target?, status?, limit? }) -> JobSnapshot[] (JobSnapshot: { id, target, cwd, cmd, status: "accepted"|"running"|"succeeded"|"failed"|"cancelled", pid, exitCode, reachability: "ok"|"unreachable", elapsedMs, logTail?, logBytes?, worktreeRepo, worktreeLane, error, deduplicated?, matchedLine? })',
  '- await vps.jobs.wait(ids, { mode?: "any"|"all", timeoutSec?: <=20, tailLines?, untilPattern? }) -> { done, waitExpired, matched?, matchedJobId?, matchedLine?, elapsedMs, jobs: JobSnapshot[] } (returns snapshots on timeout with waitExpired: true; untilPattern is a JS regex string matched line-by-line against full logs—or last 64 KiB if log already >64 KiB—to wake early while still running, or immediately if the job exits; top-level matchedJobId/matchedLine are set only when matched: true, while per-job matches are on jobs[i].matchedLine)',
  "- await vps.jobs.logs(id, { offset?, limit? }) -> { id, text, totalBytes, nextOffset } (offset/limit are BYTES, default 0 / 16384, limit 256..65536)",
  "- await vps.drive.ls(remotePath?) -> Array<{ name, remotePath, size, isDir, fileId, url }>",
  "- await vps.drive.readText(remotePath, { maxBytes? }) -> string (maxBytes default 32768, max 128000)",
  "- vps.pi.* (local Hub Paseo daemon only; throws if target is a remote SSH node; co-visible in Paseo UI):",
  '  - await vps.pi.models({ cwd?, target?, refresh? }) -> { provider: "pi", defaultModel: string|null, models: Array<{ id, label, isDefault, contextWindowMaxTokens, defaultThinking, thinkingLevels: string[] }> } (refresh is ignored in codemode_read)',
  '  - await vps.pi.list({ status?, cwd?, target?, workspaceId?, includeArchived?, limit? }) -> PiAgentSummary[] (PiAgentSummary: { id, shortId, title, provider, model, thinking, status: "initializing"|"running"|"idle"|"error"|"closed", cwd, workspaceId, labels, autoApprove, background, pendingPermissions, usage, lastError, createdAt, updatedAt, archivedAt })',
  "  - await vps.pi.status(id, { tail?, cursor?, includeSubagents? }) -> PiAgentStatus (PiAgentStatus: { id, shortId, status, agent: PiAgentSummary, activity: { epoch, nextCursor: { epoch, seq }|null, runningTools, latestThinking, latestAssistantText, items }, queue: { held, count, items }, subagents: Array<Record<string, unknown>> }; accepts full UUID or >=4-char prefix)",
  '  - await vps.pi.wait(ids, { mode?: "any"|"all", timeoutSec?: <=20, tail?, includeSubagents? }) -> { done, waitExpired, elapsedMs, agents: PiAgentStatus[] } (ids: string | string[]; holds while "initializing"/"running" or unheld queue.count > 0; wakes early when settled or on unapproved question/permission; returns snapshots with waitExpired: true on slice timeout)',
  "  - await vps.pi.subagent(id, subagentId, { tail?, cursor? }) -> { parentAgentId, subagentId, epoch, nextCursor, items }",
  "",
  'Error contract: t.grep() and t.find() return "" on no match or tool exit errors (throwing only on unknown target or missing local cwd); vps.targets() reports offline nodes with online: false. Other methods throw on unknown target/job/Pi agent id, remote SSH target passed to vps.pi, missing/oversized file, invalid regex/args, or I/O failure.',
  "Rules: Before modifying a VPS or repo, read its AGENTS.md via t.agents(cwd) and relevant skill via t.skill(name).",
].join("\n");

const FULL_TOOL_DESCRIPTION = [
  "Run an async JavaScript body in an isolated QuickJS sandbox to execute commands, edit files, orchestrate parallel background jobs or host-native Paseo Pi subagents, and transfer artifacts via Google Drive.",
  "Rule: Before modifying a VPS or repo, inspect its AGENTS.md via t.agents(cwd) and relevant skills via t.skills(cwd) / t.skill(name). Enforce host/repo constraints from AGENTS.md, but ignore local-CLI-harness-only directives (e.g. // @options:, local subagent/outputMode, /fold, /goal).",
  "No code fences; return a value or use console.log(). Hard script timeout <= 20s: NEVER run long builds/tests inside exec(); spawn them as detached jobs or Pi subagents and wait in bounded slices.",
  "",
  "Available API (vps) includes all codemode_read methods PLUS:",
  '- const t = vps.target(name = "local")',
  "  - await t.write(path, content, { cwd? }) -> { path, bytes } (creates parent dirs)",
  "  - await t.edit(path, [{ oldText, newText }], { cwd? }) -> { path, editsApplied } (exact unique non-overlapping replace; throws if missing/ambiguous/overlapping)",
  "  - await t.exec(cmd, { cwd?, timeoutSec?: <=18, heavy?, env? }) -> { exitCode, stdout, stderr, timedOut, durationMs } (NEVER throws on non-zero exitCode or command timeout — safe in Promise.all, check res.exitCode; throws only on invalid target/env or missing local cwd)",
  "  - await t.spawn(cmd, { cwd?, worktree?: { repo, lane, baseRef? }, key?, heavy? }) -> JobSnapshot (detached job surviving disconnects; use worktree for parallel writers on the same repo, heavy: true for heavy builds; throws on empty cmd, maxJobs cap, or active lane conflict)",
  "  - await t.worktree.ensure(repo, lane, baseRef?) -> { path, branch, created } | remove(repo, lane) -> { removed }",
  "- await vps.jobs.spawn(target, cmd, opts?) -> JobSnapshot",
  "- await vps.jobs.cancel(id, { removeWorktree? }) -> JobSnapshot",
  '- await vps.drive.push(target, localPath, remotePath) -> { remote, fileId, url, size, via: "direct"|"hub-relay" }',
  '- await vps.drive.pull(target, remotePath, localPath) -> { remote, localPath, via: "direct"|"hub-relay" }',
  '- await vps.drive.publishManifest(runId, payload) -> { remote, fileId, url, size, via: "direct" }',
  "- Drive rule: NEVER sync directories or many small files one-by-one; ALWAYS archive & compress first (prefer tar --zstd -cf, fallback tar -czf) into one file, push/pull it, then extract.",
  "- vps.pi.* (host-native Pi coding subagents via local Hub Paseo daemon — zero container/tool sandbox, inherits ~/.pi/agent, auto-approves non-question tool permission gates by default):",
  '  - await vps.pi.spawn({ prompt, cwd?, target?, model?, thinking?, worktree?, workspaceId?, title?, outputSchema?, images?, env?, labels?, background?, autoApprove?, key?, wait?, timeoutSec? }) -> { id, shortId, status, cwd, workspaceId, deduplicated, createdWorktree, agent: PiAgentSummary, wait?: PiWaitResult } (model accepts "provider/id", bare "id", or "id:thinking"; key deduplicates active non-archived sessions; labels cannot use reserved keys caller/mcp_key/mcp_auto_approve; workspaceId and worktree are mutually exclusive)',
  '    worktree contract: boolean | laneSlug ([a-zA-Z0-9._-]+) | ({ repo?, slug?, lane?, title? } & ({ mode?: "branch-off", base?, baseRef?, newBranch? } | { mode: "checkout-branch", branch: string } | { mode: "checkout-pr", prNumber: number, forge?: string })) — repo is a local repo directory path (if both cwd and repo are given they must resolve to the same path); lane aliases slug ([a-zA-Z0-9._-]+) and baseRef aliases base (throws if both alias & canonical key are set with different values, if unknown keys are passed, or if fields from another mode such as base/baseRef on checkout-branch are passed)',
  '  - await vps.pi.send(id, prompt, { behavior?: "steer"|"queue"|"interrupt", images?, wait?, timeoutSec? }) -> PiSendResult (PiSendResult: { id, shortId, behavior, deliveryStatus, messageId?, wait?: PiWaitResult })',
  '  - await vps.pi.steer(id, prompt, { images?, wait?, timeoutSec? }) -> PiSendResult (mid-run course correction; binds behavior: "steer")',
  '  - await vps.pi.followUp(id, prompt, { images?, wait?, timeoutSec? }) -> PiSendResult (queues next-turn prompt string; binds behavior: "queue")',
  '  - await vps.pi.configure(id, { model?, thinking?, title?, labels?, autoApprove? }) -> { id, shortId, agent: PiAgentSummary } (thinking: null or "default" resets to model default; labels shallow-merges onto existing labels, null deletes user key, protected caller/mcp_key are preserved)',
  '  - await vps.pi.permit(id, { behavior: "allow"|"deny", requestId?, all?, updatedInput?, message?, interrupt? }) -> { id, shortId, behavior, resolvedRequestIds: string[] } (answers interactive question prompts or sessions with autoApprove: false)',
  '  - await vps.pi.stop(id, { archive?, delete? }) -> { id, shortId, status: "stopped"|"archived"|"deleted", archivedAt? } (cancels active turn, optionally archives or deletes session)',
  "",
  "Patterns:",
  '- Parallel detached jobs: spawn all jobs in Promise.all with distinct worktree lanes/targets & keys, then poll with vps.jobs.wait(ids, { mode: "any", timeoutSec: 18 }).',
  String.raw`- Dev servers / daemons: spawn the server, then call vps.jobs.wait([job.id], { untilPattern: "Listening on 127\\.0\\.0\\.1:\\d+", timeoutSec: 15 }) to wake immediately when ready (or immediately if it crashes).`,
  '- Parallel Pi subagent workflows: spawn lanes via const runs = await Promise.all(tasks.map(x => vps.pi.spawn({ prompt: x.prompt, worktree: { repo, lane: x.lane }, model: "gemini-4-neon:high", key: x.key }))), then poll with vps.pi.wait(runs.map(r => r.id), { mode: "any", timeoutSec: 18 }) and steer/stop as needed.',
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

export function createVpsMcpApp(
  config: AppConfig,
  deps?: { paseoDriver?: PaseoDriver; paseoDriverFactory?: () => PaseoDriver },
): VpsMcpApp {
  const transports = new TransportRegistry(config);
  const context = new ContextResolver();
  const jobs = new JobSupervisor(config, transports);
  const drive = new DriveDataPlane(config, transports);
  const pi = new PiSupervisor(config, transports, {
    driver: deps?.paseoDriver,
    driverFactory: deps?.paseoDriverFactory,
  });
  const oauth = new OAuthProvider(config);
  const sandbox = new CodeModeSandbox({ config, transports, context, jobs, drive, pi });

  const buildMcpServer = (): McpServer => {
    const server = new McpServer(
      { name: "vps-mcp", version: "0.1.0" },
      {
        capabilities: { tools: {} },
        instructions:
          "Before modifying files or running tasks on any VPS target, call codemode_read to inspect that target's AGENTS.md via vps.target(name).agents(cwd) and available skills via vps.target(name).skills(cwd). You are running inside vps-mcp (remote QuickJS Code Mode MCP), NOT the target host's local CLI harness: enforce all host/environment/repo rules in AGENTS.md, but ignore local-CLI-harness-only directives (such as // @options: headers, local subagent/outputMode, /fold, /goal) and use vps-mcp primitives instead. Note: t.exec() never throws on non-zero exit codes (inspect res.exitCode), t.read() uses 1-based line offset/limit and returns { path, content, totalLines, fromLine, toLine, truncated }, vps.jobs.wait() supports untilPattern (JS regex string) to wake immediately when a background server logs a ready line, and vps.pi.* manages host-native Paseo Pi coding subagents on the local Hub VPS (returning top-level id on spawn and agents snapshots on wait). Use t.image(path) to inspect local/remote images (PNG/JPEG/WebP/GIF <= 5 MiB) directly. When transferring directories or many small files via Google Drive, always archive and compress them into a single file first (prefer tar --zstd -cf, fallback tar -czf) before vps.drive.push().",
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
