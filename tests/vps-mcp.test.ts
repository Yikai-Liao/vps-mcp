import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { type PaseoDriver } from "../src/pi.ts";
import { createVpsMcpApp, type VpsMcpApp } from "../src/server.ts";
import { SshTransport } from "../src/transport.ts";

const TEST_ROOT = "/root/code/vps-mcp/.tmp/test-suite";
const DATA_DIR = join(TEST_ROOT, "data");
const WORKSPACE = join(TEST_ROOT, "workspace");
const REPO_DIR = join(TEST_ROOT, "sample-repo");

let app: VpsMcpApp;

beforeAll(async () => {
  rmSync(TEST_ROOT, { recursive: true, force: true });
  mkdirSync(join(WORKSPACE, "subproject"), { recursive: true });
  mkdirSync(join(WORKSPACE, ".agents/skills/demo-skill/refs"), { recursive: true });
  mkdirSync(REPO_DIR, { recursive: true });

  writeFileSync(join(WORKSPACE, "AGENTS.md"), "# Workspace AGENTS\nUse strict rules.\n");
  writeFileSync(join(WORKSPACE, "subproject/AGENTS.md"), "# Subproject AGENTS\nRun narrow tests.\n");
  writeFileSync(
    join(WORKSPACE, ".agents/skills/demo-skill/SKILL.md"),
    "---\nname: demo-skill\ndescription: Demo skill for tests\n---\n# Demo Skill\nRead refs/extra.md\n",
  );
  writeFileSync(join(WORKSPACE, ".agents/skills/demo-skill/refs/extra.md"), "EXTRA_REF_CONTENT");
  writeFileSync(join(WORKSPACE, "outside-secret.txt"), "SHOULD_NOT_BE_READ");
  symlinkSync(
    join(WORKSPACE, "outside-secret.txt"),
    join(WORKSPACE, ".agents/skills/demo-skill/refs/escape.md"),
  );

  // Initialize sample git repo for worktree parallel-lane tests.
  const init = Bun.spawnSync(["bash", "-c", "git init -q && git config user.email t@t && git config user.name t && echo hello > README.md && git add . && git commit -qm init"], {
    cwd: REPO_DIR,
  });
  if (init.exitCode !== 0) {
    throw new Error(`git init failed: ${init.stderr.toString()}`);
  }

  const targets = new Map([
    [
      "local",
      {
        name: "local",
        kind: "local" as const,
        defaultCwd: WORKSPACE,
        maxJobs: 6,
        hasRclone: true,
      },
    ],
  ]);

  const config = loadConfig({
    dataDir: DATA_DIR,
    authMode: "oauth",
    adminSecret: "test-admin-secret-12345",
    publicUrl: "https://mcp.example.test",
    targets,
  });
  app = createVpsMcpApp(config);
});

afterAll(() => {
  app?.close();
  rmSync(TEST_ROOT, { recursive: true, force: true });
});

describe("CodeModeSandbox & LocalTransport", () => {
  test("reads AGENTS.md chain, skills, and blocks symlink escapes", async () => {
    const res = await app.sandbox.run(
      `
      const t = vps.target("local");
      const [agents, skills, skillDoc, refDoc] = await Promise.all([
        t.agents("${WORKSPACE}/subproject"),
        t.skills("${WORKSPACE}/subproject"),
        t.skill("demo-skill", undefined, "${WORKSPACE}/subproject"),
        t.skill("demo-skill", "refs/extra.md", "${WORKSPACE}/subproject"),
      ]);
      return {
        agentPaths: agents.files.map(f => f.path),
        skillNames: skills.map(s => s.name),
        hasExtra: refDoc.content.includes("EXTRA_REF_CONTENT"),
        hasHeader: skillDoc.content.includes("# Demo Skill"),
      };
      `,
      { readOnly: true },
    );
    expect(res.ok).toBe(true);
    const parsed = JSON.parse(res.output);
    expect(parsed.agentPaths).toContain(join(WORKSPACE, "AGENTS.md"));
    expect(parsed.agentPaths).toContain(join(WORKSPACE, "subproject/AGENTS.md"));
    expect(parsed.skillNames).toContain("demo-skill");
    expect(parsed.hasExtra).toBe(true);
    expect(parsed.hasHeader).toBe(true);

    const escapeRes = await app.sandbox.run(
      `return await vps.target("local").skill("demo-skill", "refs/escape.md", "${WORKSPACE}/subproject");`,
      { readOnly: true },
    );
    expect(escapeRes.ok).toBe(false);
    expect(escapeRes.error).toContain("escapes skill directory");
  });

  test("hides internal host hooks and enforces readOnly + call caps + env validation", async () => {
    const hookCheck = await app.sandbox.run(
      `return { call: typeof globalThis.__hostCall, done: typeof globalThis.__hostDone, log: typeof globalThis.__hostLog };`,
      { readOnly: true },
    );
    expect(hookCheck.ok).toBe(true);
    expect(JSON.parse(hookCheck.output)).toEqual({ call: "undefined", done: "undefined", log: "undefined" });

    const roCheck = await app.sandbox.run(
      `const t = vps.target("local"); return typeof t.write === "undefined" && typeof t.exec === "undefined";`,
      { readOnly: true },
    );
    expect(roCheck.ok).toBe(true);
    expect(roCheck.output.trim()).toBe("true");

    const badEnv = await app.sandbox.run(
      `return await vps.target("local").exec("echo hi", { env: { TMPDIR: "/tmp" } });`,
      { readOnly: false },
    );
    expect(badEnv.ok).toBe(false);
    expect(badEnv.error).toContain("cannot be overridden");
  });

  test("write, exact unique edit, grep, and find work cleanly", async () => {
    const res = await app.sandbox.run(
      'const t = vps.target("local");' +
        'await t.write("edit-me.txt", "line1\\nline2\\nline3\\n");' +
        'await t.edit("edit-me.txt", [{ oldText: "line2", newText: "LINE_TWO" }]);' +
        'const [after, grepOut, findOut] = await Promise.all([' +
        '  t.read("edit-me.txt"), t.grep("LINE_TWO", "edit-me.txt"), t.find("*.txt", ".")' +
        ']);' +
        'return { content: after.content, grepOut, findOut };',
    );
    expect(res.ok).toBe(true);
    const data = JSON.parse(res.output);
    expect(data.content).toContain("LINE_TWO");
    expect(data.grepOut).toContain("LINE_TWO");
    expect(data.findOut).toContain("edit-me.txt");

    const badEdit = await app.sandbox.run(
      'const t = vps.target("local");' +
        'await t.write("dup.txt", "foo\\nfoo\\n");' +
        'return await t.edit("dup.txt", [{ oldText: "foo", newText: "bar" }]);',
    );
    expect(badEdit.ok).toBe(false);
    expect(badEdit.error).toContain("multiple locations");
  });

  test("enforces script timeout on infinite loop", async () => {
    const res = await app.sandbox.run("while (true) {}", { readOnly: true, timeoutMs: 1000 });
    expect(res.ok).toBe(false);
    expect(res.durationMs).toBeLessThan(3500);
  });

  test("SshTransport quotes remoteScript safely and DriveDataPlane blocks unscoped remote prefix", () => {
    const ssh = new SshTransport(
      { name: "gpu", kind: "ssh", sshHost: "gpu-box", defaultCwd: "/root", maxJobs: 4 },
      app.config,
    );
    const argv = ssh.buildRemoteArgv("echo 'a b' && ls $HOME");
    const dashIdx = argv.indexOf("--");
    expect(dashIdx).toBeGreaterThan(0);
    expect(argv[dashIdx + 1]).toBe("gpu-box");
    expect(argv[dashIdx + 2]).toBe("bash");
    expect(argv[dashIdx + 3]).toBe("-c");
    expect(argv[dashIdx + 4]).toBe(["'echo ", "a b", " && ls $HOME'"].join("'\\''"));

    expect(app.drive.resolveRemote("run1/out.txt")).toBe("gdrive:vps-bridge/run1/out.txt");
    expect(() => app.drive.resolveRemote("gdrive:outside/secret.txt")).toThrow("disabled");
    expect(() => app.drive.resolveRemote("../escape")).toThrow("Invalid");
  });
});

describe("JobSupervisor 5-lane concurrency, worktrees, and atomic admission", () => {
  test("spawns 5 parallel detached jobs (including trailing comments), waits, reads logs, and cleans up worktrees", async () => {
    const res = await app.sandbox.run(
      `
      const t = vps.target("local");
      const jobs = await Promise.all([1, 2, 3, 4, 5].map((i) =>
        t.spawn(
          "echo lane-" + i + " && sleep 0.25 && echo done-" + i + " > lane-" + i + ".txt # trailing comment",
          {
            worktree: { repo: "${REPO_DIR}", lane: "lane-" + i },
            key: "parallel-test-lane-" + i,
          }
        )
      ));
      const dup = await t.spawn("echo should-not-run", { key: "parallel-test-lane-1" });
      const waited = await vps.jobs.wait(jobs.map(j => j.id), { mode: "all", timeoutSec: 12 });
      const log1 = await vps.jobs.logs(jobs[0].id);
      await Promise.all([1, 2, 3, 4, 5].map((i) => t.worktree.remove("${REPO_DIR}", "lane-" + i)));
      return {
        spawnedCount: jobs.length,
        dedupIdMatch: dup.id === jobs[0].id && dup.deduplicated === true,
        allDone: waited.done,
        statuses: waited.jobs.map(j => j.status),
        exitCodes: waited.jobs.map(j => j.exitCode),
        log1Text: log1.text,
      };
      `,
      { readOnly: false, timeoutMs: 18_000 },
    );
    expect(res.ok).toBe(true);
    const data = JSON.parse(res.output);
    expect(data.spawnedCount).toBe(5);
    expect(data.dedupIdMatch).toBe(true);
    expect(data.allDone).toBe(true);
    expect(data.statuses).toEqual(["succeeded", "succeeded", "succeeded", "succeeded", "succeeded"]);
    expect(data.exitCodes).toEqual([0, 0, 0, 0, 0]);
    expect(data.log1Text).toContain("lane-1");
    expect(existsSync(join(DATA_DIR, "worktrees"))).toBe(true);
  });

  test("rejects concurrent spawns past maxJobs and colliding worktree lanes, and cancels long jobs cleanly", async () => {
    // Spawn 2 colliding spawns on the same lane concurrently; exactly 1 must win.
    const [a, b] = await Promise.allSettled([
      app.jobs.spawn("local", "sleep 20", { worktree: { repo: REPO_DIR, lane: "collide" } }),
      app.jobs.spawn("local", "sleep 20", { worktree: { repo: REPO_DIR, lane: "collide" } }),
    ]);
    const fulfilled = [a, b].filter((x) => x.status === "fulfilled");
    const rejected = [a, b].filter((x) => x.status === "rejected");
    expect(fulfilled.length).toBe(1);
    expect(rejected.length).toBe(1);

    const winnerId = (fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof app.jobs.spawn>>>).value.id;
    const snap = await app.jobs.wait([winnerId], { timeoutSec: 1 });
    expect(snap.done).toBe(false);
    expect(snap.waitExpired).toBe(true);

    const cancelled = await app.jobs.cancel(winnerId, { removeWorktree: true });
    expect(cancelled.status).toBe("cancelled");
  });
});

describe("OAuth 2.1 + PKCE + Rotating Refresh + MCP Streamable HTTP", () => {
  test("full DCR -> CSRF consent -> PKCE code -> confidential auth -> rotating refresh -> MCP call", async () => {
    // 1. Unauthenticated /mcp returns 401 with resource_metadata
    const unauth = await app.handleFetch(new Request("https://mcp.example.test/mcp", { method: "POST" }));
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("www-authenticate")).toContain("oauth-protected-resource");

    // 2. Dynamic Client Registration rejects non-Google redirect_uri
    const badReg = await app.handleFetch(
      new Request("https://mcp.example.test/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_name: "evil", redirect_uris: ["https://evil.example/cb"] }),
      }),
    );
    expect(badReg.status).toBe(400);

    // 3. Valid Google redirect_uri succeeds
    const redirectUri = "https://oauth-redirect.googleusercontent.com/r/my-gemini-app";
    const regRes = await app.handleFetch(
      new Request("https://mcp.example.test/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_name: "gemini", redirect_uris: [redirectUri] }),
      }),
    );
    expect(regRes.status).toBe(201);
    const { client_id, client_secret } = (await regRes.json()) as {
      client_id: string;
      client_secret: string;
    };

    // 4. GET /oauth/authorize yields CSRF cookie + clickjacking headers
    const verifier = "a".repeat(64);
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const getConsent = await app.handleFetch(
      new Request(
        `https://mcp.example.test/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${challenge}&code_challenge_method=S256&state=xyz`,
      ),
    );
    expect(getConsent.status).toBe(200);
    expect(getConsent.headers.get("x-frame-options")).toBe("DENY");
    const csp = getConsent.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain("form-action");
    const setCookie = getConsent.headers.get("set-cookie") ?? "";
    const csrfMatch = setCookie.match(/vps_mcp_csrf=([^;]+)/);
    expect(csrfMatch).not.toBeNull();
    const csrfToken = csrfMatch![1]!;

    // 5. Reject unregistered redirect_uri even on allowed Google origin
    const otherGoogleUri = "https://oauth-redirect.googleusercontent.com/r/other-app";
    const badConsent = await app.handleFetch(
      new Request(
        `https://mcp.example.test/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client_id)}&redirect_uri=${encodeURIComponent(otherGoogleUri)}&code_challenge=${challenge}&code_challenge_method=S256`,
      ),
    );
    expect(badConsent.status).toBe(400);

    // 6. POST /oauth/authorize with valid CSRF + admin secret issues 302 with code
    const form = new FormData();
    form.set("client_id", client_id);
    form.set("redirect_uri", redirectUri);
    form.set("state", "xyz");
    form.set("code_challenge", challenge);
    form.set("code_challenge_method", "S256");
    form.set("scope", "mcp");
    form.set("response_type", "code");
    form.set("csrf_token", csrfToken);
    form.set("passphrase", "  test-admin-secret-12345 \n");
    const authRes = await app.handleFetch(
      new Request("https://mcp.example.test/oauth/authorize", {
        method: "POST",
        headers: { cookie: `vps_mcp_csrf=${csrfToken}` },
        body: form,
      }),
    );
    expect(authRes.status).toBe(302);
    const loc = new URL(authRes.headers.get("location")!);
    const code = loc.searchParams.get("code")!;
    expect(code.length).toBeGreaterThan(20);
    expect(loc.searchParams.get("state")).toBe("xyz");

    // 7. Confidential client WITHOUT client_secret MUST fail with 401
    const noSecret = await app.handleFetch(
      new Request("https://mcp.example.test/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id,
          code,
          redirect_uri: redirectUri,
          code_verifier: verifier,
        }),
      }),
    );
    expect(noSecret.status).toBe(401);

    // 8. Missing redirect_uri MUST fail with 400
    const noRedir = await app.handleFetch(
      new Request("https://mcp.example.test/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id,
          client_secret,
          code,
          code_verifier: verifier,
        }),
      }),
    );
    expect(noRedir.status).toBe(400);

    // 9. Valid exchange succeeds
    const tokRes = await app.handleFetch(
      new Request("https://mcp.example.test/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id,
          client_secret,
          code,
          redirect_uri: redirectUri,
          code_verifier: verifier,
        }),
      }),
    );
    expect(tokRes.status).toBe(200);
    const { access_token, refresh_token, expires_in } = (await tokRes.json()) as {
      access_token: string;
      refresh_token: string;
      expires_in: number;
    };
    expect(expires_in).toBe(7 * 24 * 3600);

    // 10. Stateless /mcp rejects GET with 405
    const getMcp = await app.handleFetch(
      new Request("https://mcp.example.test/mcp", {
        method: "GET",
        headers: { authorization: `Bearer ${access_token}` },
      }),
    );
    expect(getMcp.status).toBe(405);

    // 11. Authenticated MCP tools/list & tools/call
    const mcpHeaders = {
      authorization: `Bearer ${access_token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    const listRes = await app.handleFetch(
      new Request("https://mcp.example.test/mcp", {
        method: "POST",
        headers: mcpHeaders,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }),
    );
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
    expect(listJson.result.tools.map((t) => t.name).sort()).toEqual(["codemode", "codemode_read"]);

    const callRes = await app.handleFetch(
      new Request("https://mcp.example.test/mcp", {
        method: "POST",
        headers: mcpHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "codemode_read", arguments: { code: "return (await vps.targets()).length;" } },
        }),
      }),
    );
    expect(callRes.status).toBe(200);
    const callJson = (await callRes.json()) as { result: { content: Array<{ text: string }> } };
    expect(callJson.result.content[0]!.text).toBe("1");

    // 12. Rotating refresh token works; immediate concurrent retry within grace window does NOT revoke new token,
    //     while a delayed replay outside grace window revokes the whole client token family.
    const refreshRes = await app.handleFetch(
      new Request("https://mcp.example.test/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id,
          client_secret,
          refresh_token,
        }),
      }),
    );
    expect(refreshRes.status).toBe(200);
    const refreshed = (await refreshRes.json()) as {
      access_token: string;
      refresh_token: string;
      expires_in: number;
    };
    expect(refreshed.refresh_token).not.toBe(refresh_token);
    expect(refreshed.expires_in).toBe(7 * 24 * 3600);

    // Immediate retry within 30s grace window -> fails 400 but preserves newly issued access_token
    const concurrentRetry = await app.handleFetch(
      new Request("https://mcp.example.test/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id,
          client_secret,
          refresh_token,
        }),
      }),
    );
    expect(concurrentRetry.status).toBe(400);

    const stillValid = await app.handleFetch(
      new Request("https://mcp.example.test/mcp", {
        method: "POST",
        headers: { ...mcpHeaders, authorization: `Bearer ${refreshed.access_token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
      }),
    );
    expect(stillValid.status).toBe(200);

    // Backdate revoked_at beyond 30s grace window -> delayed replay MUST revoke entire token family
    const { Database } = await import("bun:sqlite");
    const oauthDb = new Database(join(app.config.dataDir, "oauth.sqlite"));
    oauthDb.query("UPDATE oauth_tokens SET revoked_at = revoked_at - 120 WHERE revoked = 1").run();
    oauthDb.close();

    const delayedReplay = await app.handleFetch(
      new Request("https://mcp.example.test/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id,
          client_secret,
          refresh_token,
        }),
      }),
    );
    expect(delayedReplay.status).toBe(400);

    const afterReplay = await app.handleFetch(
      new Request("https://mcp.example.test/mcp", {
        method: "POST",
        headers: { ...mcpHeaders, authorization: `Bearer ${refreshed.access_token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} }),
      }),
    );
    expect(afterReplay.status).toBe(401);
  });

  test("t.image attaches native MCP image content, validates magic bytes, and enforces per-script caps", async () => {
    // 1x1 valid PNG (68 bytes)
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const pngPath = join(WORKSPACE, "pixel.png");
    const txtPath = join(WORKSPACE, "not-an-image.png");
    writeFileSync(pngPath, Buffer.from(pngBase64, "base64"));
    writeFileSync(txtPath, "plain text pretending to be png", "utf8");

    const imgApp = createVpsMcpApp(
      loadConfig({
        dataDir: join(TEST_ROOT, "img-data"),
        authMode: "none",
        targets: app.config.targets,
      }),
    );

    try {
      const mcpHeaders = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      };

      // 1. Initialize exposes server instructions mentioning AGENTS.md / skills / t.image
      const initRes = await imgApp.handleFetch(
        new Request("http://127.0.0.1:8790/mcp", {
          method: "POST",
          headers: mcpHeaders,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-03-26",
              capabilities: {},
              clientInfo: { name: "test", version: "1.0" },
            },
          }),
        }),
      );
      expect(initRes.status).toBe(200);
      const initJson = (await initRes.json()) as { result: { instructions?: string } };
      expect(initJson.result.instructions).toContain("AGENTS.md");
      expect(initJson.result.instructions).toContain("t.image");

      // 2. codemode_read returns text metadata + native MCP image block without dumping base64 in text
      const imgRes = await imgApp.handleFetch(
        new Request("http://127.0.0.1:8790/mcp", {
          method: "POST",
          headers: mcpHeaders,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
              name: "codemode_read",
              arguments: {
                code: `const info = await vps.target().image(${JSON.stringify(pngPath)}); return info;`,
              },
            },
          }),
        }),
      );
      expect(imgRes.status).toBe(200);
      const imgJson = (await imgRes.json()) as {
        result: {
          isError?: boolean;
          content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
        };
      };
      expect(imgJson.result.isError).toBeUndefined();
      expect(imgJson.result.content.length).toBe(2);
      expect(imgJson.result.content[0]!.type).toBe("text");
      expect(imgJson.result.content[0]!.text).not.toContain(pngBase64);
      const parsedMeta = JSON.parse(imgJson.result.content[0]!.text!);
      expect(parsedMeta.attached).toBe(true);
      expect(parsedMeta.mimeType).toBe("image/png");
      expect(imgJson.result.content[1]).toEqual({
        type: "image",
        mimeType: "image/png",
        data: pngBase64,
      });

      // 3. Non-image file with .png extension is rejected by magic bytes
      const badRes = await imgApp.sandbox.run(
        `return await vps.target().image(${JSON.stringify(txtPath)});`,
        { readOnly: true },
      );
      expect(badRes.ok).toBe(false);
      expect(badRes.error).toContain("Unsupported image format");
      expect(badRes.images.length).toBe(0);

      // 4. Exceeding max 4 images per script fails cleanly
      const capRes = await imgApp.sandbox.run(
        `for (let i = 0; i < 5; i++) { await vps.target().image(${JSON.stringify(pngPath)}); } return "ok";`,
        { readOnly: true },
      );
      expect(capRes.ok).toBe(false);
      expect(capRes.error).toContain("Exceeded max attached images");
      expect(capRes.images.length).toBe(0);
    } finally {
      imgApp.close();
    }
  });
});

describe("PiSupervisor (vps.pi via Paseo)", () => {
  function buildFakePaseoDriver() {
    let connected = false;
    const workspaces: Array<Record<string, unknown>> = [
      {
        id: "wks_existing_local",
        name: "workspace",
        workspaceKind: "directory",
        workspaceDirectory: WORKSPACE,
        status: "done",
        archivedAt: null,
        background: false,
      },
    ];
    const agents = new Map<string, Record<string, unknown>>();
    const timelines = new Map<string, Array<{ seqStart: number; timestamp: string; item: Record<string, unknown> }>>();
    const sentMessages: Array<{ agentId: string; text: string; behavior?: string; imageCount: number }> = [];
    const queue = new Map<string, Array<Record<string, unknown>>>();
    let wsSeq = 1;
    let agentSeq = 1;

    const driver: PaseoDriver = {
      get isConnected() {
        return connected;
      },
      async connect() {
        connected = true;
      },
      async close() {
        connected = false;
      },
      async listProviderModels() {
        return {
          models: [
            {
              id: "google-ai-ultra/gemini-4-neon",
              label: "Gemini 4 Neon",
              isDefault: true,
              contextWindowMaxTokens: 300_000,
              defaultThinkingOptionId: "high",
              thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }],
            },
            {
              id: "google-ai-ultra/gemini-3.5-flash-lite",
              label: "Gemini 3.5 Flash-Lite",
              isDefault: false,
              defaultThinkingOptionId: "medium",
              thinkingOptions: [{ id: "minimal" }, { id: "low" }, { id: "medium" }, { id: "high" }],
            },
          ],
        };
      },
      async fetchWorkspaces() {
        return { entries: workspaces as never[], pageInfo: { nextCursor: null } };
      },
      async createWorkspace(input) {
        const src = (input.source ?? {}) as Record<string, unknown>;
        const id = `wks_new_${wsSeq++}`;
        const dir = src.kind === "worktree" ? join(WORKSPACE, "subproject") : String(src.path ?? WORKSPACE);
        const ws = {
          id,
          name: String(input.title ?? id),
          workspaceKind: String(src.kind ?? "directory"),
          workspaceDirectory: dir,
          archivedAt: null,
          background: Boolean(input.background),
        };
        workspaces.push(ws);
        return { workspace: ws };
      },
      async fetchAgentHistory() {
        return {
          entries: Array.from(agents.values()).map((agent) => ({ agent })),
          pageInfo: { nextCursor: null },
        };
      },
      async fetchAgent({ agentId }) {
        const hit = agents.get(agentId);
        return hit ? { agent: hit } : null;
      },
      async createAgent(opts) {
        const seq = agentSeq++;
        const id = `${String(seq).padEnd(8, "0")}-2222-3333-4444-${String(seq).padStart(12, "0")}`;
        const rec: Record<string, unknown> = {
          id,
          provider: "pi",
          cwd: opts.cwd,
          workspaceId: opts.workspaceId,
          title: opts.title ?? "Pi Task",
          model: opts.model ?? "google-ai-ultra/gemini-4-neon",
          thinkingOptionId: opts.thinkingOptionId ?? "high",
          effectiveThinkingOptionId: opts.thinkingOptionId ?? "high",
          status: "running",
          labels: opts.labels ?? {},
          pendingPermissions: [
            { id: "perm_ask_1", kind: "question", name: "ask_user", description: "Pick approach A or B?" },
          ],
          createdAt: "2026-12-13T18:00:00.000Z",
          updatedAt: "2026-12-13T18:00:00.000Z",
          archivedAt: null,
        };
        agents.set(id, rec);
        timelines.set(id, [
          { seqStart: 1, timestamp: "2026-12-13T18:00:01Z", item: { type: "user_message", text: opts.initialPrompt } },
          { seqStart: 2, timestamp: "2026-12-13T18:00:02Z", item: { type: "reasoning", text: "Analyzing module boundaries" } },
          {
            seqStart: 3,
            timestamp: "2026-12-13T18:00:03Z",
            item: {
              type: "tool_call",
              callId: "tc_1",
              name: "bash",
              status: "running",
              detail: { type: "shell", command: "bun test" },
            },
          },
          { seqStart: 4, timestamp: "2026-12-13T18:00:04Z", item: { type: "assistant_message", text: "Initial pass ready." } },
        ]);
        queue.set(id, []);
        return rec;
      },
      async updateAgent(agentId, updates) {
        const a = agents.get(agentId)!;
        if (updates.name !== undefined) a.title = updates.name;
        if (updates.labels !== undefined) a.labels = updates.labels;
      },
      async setAgentModel(agentId, modelId) {
        agents.get(agentId)!.model = modelId;
      },
      async setAgentThinkingOption(agentId, thinkingId) {
        const a = agents.get(agentId)!;
        a.thinkingOptionId = thinkingId;
        a.effectiveThinkingOptionId = thinkingId;
      },
      async setAgentMode(agentId, modeId) {
        agents.get(agentId)!.currentModeId = modeId;
      },
      async sendAgentMessage(agentId, text, opts) {
        sentMessages.push({
          agentId,
          text,
          behavior: opts?.activeTurnBehavior,
          imageCount: opts?.images?.length ?? 0,
        });
        if (opts?.activeTurnBehavior === "queue") {
          const q = queue.get(agentId) ?? [];
          q.push({ id: `q_${q.length + 1}`, text });
          queue.set(agentId, q);
          return { deliveryStatus: "queued", activeTurnBehavior: "queue" };
        }
        return { deliveryStatus: "sent", activeTurnBehavior: opts?.activeTurnBehavior };
      },
      async cancelAgent(agentId) {
        agents.get(agentId)!.status = "idle";
      },
      async archiveAgent(agentId) {
        const ts = "2026-12-13T19:00:00.000Z";
        agents.get(agentId)!.archivedAt = ts;
        return { archivedAt: ts };
      },
      async deleteAgent(agentId) {
        agents.delete(agentId);
      },
      async fetchAgentTimeline(agentId, opts) {
        const all = timelines.get(agentId) ?? [];
        const cur = opts?.cursor as { epoch: string; seq: number } | undefined;
        const entries =
          opts?.direction === "after" && cur ? all.filter((e) => e.seqStart > cur.seq) : all;
        const last = entries[entries.length - 1];
        return {
          epoch: "ep_1",
          entries,
          startCursor: entries[0] ? { epoch: "ep_1", seq: entries[0].seqStart } : null,
          endCursor: last ? { epoch: "ep_1", seq: last.seqStart } : null,
          agent: agents.get(agentId) ?? null,
        };
      },
      async listAgentQueue(agentId) {
        return { held: false, items: queue.get(agentId) ?? [] };
      },
      async withdrawAgentQueueItem(agentId, messageId) {
        const q = (queue.get(agentId) ?? []).filter((x) => x.id !== messageId);
        queue.set(agentId, q);
        return { withdrawn: true };
      },
      async promoteAgentQueueItem(_agentId, messageId, behavior) {
        return { promoted: true, dispatchedIds: [messageId], behavior };
      },
      async listProviderSubagents() {
        return {
          subagents: [{ id: "sub_scout_1", title: "general", status: "completed" }],
          error: null,
        };
      },
      async fetchProviderSubagentTimeline() {
        return {
          epoch: "sub_ep_1",
          entries: [{ seqStart: 1, timestamp: "2026-12-13T18:00:02Z", item: { type: "assistant_message", text: "Scout report" } }],
          endCursor: { epoch: "sub_ep_1", seq: 1 },
        };
      },
      async respondToPermissionAndWait(agentId, requestId, response) {
        const a = agents.get(agentId)!;
        a.pendingPermissions = ((a.pendingPermissions as Array<{ id: string }>) ?? []).filter(
          (p) => p.id !== requestId,
        );
        if (response.behavior === "allow") a.status = "idle";
        return { requestId, resolved: true };
      },
      async waitForFinish(agentId) {
        const a = agents.get(agentId)!;
        return {
          status: a.status === "running" ? "permission" : "idle",
          final: a,
          error: null,
          lastMessage: "Initial pass ready.",
        };
      },
      observePluginRpc(_pluginId, method) {
        return {
          ready: Promise.resolve(
            method === "workflows.watch_agent"
              ? { runs: [{ runId: "wf_run_1", workflowName: "audit", status: "running", counts: { total: 2, completed: 1, running: 1, failed: 0, queued: 0 } }] }
              : null,
          ),
          async release() {},
        };
      },
      async invokePluginRpc(_pluginId, method, input) {
        return { method, input, found: true, entries: [{ id: "e1", role: "assistant", text: "Step ok" }] };
      },
    };

    return { driver, workspaces, sentMessages };
  }

  test("orchestrates Pi lifecycle, thinking levels, workspace reuse, cursor folding, steering, permissions, and workflows", async () => {
    const fake = buildFakePaseoDriver();
    const piDataDir = join(TEST_ROOT, "pi-data");
    const piApp = createVpsMcpApp(
      loadConfig({
        dataDir: piDataDir,
        authMode: "none",
        targets: app.config.targets,
      }),
      { paseoDriver: fake.driver },
    );

    try {
      // 1. codemode_read blocks mutating vps.pi methods while permitting read-only discovery
      const roBlock = await piApp.sandbox.run(`return await vps.pi.spawn("mutate");`, { readOnly: true });
      expect(roBlock.ok).toBe(false);

      const modelsRes = await piApp.sandbox.run(`return await vps.pi.models();`, { readOnly: true });
      expect(modelsRes.ok).toBe(true);
      const catalog = JSON.parse(modelsRes.output);
      expect(catalog.defaultModel).toBe("google-ai-ultra/gemini-4-neon");
      expect(catalog.models[0].thinkingLevels).toContain("xhigh");

      // 2. Non-existent cwd fails fast before hitting Paseo's libuv chdir ENOENT
      const badCwd = await piApp.sandbox.run(
        `return await vps.pi.spawn({ prompt: "hi", cwd: "/root/code/definitely-missing-dir-xyz" });`,
        { readOnly: false },
      );
      expect(badCwd.ok).toBe(false);
      expect(badCwd.error).toContain("Working directory does not exist");

      // 3. Spawn resolves bare model + :thinking suffix, reuses existing local workspace, deduplicates key, and drives steer/queue/configure/permit/workflow
      const flowRes = await piApp.sandbox.run(
        `
        const spawned = await vps.pi.spawn({
          prompt: "Audit concurrency invariants",
          cwd: ${JSON.stringify(WORKSPACE)},
          model: "gemini-4-neon:xhigh",
          key: "audit-run-1",
        });
        const [dupA, dupB] = await Promise.all([
          vps.pi.spawn({ prompt: "DupA", cwd: ${JSON.stringify(WORKSPACE)}, key: "audit-run-1" }),
          vps.pi.spawn({ prompt: "DupB", cwd: ${JSON.stringify(WORKSPACE)}, key: "audit-run-1" }),
        ]);
        const dup = { deduplicated: dupA.deduplicated && dupB.deduplicated, agent: dupA.agent };
        const id = spawned.agent.shortId;

        const snap1 = await vps.pi.status(id);
        const snapEmptyDelta = await vps.pi.status(id, { cursor: snap1.activity.nextCursor });

        await vps.pi.steer(id, "Focus on lock ordering first");
        const queued = await vps.pi.followUp(id, ["Run narrow unit tests", "Summarize diff"]);
        const cfg = await vps.pi.configure(id, {
          thinking: "medium",
          title: "Lock Audit",
          withdrawQueueId: "q_2",
        });
        const perm = await vps.pi.permit(id, { behavior: "allow" });
        const waited = await vps.pi.wait([id], { mode: "all", timeoutSec: 5 });

        const subTl = await vps.pi.subagent(id, "sub_scout_1");
        const stepTl = await vps.pi.workflowStep("wf_run_1", "scout");

        const wf = await vps.pi.workflow({
          cwd: ${JSON.stringify(WORKSPACE)},
          worktree: "wf-lane",
          model: "gemini-3.5-flash-lite:low",
          script: 'const s = await runs.run("scout", { agent: "general", task: "Scan" }); return s.output;',
        });

        const stopped = await vps.pi.stop(id, { archive: true });
        return { spawned, dup, snap1, snapEmptyDelta, queued, cfg, perm, waited, subTl, stepTl, wf, stopped };
        `,
        { readOnly: false },
      );
      if (!flowRes.ok) throw new Error("flowRes failed: " + flowRes.error);
      expect(flowRes.ok).toBe(true);
      const out = JSON.parse(flowRes.output);

      // Reused existing local workspace ("wks_existing_local"), while workflow worktree created 1 new worktree workspace
      expect(out.spawned.agent.workspaceId).toBe("wks_existing_local");
      expect(out.spawned.agent.model).toBe("google-ai-ultra/gemini-4-neon");
      expect(out.spawned.agent.thinking).toBe("xhigh");
      expect(out.dup.deduplicated).toBe(true);
      expect(out.dup.agent.id).toBe(out.spawned.agent.id);
      expect(fake.workspaces.length).toBe(2);

      // Folded status + preserved delta cursor across empty update + live workflow plugin view
      expect(out.snap1.activity.runningTools[0].target).toBe("bun test");
      expect(out.snap1.activity.latestThinking).toContain("Analyzing module boundaries");
      expect(out.snap1.workflows[0].runId).toBe("wf_run_1");
      expect(out.snap1.subagents[0].id).toBe("sub_scout_1");
      expect(out.snapEmptyDelta.activity.items.length).toBe(0);
      expect(out.snapEmptyDelta.activity.nextCursor).toEqual(out.snap1.activity.nextCursor);

      // Explicit steer vs queue behavior bindings (never defaulting to human interrupt)
      expect(fake.sentMessages[0]).toMatchObject({ text: "Focus on lock ordering first", behavior: "steer" });
      expect(fake.sentMessages[1]).toMatchObject({ text: "Run narrow unit tests", behavior: "queue" });
      expect(fake.sentMessages[2]).toMatchObject({ text: "Summarize diff", behavior: "queue" });
      expect(out.queued.queuedCount).toBe(2);

      // Dynamic thinking & title updates + permission resolution + wait completion
      expect(out.cfg.agent.thinking).toBe("medium");
      expect(out.cfg.agent.title).toBe("Lock Audit");
      expect(out.perm.resolvedRequestIds).toEqual(["perm_ask_1"]);
      expect(out.waited.done).toBe(true);
      expect(out.subTl.items[0].text).toBe("Scout report");
      expect(out.stepTl.found).toBe(true);

      // Workflow script materialized inside dataDir/pi/workflows (never /tmp)
      expect(out.wf.scriptPath.startsWith(join(piDataDir, "pi", "workflows"))).toBe(true);
      expect(existsSync(out.wf.scriptPath)).toBe(true);
      expect(out.wf.createdWorktree).toBe(true);
      expect(out.wf.agent.model).toBe("google-ai-ultra/gemini-3.5-flash-lite");
      expect(out.wf.agent.thinking).toBe("low");
      expect(out.stopped.status).toBe("archived");
    } finally {
      piApp.close();
    }
  });
});
