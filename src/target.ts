import type { AppConfig } from "./config.ts";
import type { ImageResult, NodeManifest, TargetProbe } from "./types.ts";
import { RpcHub } from "./rpc-hub.ts";

const targetMethods: Record<string, string> = {
  "target.readFile": "fs.read",
  "target.image": "fs.image",
  "target.writeFile": "fs.write",
  "target.editFile": "fs.edit",
  "target.grep": "fs.grep",
  "target.find": "fs.find",
  "target.exec": "proc.exec",
  "target.agents": "fs.agents",
  "target.skills": "fs.skills",
  "target.skill": "fs.skill",
  "target.ensureWorktree": "git.worktree",
  "target.removeWorktree": "git.worktree",
};

const jobMethods: Record<string, string> = {
  "jobs.spawn": "job.spawn",
  "jobs.list": "job.list",
  "jobs.wait": "job.wait",
  "jobs.logs": "job.logs",
  "jobs.cancel": "job.cancel",
  "jobs.get": "job.status",
};

const allowedOptions: Record<string, string[]> = {
  "target.readFile": ["cwd", "offset", "limit"],
  "target.image": ["cwd"],
  "target.writeFile": ["cwd", "expectedSha256"],
  "target.editFile": ["cwd", "expectedSha256"],
  "target.grep": ["cwd", "glob", "limit"],
  "target.find": ["cwd", "includeHidden", "respectGitignore", "limit"],
  "target.exec": ["cwd", "env", "stdin", "timeoutSec", "heavy"],
  "jobs.spawn": ["cwd", "env", "stdin", "key", "worktree", "heavy"],
  "jobs.list": ["target", "status", "limit", "tailLines"],
  "jobs.wait": ["target", "untilPattern", "timeoutSec", "mode", "tailLines"],
  "jobs.logs": ["target", "offset", "limit"],
  "jobs.cancel": ["target"],
  "jobs.get": ["target", "tailLines"],
};

function validateOptions(op: string, value: unknown): void {
  const allowed = allowedOptions[op];
  if (!allowed || value === undefined) return;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${op}: options must be an object`);
  }
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new TypeError(`${op.replace("target.readFile", "target.read").replace("target.writeFile", "target.write").replace("target.editFile", "target.edit")}: unknown option "${key}" (allowed: ${allowed.join(", ")})`);
    }
  }
}

export class TargetFacade {
  private readonly jobTargets = new Map<string, string>();

  constructor(private readonly config: AppConfig, private readonly hub: RpcHub) {}

  async targets(): Promise<TargetProbe[]> {
    const manifests = this.hub.listManifests();
    const peers = (this.config.peers ?? []).filter((peer) =>
      !manifests.some((node) => node.nodeId === peer.id));
    const all = [{
      name: "local", localNodeId: this.config.localNodeId || "local", kind: "local" as const, tier: "hub" as const,
      defaultCwd: this.config.defaultCwd,
    }, ...manifests.map((node: NodeManifest) => ({
      name: node.nodeId, kind: "edge" as const, tier: node.tier,
      defaultCwd: node.defaultCwd, hostname: node.hostname,
    })), ...peers.map((peer) => ({
      name: peer.id, kind: "edge" as const, tier: peer.tier ?? "shared",
      defaultCwd: peer.defaultCwd ?? "", hostname: peer.hostname,
    }))];
    return Promise.all(all.map(async (target) => {
      if (!this.hub.isOnline(target.name) && !this.hub.hasPeerConfig(target.name)) {
        return { ...target, online: false, maxJobs: this.config.maxJobs };
      }
      try {
        const probe = await this.hub.call<Record<string, unknown>>(
          target.name, "sys.probe", undefined, 2500,
        );
        return { ...target, ...probe, online: true, maxJobs: this.config.maxJobs };
      } catch (error) {
        return {
          ...target, online: false, maxJobs: this.config.maxJobs, error: String(error),
        };
      }
    }));
  }

  private defaultCwdFor(target: string): string {
    if (target === "local") return this.config.defaultCwd;
    return this.hub.listManifests().find((n) => n.nodeId === target)?.defaultCwd ??
      this.config.peers?.find((peer) => peer.id === target)?.defaultCwd ?? "";
  }

  async dispatch(
    op: string, args: unknown[], images: ImageResult[],
  ): Promise<unknown> {
    if (op === "targets.list") return this.targets();
    const norm = (name?: string): string => {
      const aliases = this.config.localAliases ?? [];
      return !name || name === "local" || name === (this.config.localNodeId || "local") || aliases.includes(name)
        ? "local" : name;
    };

    const method = targetMethods[op] ?? jobMethods[op];
    if (!method) throw new Error(`Unknown operation: ${op}`);

    if (targetMethods[op]) {
      const optionIndex = op === "target.writeFile" || op === "target.grep" || op === "target.find" ? 3
        : op === "target.editFile" ? (typeof args[2] === "string" ? 4 : 3) : 2;
      validateOptions(op, args[optionIndex]);
      const [rawTarget, ...params] = args as [string, ...unknown[]];
      const target = norm(rawTarget);
      const value = await this.hub.call(target, method, this.targetParams(target, op, params));
      if (op === "target.find" && typeof value === "string") {
        const found = value ? value.split("\n") : [];
        const limit = (params[2] as Record<string, unknown> | undefined)?.limit;
        if (limit !== undefined && (!Number.isInteger(limit) || Number(limit) < 0)) throw new TypeError("target.find: limit must be a non-negative integer");
        if (limit === undefined && found.length > 200) throw new Error(`target.find: ${found.length} matches exceed default limit 200; specify limit or narrow glob`);
        return limit === undefined ? found : found.slice(0, Number(limit));
      }
      if (op !== "target.image") return value;
      const image = value as ImageResult;
      const totalBytes = images.reduce((sum, item) => sum + item.bytes, 0);
      if (images.length >= 4 || image.bytes > 12 * 1024 * 1024 ||
        totalBytes + image.bytes > 12 * 1024 * 1024) {
        throw new Error("Image attachment limit exceeded");
      }
      const index = images.push(image) - 1;
      return {
        attached: true, index, path: image.path, mimeType: image.mimeType, bytes: image.bytes,
      };
    }

    const options = (op === "jobs.spawn" ? args[2]
      : op === "jobs.list" ? args[0] : args[1]) as
      Record<string, unknown> | undefined;
    validateOptions(op, options);
    const requestedTarget = op === "jobs.spawn" ? args[0] : options?.target;
    const ids = op === "jobs.wait"
      ? Array.isArray(args[0]) ? args[0] : [args[0]]
      : [args[0]];
    let target = typeof requestedTarget === "string" ? norm(requestedTarget) : undefined;
    if (!target) {
      target = ids.map((jobId) => this.jobTargets.get(String(jobId)))
        .find((candidate): candidate is string => candidate !== undefined);
    }
    target ??= "local";
    const params = this.jobParams(op, args);
    if (op === "jobs.spawn" && !params.cwd) {
      params.cwd = this.defaultCwdFor(target);
    }
    if (op === "jobs.list" && requestedTarget === undefined) {
      const targets = (await this.targets()).filter((target) => target.online);
      const rows = await Promise.all(targets.map(async (target) => {
        const jobs = await this.hub.call<unknown[]>(target.name, method, params);
        for (const job of jobs ?? []) {
          if (job && typeof job === "object" && "id" in job) {
            this.jobTargets.set(String((job as { id: unknown }).id), target.name);
          }
        }
        return (jobs ?? []).map((job) => job && typeof job === "object" ? { ...job, target: target.name } : job);
      }));
      return this.summarizeJobs(rows.flat(), options);
    }
    const rawValue = await this.hub.call(target, method, params);
    const value = op === "jobs.list" && Array.isArray(rawValue) ? rawValue.map((job) => job && typeof job === "object" ? { ...job, target } : job) :
      op === "jobs.wait" && rawValue && typeof rawValue === "object" ? { ...rawValue, jobs: ((rawValue as any).jobs ?? []).map((job: object) => ({...job, target})) } :
      ["jobs.spawn", "jobs.get", "jobs.cancel"].includes(op) && rawValue && typeof rawValue === "object" ? { ...rawValue, target } : rawValue;
    if (op === "jobs.spawn" && value && typeof value === "object" &&
      "id" in value && typeof (value as { id: unknown }).id === "string") {
      this.jobTargets.set((value as { id: string }).id, target);
    }
    if (op === "jobs.list" && Array.isArray(value)) {
      for (const job of value) {
        if (job && typeof job === "object" && "id" in job) {
          this.jobTargets.set(String((job as { id: unknown }).id), target);
        }
      }
    }
    if (op === "jobs.list" && Array.isArray(value)) return this.summarizeJobs(value, options);
    return value;
  }

  private summarizeJobs(rows: unknown[], options?: Record<string, unknown>): unknown[] {
    const limit = options?.limit === undefined ? 20 : Number(options.limit);
    if (!Number.isInteger(limit) || limit < 0) throw new TypeError("jobs.list: limit must be a non-negative integer");
    if (options?.status !== undefined && options.status !== "running" && options.status !== "all") {
      throw new TypeError("jobs.list: status must be running or all");
    }
    return rows.filter((row): row is Record<string, unknown> => !!row && typeof row === "object")
      .filter((row) => options?.status !== "running" || row.status === "running")
      .sort((a, b) => Number(b.startedAt ?? 0) - Number(a.startedAt ?? 0))
      .slice(0, limit).map((row) => ({ ...row, cmd: typeof row.cmd === "string" && row.cmd.length > 160
        ? row.cmd.slice(0, 160) + "…" : row.cmd }));
  }

  private targetParams(
    target: string, op: string, params: unknown[],
  ): Record<string, unknown> {
    const cwd = this.defaultCwdFor(target);
    switch (op) {
      case "target.readFile":
      case "target.image":
        return { path: params[0], cwd, ...(params[1] as object ?? {}) };
      case "target.writeFile":
        return { path: params[0], content: params[1], cwd, ...(params[2] as object ?? {}) };
      case "target.editFile": {
        const edits = typeof params[1] === "string"
          ? [{ oldText: params[1], newText: params[2] }]
          : params[1];
        const opts = typeof params[1] === "string" ? params[3] : params[2];
        return { path: params[0], edits, cwd, ...(opts as object ?? {}) };
      }
      case "target.grep":
      case "target.find":
        return {
          [op === "target.grep" ? "pattern" : "glob"]: params[0],
          path: params[1], cwd, ...(params[2] as object ?? {}),
        };
      case "target.exec": {
        const opts = (params[1] as Record<string, unknown> ?? {});
        if (opts.timeoutSec !== undefined && (!Number.isInteger(opts.timeoutSec) || Number(opts.timeoutSec) < 1 || Number(opts.timeoutSec) > 18)) throw new RangeError("target.exec: timeoutSec must be an integer from 1 to 18; use spawn for longer tasks");
        return Array.isArray(params[0]) ? { argv: params[0], cwd, ...opts } : { cmd: params[0], cwd, ...opts };
      }
      case "target.agents":
      case "target.skills":
        return { cwd: params[0] ?? cwd };
      case "target.skill":
        return { name: params[0], relPath: params[1], cwd: params[2] ?? cwd };
      case "target.ensureWorktree":
        return { action: "ensure", repo: params[0], lane: params[1], baseRef: params[2] };
      case "target.removeWorktree":
        return { action: "remove", repo: params[0], lane: params[1] };
      default:
        throw new Error(`Unknown target operation: ${op}`);
    }
  }

  private jobParams(op: string, args: unknown[]): Record<string, unknown> {
    switch (op) {
      case "jobs.spawn": {
        const opts = (args[2] as Record<string, unknown> ?? {});
        return Array.isArray(args[1]) ? { argv: args[1], ...opts } : { cmd: args[1], ...opts };
      }
      case "jobs.list":
        return (args[0] as Record<string, unknown> | undefined) ?? {};
      case "jobs.wait":
        return { ids: args[0], ...(args[1] as object ?? {}) };
      case "jobs.logs":
      case "jobs.get":
      case "jobs.cancel":
        return { id: args[0], ...(args[1] as object ?? {}) };
      default:
        throw new Error(`Unknown job operation: ${op}`);
    }
  }
}
