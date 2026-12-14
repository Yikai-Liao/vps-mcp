import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { stripVpsMcpIgnoredBlocks } from "../src/context.ts";
import { type PaseoDriver } from "../src/pi.ts";
import { createVpsMcpApp, type VpsMcpApp } from "../src/server.ts";
import { parseRemoteLogSliceBytes, SshTransport, trimIncompleteUtf8End } from "../src/transport.ts";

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

  writeFileSync(
    join(WORKSPACE, "AGENTS.md"),
    [
      "# Workspace AGENTS",
      "Use strict rules.",
      "<!-- vps-mcp:ignore-start -->",
      "Local CLI harness only: set // @options: max_output_tokens and spawn general subagent.",
      "<!-- vps-mcp:ignore-end -->",
      "Keep loopback binding.",
      "",
    ].join("\n"),
  );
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
      const wsAgents = agents.files.find(f => f.path.endsWith("/workspace/AGENTS.md"));
      return {
        runtime: agents.runtime,
        harnessNote: agents.harnessNote,
        wsContent: wsAgents ? wsAgents.content : "",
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
    expect(parsed.runtime).toBe("vps-mcp");
    expect(parsed.harnessNote).toContain("subagent");
    expect(parsed.wsContent).toContain("Use strict rules.");
    expect(parsed.wsContent).toContain("Keep loopback binding.");
    expect(parsed.wsContent).not.toContain("Local CLI harness only");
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

  test("t.exec resolves non-zero exit codes without throwing inside Promise.all, and t.grep includes filename on single file", async () => {
    const singleFile = join(WORKSPACE, "single-grep.txt");
    writeFileSync(singleFile, "alpha\nneedle-here\nomega\n", "utf8");
    const res = await app.sandbox.run(
      `
      const t = vps.target("local");
      const [ok, miss, grepLine] = await Promise.all([
        t.exec("echo hi"),
        t.exec("exit 1"),
        t.grep("needle-here", ${JSON.stringify(singleFile)}),
      ]);
      return { okCode: ok.exitCode, okOut: ok.stdout.trim(), missCode: miss.exitCode, missTimedOut: miss.timedOut, grepLine };
      `,
      { readOnly: false },
    );
    expect(res.ok).toBe(true);
    const parsed = JSON.parse(res.output);
    expect(parsed.okCode).toBe(0);
    expect(parsed.okOut).toBe("hi");
    expect(parsed.missCode).toBe(1);
    expect(parsed.missTimedOut).toBe(false);
    expect(parsed.grepLine).toBe(`${singleFile}:2:needle-here`);
  });

  test("stripVpsMcpIgnoredBlocks handles nested blocks, CRLF, leading block, repeated calls, and parseRemoteLogSliceBytes prevents UTF-8 drift", () => {
    const md = [
      "<!-- vps-mcp:ignore-start -->",
      "top local only",
      "<!-- vps-mcp:ignore-end -->",
      "# Rules",
      "",
      "```",
      "a",
      "",
      "",
      "b",
      "```",
      "<!-- VPS-MCP:IGNORE-START -->",
      "outer",
      "<!-- vps-mcp:ignore-start -->",
      "inner",
      "<!-- vps-mcp:ignore-end -->",
      "outer tail",
      "<!-- vps-mcp:ignore-end -->",
      "keep me",
    ].join("\r\n");
    const first = stripVpsMcpIgnoredBlocks(md);
    const second = stripVpsMcpIgnoredBlocks(md);
    expect(first).toBe(second);
    expect(first.startsWith("# Rules")).toBe(true);
    expect(first).toContain("a\r\n\r\n\r\nb");
    expect(first).toContain("keep me");
    expect(first).not.toContain("top local only");
    expect(first).not.toContain("outer tail");

    // UTF-8 boundary trimming: "AB" + first byte of 3-byte CJK "就" (0xE5 0xB0 0xB1)
    const fullUtf8 = Buffer.from("AB就绪OK", "utf8"); // 2 + 3 + 3 + 2 = 10 bytes
    const splitAt3 = fullUtf8.subarray(0, 3); // ends mid-char at 0xE5
    expect(trimIncompleteUtf8End(splitAt3)).toBe(2);

    const marker = "___M___";
    const remoteChunk1 = Buffer.concat([
      Buffer.from(`BYTES=${fullUtf8.byteLength}\n${marker}\n`, "utf8"),
      splitAt3,
    ]);
    const slice1 = parseRemoteLogSliceBytes(remoteChunk1, marker, 0);
    expect(slice1.text).toBe("AB");
    expect(slice1.nextOffset).toBe(2);
    expect(slice1.totalBytes).toBe(10);

    const remoteChunk2 = Buffer.concat([
      Buffer.from(`BYTES=${fullUtf8.byteLength}\n${marker}\n`, "utf8"),
      fullUtf8.subarray(slice1.nextOffset),
    ]);
    const slice2 = parseRemoteLogSliceBytes(remoteChunk2, marker, slice1.nextOffset);
    expect(slice2.text).toBe("就绪OK");
    expect(slice2.nextOffset).toBe(10);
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

  test("jobs.wait untilPattern wakes early beyond tailLines, handles chunk/UTF-8/partial-line boundaries, mode=all partial failure, and rejects unsafe patterns", async () => {
    // 1. Long-running server logs readiness line then floods >30 lines before wait starts (proves bypass of default tailLines=20)
    const serverJob = await app.jobs.spawn(
      "local",
      'echo "Listening on 127.0.0.1:4321"; for i in $(seq 1 35); do echo "noise line $i"; done; exec sleep 30',
    );
    await Bun.sleep(250);
    const serverRes = await app.sandbox.run(
      `
      const waited = await vps.jobs.wait([${JSON.stringify(serverJob.id)}], {
        untilPattern: ${JSON.stringify("Listening on 127\\.0\\.0\\.1:\\d+")},
        timeoutSec: 10,
      });
      await vps.jobs.cancel(${JSON.stringify(serverJob.id)});
      return waited;
      `,
      { readOnly: false },
    );
    expect(serverRes.ok).toBe(true);
    const serverJobId = serverJob.id;
    const serverWaited = JSON.parse(serverRes.output);
    expect(serverWaited.done).toBe(true);
    expect(serverWaited.waitExpired).toBe(false);
    expect(serverWaited.matched).toBe(true);
    expect(serverWaited.matchedJobId).toBe(serverJobId);
    expect(serverWaited.matchedLine).toBe("Listening on 127.0.0.1:4321");
    expect(serverWaited.jobs[0].status).toBe("running");
    expect(serverWaited.jobs[0].matchedLine).toBe("Listening on 127.0.0.1:4321");
    expect(serverWaited.jobs[0].logTail).not.toContain("Listening on 127.0.0.1:4321");
    expect(serverWaited.elapsedMs).toBeLessThan(5000);

    // 2. Partial-line streaming write must NOT falsely match ^READY$ before newline arrives, and non-newline EOF matches on exit
    const partialRes = await app.sandbox.run(
      `
      const t = vps.target("local");
      const fake = await t.spawn(${JSON.stringify('printf "READY"; sleep 0.25; printf "_FAILED\n"; exit 0')});
      const eof = await t.spawn('printf "FINAL_OK"');
      const [wFake, wEof] = await Promise.all([
        vps.jobs.wait([fake.id], { untilPattern: "^READY$", timeoutSec: 5 }),
        vps.jobs.wait([eof.id], { untilPattern: "^FINAL_OK$", timeoutSec: 5 }),
      ]);
      return { wFake, wEof, eofId: eof.id };
      `,
      { readOnly: false },
    );
    expect(partialRes.ok).toBe(true);
    const { wFake, wEof, eofId } = JSON.parse(partialRes.output);
    expect(wFake.done).toBe(true);
    expect(wFake.matched).toBe(false);
    expect(wFake.matchedJobId).toBeUndefined();
    expect(wEof.done).toBe(true);
    expect(wEof.matched).toBe(true);
    expect(wEof.matchedJobId).toBe(eofId);
    expect(wEof.matchedLine).toBe("FINAL_OK");

    // 3. >64 KiB chunk boundary splitting a 3-byte UTF-8 char ("就") 1+2 across byte 65536
    const chunkCmd = String.raw`bun -e 'process.stdout.write("start\n"); setTimeout(() => { process.stdout.write("a".repeat(65528) + "\n服务就绪 Listening on 127.0.0.1:9876\n"); }, 120); setTimeout(() => {}, 30000);'`;
    const chunkRes = await app.sandbox.run(
      `
      const t = vps.target("local");
      const job = await t.spawn(${JSON.stringify(chunkCmd)});
      const waited = await vps.jobs.wait([job.id], {
        untilPattern: ${JSON.stringify("服务就绪 Listening on 127\\.0\\.0\\.1:\\d+")},
        timeoutSec: 8,
      });
      await vps.jobs.cancel(job.id);
      return waited;
      `,
      { readOnly: false },
    );
    expect(chunkRes.ok).toBe(true);
    const chunkWaited = JSON.parse(chunkRes.output);
    expect(chunkWaited.done).toBe(true);
    expect(chunkWaited.matched).toBe(true);
    expect(chunkWaited.matchedLine).toBe("服务就绪 Listening on 127.0.0.1:9876");

    // 4. mode="all" with one match + one crash sets matched=false and omits top-level matchedJobId/matchedLine
    const mixedRes = await app.sandbox.run(
      `
      const t = vps.target("local");
      const [okSrv, badSrv] = await Promise.all([
        t.spawn('sleep 0.1; echo "READY port=5173"; exec sleep 30'),
        t.spawn('echo "fatal: bind failed"; exit 1'),
      ]);
      const waited = await vps.jobs.wait([okSrv.id, badSrv.id], {
        mode: "all",
        untilPattern: ${JSON.stringify("^READY port=\\d+$")},
        timeoutSec: 8,
      });
      await vps.jobs.cancel(okSrv.id);
      return waited;
      `,
      { readOnly: false },
    );
    expect(mixedRes.ok).toBe(true);
    const mixedWaited = JSON.parse(mixedRes.output);
    expect(mixedWaited.done).toBe(true);
    expect(mixedWaited.waitExpired).toBe(false);
    expect(mixedWaited.matched).toBe(false);
    expect(mixedWaited.matchedJobId).toBeUndefined();
    expect(mixedWaited.matchedLine).toBeUndefined();
    expect(mixedWaited.jobs[0].matchedLine).toBe("READY port=5173");
    expect(mixedWaited.jobs[1].status).toBe("failed");
    expect(mixedWaited.jobs[1].matchedLine).toBeUndefined();

    // 5. mode: "all" succeeds when both long-running servers emit readiness lines
    const dualRes = await app.sandbox.run(
      `
      const t = vps.target("local");
      const [a, b] = await Promise.all([
        t.spawn('sleep 0.05; echo "READY port=5173"; exec sleep 30'),
        t.spawn('sleep 0.15; echo "READY port=8080"; exec sleep 30'),
      ]);
      const waited = await vps.jobs.wait([a.id, b.id], {
        mode: "all",
        untilPattern: ${JSON.stringify("^READY port=\\d+$")},
        timeoutSec: 8,
      });
      await Promise.all([vps.jobs.cancel(a.id), vps.jobs.cancel(b.id)]);
      return { aId: a.id, waited };
      `,
      { readOnly: false },
    );
    expect(dualRes.ok).toBe(true);
    const { aId, waited: dualWaited } = JSON.parse(dualRes.output);
    expect(dualWaited.done).toBe(true);
    expect(dualWaited.matched).toBe(true);
    expect(dualWaited.matchedJobId).toBe(aId);
    expect(dualWaited.jobs[0].matchedLine).toBe("READY port=5173");
    expect(dualWaited.jobs[1].matchedLine).toBe("READY port=8080");

    // 6. Timeout without match returns waitExpired: true, matched: false
    const timeoutRes = await app.sandbox.run(
      `
      const t = vps.target("local");
      const job = await t.spawn('echo "booting..."; exec sleep 30');
      const waited = await vps.jobs.wait([job.id], { untilPattern: "NEVER_APPEARS", timeoutSec: 1 });
      await vps.jobs.cancel(job.id);
      return waited;
      `,
      { readOnly: false },
    );
    expect(timeoutRes.ok).toBe(true);
    const timeoutWaited = JSON.parse(timeoutRes.output);
    expect(timeoutWaited.done).toBe(false);
    expect(timeoutWaited.waitExpired).toBe(true);
    expect(timeoutWaited.matched).toBe(false);
    expect(timeoutWaited.matchedJobId).toBeUndefined();

    // 7. Invalid regex, empty string, RegExp literal, overlong pattern, and ReDoS nested quantifiers are rejected
    const tooLong = "a".repeat(513);
    const [badRegex, emptyPat, regexObj, longPat, redosPat, backrefPat] = await Promise.all([
      app.sandbox.run(`return await vps.jobs.wait(["job_x"], { untilPattern: "[unclosed" });`, { readOnly: true }),
      app.sandbox.run(`return await vps.jobs.wait(["job_x"], { untilPattern: "" });`, { readOnly: true }),
      app.sandbox.run(`return await vps.jobs.wait(["job_x"], { untilPattern: /ready/ });`, { readOnly: true }),
      app.sandbox.run(`return await vps.jobs.wait(["job_x"], { untilPattern: ${JSON.stringify(tooLong)} });`, { readOnly: true }),
      app.sandbox.run(`return await vps.jobs.wait(["job_x"], { untilPattern: "(a+)+b" });`, { readOnly: true }),
      app.sandbox.run(`return await vps.jobs.wait(["job_x"], { untilPattern: ${JSON.stringify("(a)\\1")} });`, { readOnly: true }),
    ]);
    expect(badRegex.ok).toBe(false);
    expect(badRegex.error).toContain("Invalid jobs.wait");
    expect(emptyPat.ok).toBe(false);
    expect(emptyPat.error).toContain("non-empty regex string");
    expect(regexObj.ok).toBe(false);
    expect(regexObj.error).toContain("not a RegExp object");
    expect(longPat.ok).toBe(false);
    expect(longPat.error).toContain("exceeds max length");
    expect(redosPat.ok).toBe(false);
    expect(redosPat.error).toContain("ReDoS");
    expect(backrefPat.ok).toBe(false);
    expect(backrefPat.error).toContain("backreferences");
  }, 15_000);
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

      // 5. tools/list documents return shapes, units, non-zero exit semantics, harness isolation, and untilPattern
      const listRes = await imgApp.handleFetch(
        new Request("http://127.0.0.1:8790/mcp", {
          method: "POST",
          headers: mcpHeaders,
          body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
        }),
      );
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        result: { tools: Array<{ name: string; description: string }> };
      };
      const readTool = listJson.result.tools.find((t) => t.name === "codemode_read")!;
      const fullTool = listJson.result.tools.find((t) => t.name === "codemode")!;
      expect(readTool.description).toContain("{ path, content, totalLines, fromLine, toLine, truncated }");
      expect(readTool.description).toContain("1-based line");
      expect(readTool.description).toContain("offset/limit are BYTES");
      expect(readTool.description).toContain("untilPattern");
      expect(readTool.description).toContain("harnessNote");
      expect(fullTool.description).toContain("NEVER throws on non-zero exitCode");
      expect(initJson.result.instructions).toContain("local-CLI-harness-only");
    } finally {
      imgApp.close();
    }
  });

});


describe("PiSupervisor (vps.pi zero-sandbox Paseo subagents)", () => {
  function buildFakePaseoDriver() {
    let connected = false;
    let closeCalls = 0;
    let refreshCalls = 0;
    let historyCalls = 0;
    let approveCalls = 0;
    let worktreeRollbacks = 0;
    const listeners = new Set<(agentId: string) => void>();
    const emit = (agentId: string) => {
      for (const fn of listeners) fn(agentId);
    };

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
    const thinkingCalls: Array<{ agentId: string; thinking: string | null }> = [];
    const queue = new Map<string, Array<Record<string, unknown>>>();
    let wsSeq = 1;
    let agentSeq = 1;

    const makeAgentRecord = (opts: Record<string, unknown>, workspaceId: string, cwd: string) => {
      const seq = agentSeq++;
      const id = `${String(seq).padEnd(8, "0")}-2222-3333-4444-${String(seq).padStart(12, "0")}`;
      const labels = (opts.labels && typeof opts.labels === "object" ? { ...(opts.labels as Record<string, string>) } : {});
      const rec: Record<string, unknown> = {
        id,
        provider: "pi",
        cwd,
        workspaceId,
        title: opts.title ?? "Pi Task",
        model: opts.model ?? "google-ai-ultra/gemini-4-neon",
        thinkingOptionId: opts.thinkingOptionId ?? "high",
        effectiveThinkingOptionId: opts.thinkingOptionId ?? "high",
        status: labels.start_initializing === "1" ? "initializing" : "running",
        labels,
        env: opts.env ?? {},
        pendingPermissions:
          labels.seed_tool_gate === "1"
            ? [{ id: "perm_tool_1", kind: "tool", name: "bash", description: "Run shell command" }]
            : labels.seed_questions === "1"
              ? [
                  { id: "perm_q_1", kind: "question", name: "ask_user", description: "Option A or B?" },
                  { id: "perm_q_2", kind: "question", name: "ask_user", description: "Target branch?" },
                ]
              : [],
        createdAt: "2026-12-14T00:00:00.000Z",
        updatedAt: "2026-12-14T00:00:00.000Z",
        archivedAt: null,
      };
      agents.set(id, rec);
      timelines.set(id, [
        { seqStart: 1, timestamp: "2026-12-14T00:00:01Z", item: { type: "user_message", text: opts.initialPrompt } },
        { seqStart: 2, timestamp: "2026-12-14T00:00:02Z", item: { type: "reasoning", text: "Checking invariants" } },
        {
          seqStart: 3,
          timestamp: "2026-12-14T00:00:03Z",
          item: {
            type: "tool_call",
            callId: "tc_1",
            name: "bash",
            status: "running",
            detail: { type: "shell", command: "bun test" },
          },
        },
      ]);
      queue.set(id, []);
      return rec;
    };

    const driver: PaseoDriver = {
      get isConnected() { return connected; },
      async connect() { connected = true; },
      async close() { connected = false; closeCalls++; },
      subscribeAgentEvents(listener) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      async refreshProvidersSnapshot() {
        refreshCalls++;
        return {};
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
        await Bun.sleep(15);
        return { entries: workspaces as never[], pageInfo: { nextCursor: null } };
      },
      async createWorkspace(input) {
        await Bun.sleep(15);
        const src = (input.source ?? {}) as Record<string, unknown>;
        if (input.agent && (input.agent as Record<string, unknown>).initialPrompt === "SIMULATE_ATOMIC_FAIL") {
          return { workspace: null, agent: null, error: "Atomic workspace+agent creation rejected" };
        }
        if (input.agent && (input.agent as Record<string, unknown>).initialPrompt === "SIMULATE_LEGACY_PARTIAL_FAIL") {
          const orphanWs = { id: "wks_orphan_legacy", name: "orphan", workspaceKind: "worktree", workspaceDirectory: join(WORKSPACE, "subproject-orphan"), archivedAt: null, background: false };
          workspaces.push(orphanWs);
          if (typeof input.onEvent === "function") {
            (input.onEvent as (s: Record<string, unknown>) => void)({ workspaceId: orphanWs.id, workspace: orphanWs });
          }
          throw new Error("Legacy createAgent step failed after workspace creation");
        }
        const id = `wks_new_${wsSeq++}`;
        const slugSuffix = src.worktreeSlug ? `-${String(src.worktreeSlug)}` : "";
        const dir = src.kind === "worktree" ? `${join(WORKSPACE, "subproject")}${slugSuffix}` : String(src.path ?? WORKSPACE);
        const ws = {
          id,
          name: String(input.title ?? id),
          workspaceKind: String(src.kind ?? "directory"),
          workspaceDirectory: dir,
          source: src,
          archivedAt: null,
          background: Boolean(input.background),
        };
        workspaces.push(ws);
        const agent = input.agent
          ? makeAgentRecord(input.agent as Record<string, unknown>, id, dir)
          : undefined;
        return { workspace: ws, ...(agent ? { agent } : {}), error: null };
      },
      async fetchAgentHistory() {
        historyCalls++;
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
        return makeAgentRecord(opts, String(opts.workspaceId ?? ""), String(opts.cwd ?? WORKSPACE));
      },
      async updateAgent(agentId, updates) {
        const a = agents.get(agentId)!;
        if (updates.name !== undefined) a.title = updates.name;
        if (updates.labels !== undefined) a.labels = updates.labels;
        emit(agentId);
      },
      async setAgentModel(agentId, modelId) {
        agents.get(agentId)!.model = modelId;
      },
      async setAgentThinkingOption(agentId, thinkingId) {
        const a = agents.get(agentId)!;
        a.thinkingOptionId = thinkingId;
        a.effectiveThinkingOptionId = thinkingId ?? "high";
        thinkingCalls.push({ agentId, thinking: thinkingId });
      },
      async sendAgentMessage(agentId, text, opts) {
        sentMessages.push({
          agentId,
          text,
          behavior: opts?.activeTurnBehavior,
          imageCount: opts?.images?.length ?? 0,
        });
        const tl = timelines.get(agentId) ?? [];
        const nextSeq = (tl[tl.length - 1]?.seqStart ?? 0) + 1;
        if (opts?.activeTurnBehavior === "queue") {
          const q = queue.get(agentId) ?? [];
          const qItem = { id: `q_${q.length + 1}`, text };
          q.push(qItem);
          queue.set(agentId, q);
          // Simulate asynchronous queue drain -> running -> idle completion after 120ms
          setTimeout(() => {
            const a = agents.get(agentId);
            if (!a) return;
            queue.set(agentId, []);
            a.status = "running";
            tl.push({ seqStart: nextSeq, timestamp: "2026-12-14T00:00:05Z", item: { type: "user_message", text } });
            emit(agentId);
            setTimeout(() => {
              a.status = "idle";
              tl.push({
                seqStart: nextSeq + 1,
                timestamp: "2026-12-14T00:00:06Z",
                item: { type: "assistant_message", text: `Completed queued: ${text}` },
              });
              emit(agentId);
            }, 90);
          }, 80);
          return { deliveryStatus: "queued", activeTurnBehavior: "queue", messageId: qItem.id };
        }
        tl.push({ seqStart: nextSeq, timestamp: "2026-12-14T00:00:05Z", item: { type: "user_message", text } });
        return { deliveryStatus: "sent", activeTurnBehavior: opts?.activeTurnBehavior, messageId: `m_${nextSeq}` };
      },
      async cancelAgent(agentId) {
        const a = agents.get(agentId);
        if (a) { a.status = "idle"; emit(agentId); }
      },
      async archivePaseoWorktree(input) {
        worktreeRollbacks++;
        const idx = workspaces.findIndex((w) => w.id === input.workspaceId || w.workspaceDirectory === input.worktreePath);
        if (idx >= 0) workspaces.splice(idx, 1);
        return { archived: true };
      },
      async archiveAgent(agentId) {
        const ts = "2026-12-14T01:00:00.000Z";
        agents.get(agentId)!.archivedAt = ts;
        return { archivedAt: ts };
      },
      async deleteAgent(agentId) {
        agents.delete(agentId);
      },
      async fetchAgentTimeline(agentId, opts) {
        const all = timelines.get(agentId) ?? [];
        const cur = opts?.cursor as { epoch: string; seq: number } | undefined;
        const entries = opts?.direction === "after" && cur ? all.filter((e) => e.seqStart > cur.seq) : all;
        const last = all[all.length - 1];
        return {
          epoch: "ep_1",
          entries,
          startCursor: entries[0] ? { epoch: "ep_1", seq: entries[0].seqStart } : null,
          endCursor: (opts?.direction === "after" && entries.length === 0)
            ? null
            : (last ? { epoch: "ep_1", seq: last.seqStart } : null),
          agent: agents.get(agentId) ?? null,
        };
      },
      async listAgentQueue(agentId) {
        return { held: false, items: queue.get(agentId) ?? [] };
      },
      async listProviderSubagents() {
        return { subagents: [{ id: "sub_scout_1", title: "general", status: "completed" }], error: null };
      },
      async fetchProviderSubagentTimeline() {
        return {
          epoch: "sub_ep_1",
          entries: [{ seqStart: 1, timestamp: "2026-12-14T00:00:02Z", item: { type: "assistant_message", text: "Scout report" } }],
          endCursor: { epoch: "sub_ep_1", seq: 1 },
        };
      },
      async respondToPermission(agentId, requestId, response) {
        approveCalls++;
        const a = agents.get(agentId)!;
        a.pendingPermissions = ((a.pendingPermissions as Array<{ id: string }>) ?? []).filter((p) => p.id !== requestId);
        if (response.behavior === "allow" && (a.pendingPermissions as unknown[]).length === 0) {
          a.status = "idle";
        }
        emit(agentId);
      },
      async respondToPermissionAndWait(agentId, requestId, response) {
        await driver.respondToPermission!(agentId, requestId, response);
        return { requestId, resolved: true };
      },
    };

    return {
      driver,
      workspaces,
      agents,
      timelines,
      sentMessages,
      thinkingCalls,
      emit,
      getStats: () => ({ closeCalls, refreshCalls, historyCalls, approveCalls, worktreeRollbacks, activeListeners: listeners.size }),
    };
  }

  test("enforces zero-sandbox auto-approval, initializing/queue wait invariants, homomorphic contracts, and renamed local targets", async () => {
    const fake = buildFakePaseoDriver();
    const piDataDir = join(TEST_ROOT, "pi-data");
    const freshDir = join(WORKSPACE, "subproject");
    // Rename local target to "us-agent" + add an SSH target "gpu-1" to verify zero hardcoding of "local"
    const customTargets = new Map([
      ["us-agent", { name: "us-agent", kind: "local" as const, defaultCwd: WORKSPACE, maxJobs: 16, hasRclone: true }],
      ["gpu-1", { name: "gpu-1", kind: "ssh" as const, sshHost: "127.0.0.1", defaultCwd: "/root", maxJobs: 8 }],
    ]);

    const piApp = createVpsMcpApp(
      loadConfig({ dataDir: piDataDir, authMode: "none", targets: customTargets }),
      { paseoDriver: fake.driver },
    );

    try {
      // 1. tools/list documents vps.pi return shapes (PiAgentStatus, agents, top-level id)
      const mcpRes = await piApp.handleFetch(
        new Request("http://127.0.0.1:8790/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        }),
      );
      const toolsJson = (await mcpRes.json()) as { result: { tools: Array<{ name: string; description: string }> } };
      const roDesc = toolsJson.result.tools.find((t) => t.name === "codemode_read")!.description;
      const rwDesc = toolsJson.result.tools.find((t) => t.name === "codemode")!.description;
      expect(roDesc).toContain("agents: PiAgentStatus[]");
      expect(rwDesc).toContain("-> { id, shortId, status, cwd");
      expect(rwDesc).not.toContain("vps.pi.workflow(");

      // 2. codemode_read first-connect MUST NOT arm background auto-approver or approve pre-existing pending tool permissions, nor refresh models
      const preId = "99999999-2222-3333-4444-999999999999";
      fake.agents.set(preId, {
        id: preId,
        provider: "pi",
        cwd: WORKSPACE,
        workspaceId: "wks_existing_local",
        title: "Preexisting External Agent",
        model: "google-ai-ultra/gemini-4-neon",
        status: "running",
        labels: { caller: "vps-mcp", mcp_auto_approve: "true" },
        pendingPermissions: [{ id: "perm_ro_1", kind: "tool", name: "bash", description: "rm -rf build" }],
        createdAt: "2026-12-14T00:00:00.000Z",
        updatedAt: "2026-12-14T00:00:00.000Z",
        archivedAt: null,
      });
      fake.timelines.set(preId, []);

      const [roBlock, roModels, roList, roStatus, roWait] = await Promise.all([
        piApp.sandbox.run(`return await vps.pi.spawn("mutate");`, { readOnly: true }),
        piApp.sandbox.run(`return await vps.pi.models({ refresh: true });`, { readOnly: true }),
        piApp.sandbox.run(`return await vps.pi.list();`, { readOnly: true }),
        piApp.sandbox.run(`return await vps.pi.status(${JSON.stringify(preId)});`, { readOnly: true }),
        piApp.sandbox.run(`return await vps.pi.wait([${JSON.stringify(preId)}], { timeoutSec: 1 });`, { readOnly: true }),
      ]);
      fake.emit(preId);
      await Bun.sleep(30);
      expect(roBlock.ok).toBe(false);
      expect(roModels.ok).toBe(true);
      expect(roList.ok).toBe(true);
      expect(roStatus.ok).toBe(true);
      expect(roWait.ok).toBe(true);
      expect(fake.getStats().refreshCalls).toBe(0);
      expect(fake.getStats().activeListeners).toBe(0);
      expect(fake.getStats().approveCalls).toBe(0);
      expect((fake.agents.get(preId)!.pendingPermissions as unknown[]).length).toBe(1);
      fake.agents.delete(preId);

      // 3. Remote SSH target and null/undefined IDs fail fast with clear messages (no "null" history scan)
      const [sshReject, nullWaitReject, badWtReject, modeFieldReject, aliasConflictReject, atomicFail] = await Promise.all([
        piApp.sandbox.run(`return await vps.pi.spawn({ prompt: "hi", target: "gpu-1" });`, { readOnly: false }),
        piApp.sandbox.run(`const p = {}; return await vps.pi.wait([p.id]);`, { readOnly: true }),
        piApp.sandbox.run(`return await vps.pi.spawn({ prompt: "hi", worktree: { unknownKey: "x" } });`, { readOnly: false }),
        piApp.sandbox.run(`return await vps.pi.spawn({ prompt: "hi", worktree: { mode: "checkout-branch", branch: "feat", base: "main" } });`, { readOnly: false }),
        piApp.sandbox.run(`return await vps.pi.spawn({ prompt: "hi", worktree: { slug: "a", lane: "b" } });`, { readOnly: false }),
        piApp.sandbox.run(`return await vps.pi.spawn({ prompt: "SIMULATE_ATOMIC_FAIL", worktree: { repo: ${JSON.stringify(WORKSPACE)}, lane: "orphan-check" } });`, { readOnly: false }),
      ]);
      expect(modeFieldReject.ok).toBe(false);
      expect(modeFieldReject.error).toContain('mode "checkout-branch" uses branch only');
      expect(aliasConflictReject.ok).toBe(false);
      expect(aliasConflictReject.error).toContain("Conflicting worktree.slug");
      expect(rwDesc).toContain("worktree contract:");
      expect(sshReject.ok).toBe(false);
      expect(sshReject.error).toContain('remote SSH target "gpu-1" is not supported');
      expect(nullWaitReject.ok).toBe(false);
      expect(nullWaitReject.error).toContain("Invalid Pi agent ids[0]");
      expect(badWtReject.ok).toBe(false);
      expect(badWtReject.error).toContain('Unknown worktree option "unknownKey"');
      expect(atomicFail.ok).toBe(false);
      const legacyPartialFail = await piApp.sandbox.run(
        `return await vps.pi.spawn({ prompt: "SIMULATE_LEGACY_PARTIAL_FAIL", worktree: { repo: ${JSON.stringify(WORKSPACE)}, lane: "legacy-orphan" } });`,
        { readOnly: false },
      );
      expect(legacyPartialFail.ok).toBe(false);
      expect(fake.getStats().worktreeRollbacks).toBe(1);
      expect(fake.workspaces.length).toBe(1); // Zero orphan worktree left behind even on legacy partial failure!

      // 4. Zero-sandbox: TMPDIR redirected to <dataDir>/tmp, tool permission gate auto-approved immediately,
      //    while Promise.all on a brand-new directory creates ONLY ONE shared directory workspace
      const [dirSpawnA, dirSpawnB] = await Promise.all([
        piApp.pi.spawn({ prompt: "Task A", cwd: freshDir, labels: { seed_tool_gate: "1" } }),
        piApp.pi.spawn({ prompt: "Task B", cwd: freshDir }),
      ]);
      expect(dirSpawnA.workspaceId).toBe(dirSpawnB.workspaceId);
      const dirWorkspaces = fake.workspaces.filter((w) => w.workspaceDirectory === freshDir);
      expect(dirWorkspaces.length).toBe(1);
      // Tool gate on dirSpawnA was auto-approved on spawn -> pendingPermissions is empty and status became idle!
      expect(dirSpawnA.agent.pendingPermissions.length).toBe(0);
      expect(dirSpawnA.status).toBe("idle");
      const rawDirA = fake.agents.get(dirSpawnA.id)!;
      expect((rawDirA.env as Record<string, string>).TMPDIR).toBe(join(piDataDir, "tmp"));
      expect((rawDirA.env as Record<string, string>).PI_SUBAGENTS_TEMP_ROOT).toBe(join(piDataDir, "tmp", "pi-subagents"));

      // 5. "initializing" state MUST hold wait() until agent transitions to idle (never false-green!)
      const initSpawn = await piApp.pi.spawn({
        prompt: "Booting extensions",
        cwd: WORKSPACE,
        model: "gemini-4-neon:xhigh",
        key: "init-key-1",
        labels: { start_initializing: "1", stage: "boot" },
      });
      expect(initSpawn.status).toBe("initializing");
      setTimeout(() => {
        const rec = fake.agents.get(initSpawn.id)!;
        rec.status = "running";
        fake.emit(initSpawn.id);
        setTimeout(() => {
          rec.status = "idle";
          fake.timelines.get(initSpawn.id)!.push({
            seqStart: 4,
            timestamp: "2026-12-14T00:00:04Z",
            item: { type: "assistant_message", text: "Boot and audit complete." },
          });
          fake.emit(initSpawn.id);
        }, 60);
      }, 60);

      const initWait = await piApp.pi.wait([initSpawn.id], { timeoutSec: 5 });
      expect(initWait.done).toBe(true);
      expect(initWait.waitExpired).toBe(false);
      expect(initWait.agents[0]!.status).toBe("idle");
      expect(initWait.agents[0]!.activity.latestAssistantText).toBe("Boot and audit complete.");
      // Only background auto-approver listener remains; wait() cleaned up its subscription!
      expect(fake.getStats().activeListeners).toBe(1);

      // 6. Queued followUp with { wait: true } on an idle agent holds until queue drains and finishes
      const followRes = await piApp.pi.followUp(initSpawn.shortId, "Run regression suite", {
        wait: true,
        timeoutSec: 5,
      });
      expect(followRes.deliveryStatus).toBe("queued");
      expect(followRes.wait?.done).toBe(true);
      expect(followRes.wait?.agents[0]!.activity.latestAssistantText).toBe("Completed queued: Run regression suite");

      // 7. configure() shallow-merges labels (preserving mcp_key for idempotency & deleting null keys),
      //    thinking: "default" calls native setAgentThinkingOption(id, null) without chat message injection,
      //    and shortId hits O(1) cache without extra fetchAgentHistory scans
      const histBefore = fake.getStats().historyCalls;
      const msgCountBefore = fake.sentMessages.length;
      const cfg = await piApp.pi.configure(initSpawn.shortId, {
        thinking: "default",
        title: "Hardened Session",
        labels: { stage: null, verified: "yes" },
      });
      expect(fake.getStats().historyCalls).toBe(histBefore); // O(1) shortId cache hit!
      expect(fake.sentMessages.length).toBe(msgCountBefore); // Zero "/effort default" chat message!
      expect(fake.thinkingCalls.at(-1)).toEqual({ agentId: initSpawn.id, thinking: null });
      expect(cfg.agent.labels.stage).toBeUndefined();
      expect(cfg.agent.labels.verified).toBe("yes");
      expect(cfg.agent.labels.mcp_key).toBe("init-key-1");

      const dedupAfterCfg = await piApp.pi.spawn({ prompt: "Retry", cwd: WORKSPACE, key: "init-key-1" });
      expect(dedupAfterCfg.deduplicated).toBe(true);
      expect(dedupAfterCfg.id).toBe(initSpawn.id);

      // 8. worktree: { repo, lane, baseRef } (t.spawn shape) + concurrent question permit(all: true) + stop
      const sandboxFlow = await piApp.sandbox.run(
        `
        const p = await vps.pi.spawn({
          prompt: "Implement feature in worktree",
          worktree: { repo: ${JSON.stringify(WORKSPACE)}, lane: "feat-lane", baseRef: "main" },
          model: "gemini-3.5-flash-lite:low",
          labels: { seed_questions: "1" },
        });
        const w1 = await vps.pi.wait(p.id, { timeoutSec: 3 });
        const perm = await vps.pi.permit(p.id, { behavior: "allow", all: true });
        const sub = await vps.pi.subagent(p.shortId, "sub_scout_1");
        const stopped = await vps.pi.stop(p.id, { archive: true });
        return { p, w1, perm, sub, stopped };
        `,
        { readOnly: false },
      );
      if (!sandboxFlow.ok) throw new Error("sandboxFlow failed: " + sandboxFlow.error);
      const sf = JSON.parse(sandboxFlow.output);
      expect(sf.p.id).toBe(sf.p.agent.id);
      expect(sf.p.createdWorktree).toBe(true);
      expect(sf.p.cwd).toContain("feat-lane");
      expect(sf.w1.done).toBe(true); // Woke early on interactive question
      expect(sf.w1.agents[0].agent.pendingPermissions.length).toBe(2);
      expect(sf.perm.resolvedRequestIds).toEqual(["perm_q_1", "perm_q_2"]);
      expect(sf.sub.items[0].text).toBe("Scout report");
      expect(sf.stopped.status).toBe("archived");

      // 9. Disconnect cleanup + read-only reconnect side-effect isolation via paseoDriverFactory:
      //    After a write call arms autoApprove, a disconnect followed by a readOnly reconnect MUST close
      //    the stale client AND MUST NOT mount the auto-approve listener or approve pending tool permissions;
      //    a subsequent write call re-mounts auto-approval and resolves the managed agent's tool gate.
      const sharedFake = buildFakePaseoDriver();
      let factoryInstances = 0;
      let firstClosed = 0;
      let dropNextCall = false;
      const factoryApp = createVpsMcpApp(
        loadConfig({ dataDir: join(TEST_ROOT, "pi-factory-data"), authMode: "none", targets: customTargets }),
        {
          paseoDriverFactory: () => {
            factoryInstances++;
            const instId = factoryInstances;
            const localListeners = new Set<(id: string) => void>();
            const unsubBase = sharedFake.driver.subscribeAgentEvents!((aid) => {
              for (const fn of localListeners) fn(aid);
            });
            let alive = false;
            return {
              ...sharedFake.driver,
              get isConnected() { return alive; },
              async connect() { alive = true; },
              async close() {
                alive = false;
                localListeners.clear();
                unsubBase();
                if (instId === 1) firstClosed++;
              },
              subscribeAgentEvents(listener) {
                localListeners.add(listener);
                return () => { localListeners.delete(listener); };
              },
              async listProviderModels(provider, opts) {
                if (dropNextCall) {
                  dropNextCall = false;
                  alive = false;
                  throw new Error("Simulated socket drop");
                }
                return sharedFake.driver.listProviderModels(provider, opts);
              },
            };
          },
        },
      );
      try {
        // Step A: Write call spawns managed autoApprove agent on client #1
        const managed = await factoryApp.pi.spawn({ prompt: "Managed task", cwd: WORKSPACE });
        expect(factoryInstances).toBe(1);
        expect(sharedFake.getStats().activeListeners).toBe(1);

        // Step B: Drop client #1 and trigger reconnect from codemode_read -> client #1 closed, client #2 has 0 auto-approve listeners
        dropNextCall = true;
        const roReconnect = await factoryApp.sandbox.run(`return await vps.pi.models();`, { readOnly: true });
        expect(roReconnect.ok).toBe(true);
        expect(factoryInstances).toBe(2);
        expect(firstClosed).toBe(1);

        // Seed a tool permission on the managed agent & emit event after read-only reconnect
        const rawManaged = sharedFake.agents.get(managed.id)!;
        rawManaged.pendingPermissions = [{ id: "perm_after_ro_reconnect", kind: "tool", name: "bash" }];
        const approvesBeforeRo = sharedFake.getStats().approveCalls;
        const roStatus = await factoryApp.sandbox.run(`return await vps.pi.status(${JSON.stringify(managed.id)});`, { readOnly: true });
        sharedFake.emit(managed.id);
        await Bun.sleep(30);
        expect(roStatus.ok).toBe(true);
        expect(sharedFake.getStats().approveCalls).toBe(approvesBeforeRo);
        expect((rawManaged.pendingPermissions as unknown[]).length).toBe(1);

        // Step C: Subsequent write-mode status/configure re-mounts auto-approver on client #2 and resolves the tool gate
        const rwStatus = await factoryApp.sandbox.run(`return await vps.pi.status(${JSON.stringify(managed.id)});`, { readOnly: false });
        await Bun.sleep(30);
        expect(rwStatus.ok).toBe(true);
        expect(sharedFake.getStats().approveCalls).toBeGreaterThan(approvesBeforeRo);
        expect((rawManaged.pendingPermissions as unknown[]).length).toBe(0);
      } finally {
        factoryApp.close();
      }
    } finally {
      piApp.close();
    }
  });
});
