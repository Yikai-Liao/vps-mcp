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
};

export class TargetFacade {
  private readonly jobTargets = new Map<string, string>();

  constructor(private readonly config: AppConfig, private readonly hub: RpcHub) {}

  async targets(): Promise<TargetProbe[]> {
    const manifests = this.hub.listManifests();
    const all = [{
      name: "local", kind: "local" as const, tier: "hub" as const,
      defaultCwd: this.config.defaultCwd,
    }, ...manifests.map((node: NodeManifest) => ({
      name: node.nodeId, kind: "edge" as const, tier: node.tier,
      defaultCwd: node.defaultCwd, hostname: node.hostname,
    }))];
    return Promise.all(all.map(async (target) => {
      if (!this.hub.isOnline(target.name)) {
        return { ...target, online: false, maxJobs: this.config.maxJobs };
      }
      try {
        const probe = await this.hub.call<Record<string, unknown>>(
          target.name, "sys.probe",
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
    return this.hub.listManifests().find((n) => n.nodeId === target)?.defaultCwd ?? "";
  }

  async dispatch(
    op: string, args: unknown[], images: ImageResult[],
  ): Promise<unknown> {
    if (op === "targets.list") return this.targets();
    const norm = (name?: string): string => !name || name === "us-agent" ? "local" : name;

    const method = targetMethods[op] ?? jobMethods[op];
    if (!method) throw new Error(`Unknown operation: ${op}`);

    if (targetMethods[op]) {
      const [rawTarget, ...params] = args as [string, ...unknown[]];
      const target = norm(rawTarget);
      const value = await this.hub.call(target, method, this.targetParams(target, op, params));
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
        return jobs ?? [];
      }));
      return rows.flat();
    }
    const value = await this.hub.call(target, method, params);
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
    return value;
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
      case "target.editFile":
        return { path: params[0], edits: params[1], cwd, ...(params[2] as object ?? {}) };
      case "target.grep":
      case "target.find":
        return {
          [op === "target.grep" ? "pattern" : "glob"]: params[0],
          path: params[1], cwd, ...(params[2] as object ?? {}),
        };
      case "target.exec":
        return { cmd: params[0], cwd, ...(params[1] as object ?? {}) };
      case "target.agents":
      case "target.skills":
        return { cwd: params[0] };
      case "target.skill":
        return { name: params[0], relPath: params[1], cwd: params[2] };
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
      case "jobs.spawn":
        return { cmd: args[1], ...(args[2] as object ?? {}) };
      case "jobs.list":
        return (args[0] as Record<string, unknown> | undefined) ?? {};
      case "jobs.wait":
        return { ids: args[0], ...(args[1] as object ?? {}) };
      case "jobs.logs":
      case "jobs.cancel":
        return { id: args[0], ...(args[1] as object ?? {}) };
      default:
        throw new Error(`Unknown job operation: ${op}`);
    }
  }
}
