import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AppConfig } from "./config.ts";
import { compileMihomoYaml, loadEgressPolicy, saveEgressPolicy } from "./net-policy.ts";
import { RpcHub } from "./rpc-hub.ts";
import type { EgressLane, EgressRule, ImageResult, NodeManifest, TargetProbe } from "./types.ts";
const jobMethods: Record<string, string> = {
  "jobs.spawn": "job.spawn", "jobs.list": "job.list", "jobs.wait": "job.wait",
  "jobs.logs": "job.logs", "jobs.cancel": "job.cancel", "jobs.get": "job.status",
};
const allowedOptions: Record<string, string[]> = {
  "jobs.spawn": ["cwd", "env", "stdin", "key", "worktree", "heavy"],
  "jobs.list": ["target", "status", "limit", "tailLines"],
  "jobs.wait": ["target", "untilPattern", "timeoutSec", "mode", "tailLines"],
  "jobs.logs": ["target", "offset", "limit"], "jobs.cancel": ["target"],
  "jobs.get": ["target", "tailLines"],
  "net.probe": ["target", "group", "url", "timeoutMs"],
  "net.mode": ["target", "mode", "tun"],
  "net.applyPolicy": ["target", "dryRun"],
  "net.audit": ["targets"],
};
function validateOptions(op: string, value: unknown): void {
  const allowed = allowedOptions[op];
  if (!allowed || value === undefined) return;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${op}: options must be an object`);
  }
  for (const key of Object.keys(value)) if (!allowed.includes(key)) {
    throw new TypeError(`${op}: unknown option "${key}" (allowed: ${allowed.join(", ")})`);
  }
}
export class TargetFacade {
  private readonly jobTargets = new Map<string, string>();
  constructor(private readonly config: AppConfig, private readonly hub: RpcHub) {}
  inventory() {
    const manifests = this.hub.listManifests();
    const peers = (this.config.peers ?? []).filter(
      (p) => !manifests.some((n) => n.nodeId === p.id),
    );
    const all = [
      { name: "local", localNodeId: this.config.localNodeId || "local", kind: "local" as const,
        tier: "hub" as const, defaultCwd: this.config.defaultCwd },
      ...manifests.map((n: NodeManifest) => ({
        name: n.nodeId, kind: "edge" as const, tier: n.tier,
        defaultCwd: n.defaultCwd, hostname: n.hostname,
      })),
      ...peers.map((p) => ({
        name: p.id, kind: "edge" as const, tier: p.tier ?? "shared",
        defaultCwd: p.defaultCwd ?? "", hostname: p.hostname,
      })),
    ];
    return all;
  }
  async targets(): Promise<TargetProbe[]> {
    return Promise.all(this.inventory().map(async (target) => {
      if (!this.hub.isOnline(target.name) && !this.hub.hasPeerConfig(target.name)) {
        return { ...target, online: false, maxJobs: this.config.maxJobs };
      }
      try {
        const probe = await this.hub.call<Record<string, unknown>>(
          target.name, "sys.probe", undefined, 2500,
        );
        return { ...target, ...probe, online: true, maxJobs: this.config.maxJobs };
      } catch (error) {
        return { ...target, online: false, maxJobs: this.config.maxJobs, error: String(error) };
      }
    }));
  }
  defaultCwdFor(target: string): string {
    if (target === "local") return this.config.defaultCwd;
    return this.hub.listManifests().find((n) => n.nodeId === target)?.defaultCwd ??
      this.config.peers?.find((p) => p.id === target)?.defaultCwd ?? "";
  }
  normTarget(name?: string): string {
    const aliases = this.config.localAliases ?? [], localId = this.config.localNodeId || "local";
    return !name || name === "local" || name === localId || aliases.includes(name) ? "local" : name;
  }
  private async discoverJobTarget(ids: unknown[]): Promise<string> {
    const probeId = String(ids[0] ?? "");
    if (!probeId) return "local";
    const locate = async (name: string) => {
      const snap = await this.hub.call<object>(name, "job.status", { id: probeId }, 2500)
        .catch(() => null);
      return snap && !("error" in snap) ? name : null;
    };
    const local = this.hub.isOnline("local") && await locate("local");
    const checks = local ? [local] : await Promise.all((await this.targets())
      .filter(t => t.online && t.name !== "local").map(t => locate(t.name)));
    const hit = checks.find((name): name is string => name !== null);
    if (hit) { for (const id of ids) this.jobTargets.set(String(id), hit); return hit; }
    return "local";
  }
  private async dispatchNet(op: string, args: unknown[]): Promise<unknown> {
    const method = op.slice(4);
    if (method === "status") {
      return this.hub.call(this.normTarget(args[0] as string | undefined), "net.status");
    }
    if (method === "proxies") {
      const group = typeof args[0] === "string" ? args[0] : "";
      return this.hub.call(this.normTarget(args[1] as string | undefined), "net.proxies",
        group ? { group } : {});
    }
    if (method === "switch") {
      return this.hub.call(this.normTarget(args[2] as string | undefined), "net.switch",
        { group: args[0], name: args[1] });
    }
    if (method === "probe" || method === "mode") {
      validateOptions(op, args[0]);
      const opts = (args[0] as Record<string, unknown> | undefined) ?? {};
      const tgt = this.normTarget(opts.target as string | undefined);
      return this.hub.call(tgt, "net." + method, opts);
    }
    if (method === "policy") return loadEgressPolicy(this.config.dataDir);
    if (method === "setPolicy") return saveEgressPolicy(this.config.dataDir, args[0]);
    const normR = (t: string, m: string) => t === "DOMAIN" || t === "DOMAIN-SUFFIX"
      ? m.trim().replace(/\.$/, "").toLowerCase() : m.trim();
    if (method === "upsertLane") {
      const lane = args[0] as EgressLane, cur = loadEgressPolicy(this.config.dataDir);
      const up = String(lane?.id ?? "").trim().toUpperCase();
      const lanes = cur.lanes.some((l) => l.id.toUpperCase() === up)
        ? cur.lanes.map((l) => (l.id.toUpperCase() === up ? lane : l)) : [...cur.lanes, lane];
      return saveEgressPolicy(this.config.dataDir, { ...cur, lanes });
    }
    if (method === "removeLane") {
      const up = String(args[0] ?? "").trim().toUpperCase();
      const cur = loadEgressPolicy(this.config.dataDir);
      return saveEgressPolicy(this.config.dataDir,
        { ...cur, lanes: cur.lanes.filter((l) => l.id.toUpperCase() !== up) });
    }
    if (method === "upsertRule") {
      const rule = args[0] as EgressRule, cur = loadEgressPolicy(this.config.dataDir);
      const rm = normR(String(rule?.type ?? ""), String(rule?.match ?? ""));
      const idx = cur.rules.findIndex((r) =>
        r.type === rule?.type && normR(r.type, r.match) === rm);
      const rules = idx >= 0 ? cur.rules.map((r, i) => (i === idx ? rule : r))
        : [...cur.rules, rule];
      return saveEgressPolicy(this.config.dataDir, { ...cur, rules });
    }
    if (method === "removeRule") {
      const rawM = String(args[0] ?? ""), type = args[1] ? String(args[1]) : "";
      const cur = loadEgressPolicy(this.config.dataDir);
      return saveEgressPolicy(this.config.dataDir, { ...cur, rules: cur.rules.filter((r) =>
        !(normR(r.type, r.match) === normR(type || r.type, rawM) &&
          (!type || r.type === type))) });
    }
    if (method === "applyPolicy") {
      validateOptions(op, args[0]);
      const opts = (args[0] as Record<string, unknown> | undefined) ?? {};
      let subUrl: string | undefined;
      try {
        const raw = JSON.parse(readFileSync(join(this.config.dataDir, "clash-sub.json"), "utf8"));
        if (typeof raw?.url === "string" && raw.url) subUrl = raw.url;
      } catch {}
      const yaml = compileMihomoYaml(loadEgressPolicy(this.config.dataDir), {
        publicUrl: this.config.publicUrl, subUrl,
      });
      return this.hub.call(this.normTarget(opts.target as string | undefined), "net.applyYaml", {
        yaml, dryRun: opts.dryRun === true,
      });
    }
    if (method === "audit") {
      validateOptions(op, args[0]);
      const opts = (args[0] as { targets?: string[] } | undefined) ?? {};
      const names = Array.isArray(opts.targets) && opts.targets.length
        ? opts.targets : (await this.targets()).filter((t) => t.online).map((t) => t.name);
      const nodes = await Promise.all(names.map(async (name) => {
        const target = this.normTarget(name);
        try {
          const st = await this.hub.call<Record<string, any>>(target, "net.status", {}, 6000);
          return { ...st, target: name, ok: true };
        } catch (e) {
          // Go agents lack net.status. Check only the known unit, never a caller-supplied command.
          if (e instanceof Error && e.message === "method not found") {
            const res = await this.hub.call<{ exitCode: number; stdout: string }>(target,
              "proc.exec", { cwd: "/", timeoutSec: 2, argv: ["systemctl", "--user", "show",
                "vps-fleet-mihomo.service", "-p", "LoadState,ActiveState"] }, 2500)
              .catch(() => null);
            if (res?.exitCode === 0 && /^LoadState=loaded$/m.test(res.stdout)) {
              const state = /^ActiveState=(active|inactive|failed)$/m.exec(res.stdout)?.[1];
              if (state) return { target: name, ok: true, findings: undefined,
                mihomo: { running: state === "active", serviceOnly: true } };
            }
          }
          return { target: name, ok: false, error: String(e), findings: [] };
        }
      }));
      const findings = nodes.flatMap((n) =>
        (n.findings ?? []).map((f: Record<string, unknown>) => ({ target: n.target, ...f })));
      return {
        checkedAt: new Date().toISOString(), nodeCount: nodes.length,
        findingCount: findings.length, findings, nodes,
      };
    }
    throw new Error(`Unknown net operation: ${op}`);
  }
  /** Already validated named arguments, never positional SDK calls. */
  async on<T = unknown>(method: string, params: {
    target: string; cwd?: string; [field: string]: unknown;
  }, images: ImageResult[] = []): Promise<T> {
    const { target: name, ...payload } = params;
    const target = this.normTarget(name);
    payload.cwd ??= this.defaultCwdFor(target);
    const value = await this.hub.call<T>(target, method, payload);
    if (method === "fs.find") {
      const paths = typeof value === "string" ? value.split("\n").filter(Boolean) : value;
      if (!Array.isArray(paths)) throw new Error("Invalid find response");
      if (payload.limit === undefined && paths.length > 200) {
        throw new Error("More than 200 matches; specify limit or narrow glob");
      }
      return paths.slice(0, payload.limit as number | undefined) as T;
    }
    if (method === "fs.image") {
      const image = value as ImageResult;
      const totalBytes = images.reduce((sum, item) => sum + item.bytes, 0), cap = 12 * 1024 * 1024;
      if (images.length >= 4 || image.bytes > cap || totalBytes + image.bytes > cap) {
        throw new Error("Image attachment limit exceeded");
      }
      const index = images.push(image) - 1;
      return {
        attached: true, index, path: image.path, mimeType: image.mimeType, bytes: image.bytes,
      } as T;
    }

    return value;
  }
  async dispatch(op: string, args: unknown[], _images: ImageResult[]): Promise<unknown> {
    if (op.startsWith("net.")) return this.dispatchNet(op, args);
    const method = jobMethods[op];
    if (!method) throw new Error(`Unknown operation: ${op}`);
    const options = (op === "jobs.spawn" ? args[2] : op === "jobs.list" ? args[0] : args[1]) as
      Record<string, unknown> | undefined;
    validateOptions(op, options);
    const requestedTarget = op === "jobs.spawn" ? args[0] : options?.target;
    const ids = op === "jobs.wait" ? (Array.isArray(args[0]) ? args[0] : [args[0]]) : [args[0]];
    let target = typeof requestedTarget === "string" ? this.normTarget(requestedTarget) : undefined;
    if (!target && op !== "jobs.list") {
      target = ids.map((id) => this.jobTargets.get(String(id))).find((c): c is string => !!c);
      if (!target) target = await this.discoverJobTarget(ids);
    }
    target ??= "local";
    const params: Record<string, unknown> = { ...options };
    if (op === "jobs.spawn") {
      params[Array.isArray(args[1]) ? "argv" : "cmd"] = args[1];
      params.cwd ||= this.defaultCwdFor(target);
    } else if (op !== "jobs.list") {
      params[op === "jobs.wait" ? "ids" : "id"] = args[0];
    }
    const tag = (node: string, job: unknown) => {
      if (!job || typeof job !== "object") return job;
      if ("id" in job && typeof job.id === "string") this.jobTargets.set(job.id, node);
      return { ...job, target: node };
    };
    if (op === "jobs.list") {
      const nodes = requestedTarget === undefined
        ? (await this.targets()).filter(t => t.online).map(t => t.name) : [target];
      const rows = await Promise.all(nodes.map(async node => {
        const jobs = await this.hub.call<unknown[]>(node, method, params);
        return (jobs ?? []).map(job => tag(node, job));
      }));
      return this.summarizeJobs(rows.flat(), options);
    }
    const value = await this.hub.call(target, method, params);
    if (op === "jobs.wait" && value && typeof value === "object" && "jobs" in value &&
        Array.isArray(value.jobs)) {
      return { ...value, jobs: value.jobs.map(job => tag(target, job)) };
    }
    return op === "jobs.logs" || op === "jobs.wait" ? value : tag(target, value);
  }
  private summarizeJobs(rows: unknown[], options?: Record<string, unknown>): unknown[] {
    const limit = options?.limit === undefined ? 20 : Number(options.limit);
    if (!Number.isInteger(limit) || limit < 0) {
      throw new TypeError("jobs.list: limit must be a non-negative integer");
    }
    if (options?.status !== undefined && options.status !== "running" && options.status !== "all") {
      throw new TypeError("jobs.list: status must be running or all");
    }
    return rows.filter((row): row is Record<string, unknown> => !!row && typeof row === "object")
      .filter((row) => options?.status !== "running" || row.status === "running")
      .sort((a, b) => Number(b.startedAt ?? 0) - Number(a.startedAt ?? 0)).slice(0, limit)
      .map((row) => ({
        ...row, cmd: typeof row.cmd === "string" && row.cmd.length > 160
          ? row.cmd.slice(0, 160) + "…" : row.cmd,
      }));
  }
}
