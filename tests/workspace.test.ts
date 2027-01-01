import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmod, link, mkdir, mkdtemp, open, realpath, rm, stat, symlink, unlink, writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { serveUnixSocket } from "../src/agent.ts";
import { gitWorktree } from "../src/agent-fs.ts";
import { loadConfig } from "../src/config.ts";
import { RpcHub } from "../src/rpc-hub.ts";
import { prepareWorkspace } from "../src/workspace-hub.ts";
import { handleWorkspace as rpc, type Packet } from "../src/workspace.ts";

let dir: string, repo: string, dest: string;
function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Tests",
    "-c", "user.email=test@example.com", ...args], { cwd, encoding: "utf8" }).trim();
}
beforeEach(async () => {
  const tmp = join(homedir(), "code/.tmp");
  await mkdir(tmp, { recursive: true });
  dir = await realpath(await mkdtemp(join(tmp, "ws-")));
  repo = join(dir, "source");
  dest = join(dir, "dest");
  git(dir, "init", "-q", repo);
  await writeFile(join(repo, "file"), "original");
  await writeFile(join(repo, "remove"), "delete this");
  await writeFile(join(repo, ".gitignore"), "ignored\n");
  git(repo, "add", ".");
  const tree = git(repo, "write-tree");
  git(repo, "update-ref", "HEAD", git(repo, "commit-tree", tree, "-m", "base"));
  git(dir, "clone", "-q", repo, dest);
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

test("one bounded dirty snapshot over Unix RPC; isolated copies and partial failure", async () => {
  const localSocket = join(dir, "sock");
  const server = await serveUnixSocket(localSocket);
  const hub = new RpcHub({
    ...loadConfig({ VPS_MCP_AUTH_MODE: "none", VPS_MCP_DATA_DIR: dir }),
    localAgentSocket: localSocket, peers: [{ id: "other", localSocket }],
  }, 0);
  try {
    const base = git(repo, "rev-parse", "HEAD");
    git(dest, "update-ref", "HEAD", git(dest, "commit-tree", git(dest, "write-tree"),
      "-p", base, "-m", "newer"));
    await writeFile(join(dest, "file"), "target dirty");
    await writeFile(join(repo, "file"), "staged");
    git(repo, "add", "file");
    const dirty = "工作\n" + randomBytes(82 * 1024).toString("hex");
    await writeFile(join(repo, "file"), dirty);
    await chmod(join(repo, "file"), 0o755);
    await unlink(join(repo, "remove"));
    await writeFile(join(repo, "new file"), "new");
    await writeFile(join(repo, "private"), "not included");
    const targets = ["local", "other", "offline"];
    const result = await prepareWorkspace(hub, { repo, source: "local", targets,
      destRepo: dest, include: ["new file"] });
    expect(result.base).toBe(base);
    expect(result.items[2].error).toContain("offline");
    expect(result.items[0].cwd).not.toBe(result.items[1].cwd);
    expect(git(repo, "show", ":file")).toBe("staged");
    expect(await Bun.file(join(dest, "file")).text()).toBe("target dirty");
    for (const item of result.items.slice(0, 2)) {
      expect(item.error).toBeUndefined();
      const cwd = item.cwd!;
      expect(git(cwd, "rev-parse", "HEAD")).toBe(base);
      expect(git(cwd, "branch", "--show-current")).toBe("");
      expect(await Bun.file(join(cwd, "file")).text()).toBe(dirty);
      expect((await stat(join(cwd, "file"))).mode & 0o100).toBeTruthy();
      expect(await Bun.file(join(cwd, "new file")).text()).toBe("new");
      expect(await Bun.file(join(cwd, "remove")).exists()).toBeFalse();
      expect(await Bun.file(join(cwd, "private")).exists()).toBeFalse();
      expect(git(cwd, "status", "--porcelain")).toContain("file");
      const params = { repo: dest, cwd, snapshot: result.snapshot };
      expect(await hub.call(item.target, "workspace.cleanup", params)).toEqual({ removed: true });
    }
  } finally {
    hub.close();
    server.stop(true);
  }
});

test("a linked developer worktree is a source, never a destination or cleanup root", async () => {
  const lane = join(dir, "feature");
  git(repo, "worktree", "add", "--detach", "-q", lane);
  await writeFile(join(lane, "file"), "working copy");
  const packet = await rpc("workspace.capture", { repo: lane }) as Packet;
  await expect(rpc("workspace.apply", { repo: lane, ...packet })).rejects.toThrow("ordinary");
  const copy = await rpc("workspace.apply", { repo: dest, ...packet }) as { cwd: string };
  expect(await Bun.file(join(copy.cwd, "file")).text()).toBe("working copy");
  expect(await Bun.file(join(repo, "file")).text()).toBe("original");
  expect(git(lane, "status", "--porcelain")).toBe("M file");
  const fake = join(dir, "fake");
  await mkdir(fake);
  await writeFile(join(fake, ".git"), await Bun.file(join(lane, ".git")).text());
  await expect(rpc("workspace.capture", { repo: fake })).rejects.toThrow();
});

test("rejects links, traversal, ignored files, credentials and oversize deltas", async () => {
  const capture = (...include: string[]) => rpc("workspace.capture", { repo, include });
  await writeFile(join(repo, "ignored"), "no");
  await writeFile(join(repo, ".env.local"), "no");
  await symlink(dest, join(repo, "link"));
  await link(join(dest, "file"), join(repo, "hard"));
  for (const path of ["ignored", ".env.local", "../dest/file", "link/file", "hard", ".git/HEAD"]) {
    await expect(capture(path)).rejects.toThrow();
  }
  await writeFile(join(repo, "file"), "token=supersecret");
  await expect(capture()).rejects.toThrow("secret refused");
  await writeFile(join(repo, "file"), "a".repeat(1 + 1024 * 1024));
  await expect(capture()).rejects.toThrow("too large");
  await writeFile(join(repo, "file"), randomBytes(120 * 1024).toString("hex"));
  await expect(capture()).rejects.toThrow("too large");
  await unlink(join(repo, "file"));
  await symlink(join(dest, "file"), join(repo, "file"));
  await expect(capture()).rejects.toThrow();
});

test("bad digest, missing base, wrong owner, activity and edits fail closed", async () => {
  const packet = await rpc("workspace.capture", { repo }) as Packet;
  await expect(rpc("workspace.apply", { repo, ...packet, delta: "" })).rejects.toThrow();
  git(dir, "init", "-q", join(dir, "empty"));
  await expect(rpc("workspace.apply", { repo: join(dir, "empty"), ...packet })).rejects.toThrow();
  const { cwd } = await rpc("workspace.apply", { repo, ...packet }) as { cwd: string };
  const clean = (snapshot = packet.snapshot) => rpc("workspace.cleanup", { repo, snapshot, cwd });
  await expect(clean("0".repeat(64))).rejects.toThrow();
  const proc = Bun.spawn(["sleep", "30"], { cwd });
  try { await expect(clean()).rejects.toThrow("active"); }
  finally {
    proc.kill();
    await proc.exited;
  }
  const file = await open(join(cwd, "file"), "r");
  try { await expect(clean()).rejects.toThrow("active"); }
  finally { await file.close(); }
  await writeFile(join(cwd, "ignored"), "keep");
  await expect(clean()).rejects.toThrow();
  expect(await Bun.file(join(cwd, "ignored")).text()).toBe("keep");
  await unlink(join(cwd, "ignored"));
  await writeFile(join(cwd, "file"), "edits");
  await expect(clean()).rejects.toThrow();
  expect(await Bun.file(join(cwd, "file")).text()).toBe("edits");
});

test("a digest is not authority to traverse, replace directories or inflate without limit",
  async () => {
    const base = git(repo, "rev-parse", "HEAD");
    async function apply(path: string, data = "new") {
      const json = JSON.stringify([[path, 0o644, data]]);
      const delta = deflateRawSync(json).toString("base64");
      const snapshot = createHash("sha256").update(`${base}:${delta}`).digest("hex");
      return rpc("workspace.apply", { repo, base, delta, snapshot });
    }
    for (const path of ["../dest/file", ".git/config", "/outside", "file/other", ".env"]) {
      await expect(apply(path)).rejects.toThrow();
    }
    await expect(apply("file", "x".repeat(1024 * 1024))).rejects.toThrow("oversized");
    await symlink(dest, `${repo}-wt`);
    await expect(apply("file")).rejects.toThrow("unsafe worktree parent");
    await expect(gitWorktree(repo, "lane", "", "ensure")).rejects.toThrow();
    expect(await Bun.file(join(dest, "file")).text()).toBe("original");
  });

test("staged additions need explicit inclusion; detached commits prevent cleanup", async () => {
  await writeFile(join(repo, "added"), "new");
  git(repo, "add", "added");
  await expect(rpc("workspace.capture", { repo })).rejects.toThrow("include");
  const packet = await rpc("workspace.capture", { repo, include: ["added"] }) as Packet;
  const { cwd } = await rpc("workspace.apply", { repo, ...packet }) as { cwd: string };
  expect(await Bun.file(join(cwd, "added")).text()).toBe("new");
  const next = git(cwd, "commit-tree", git(cwd, "write-tree"), "-p", packet.base, "-m", "new");
  git(cwd, "update-ref", "HEAD", next);
  await expect(rpc("workspace.cleanup", { repo, cwd, snapshot: packet.snapshot }))
    .rejects.toThrow("changed");
  expect(git(cwd, "rev-parse", "HEAD")).toBe(next);
  expect(git(repo, "rev-parse", "HEAD")).toBe(packet.base);
});

test("legacy worktrees reject unmanaged directories and preserve edits", async () => {
  const ensure = (name: string) => gitWorktree(repo, name, "HEAD", "ensure");
  const remove = (name: string) => gitWorktree(repo, name, "", "remove");
  await expect(ensure("../escape")).rejects.toThrow();
  const first = await ensure("test-lane");
  expect(first.path).toBe(`${repo}-wt/test-lane`);
  expect((await ensure("test-lane")).created).toBeFalse();
  expect(await remove("test-lane")).toEqual({ removed: true });
  await mkdir(`${repo}-wt/manual`);
  await expect(ensure("manual")).rejects.toThrow();
  await expect(remove("manual")).rejects.toThrow();
  const edited = await ensure("dirty");
  await writeFile(join(edited.path!, "ignored"), "keep");
  await expect(remove("dirty")).rejects.toThrow();
  expect(await Bun.file(join(edited.path!, "ignored")).text()).toBe("keep");
});
