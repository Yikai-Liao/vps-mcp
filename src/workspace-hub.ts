import { basename, isAbsolute, resolve } from "node:path";
import type { RpcHub } from "./rpc-hub.ts";
import { unpack, type Packet } from "./workspace.ts";

type Input = {
  source: string;
  repo: string;
  targets: string[];
  destRepo?: string;
  include?: string[];
};
type Item = { target: string; cwd?: string; error?: string; [k: string]: unknown };

export async function prepareWorkspace(hub: RpcHub, input: Input): Promise<{
  snapshot: string; base: string; items: Item[];
}> {
  const { source, repo, targets, destRepo = repo, include = [] } = input;
  if (![repo, destRepo].every(p => typeof p === "string" && isAbsolute(p) &&
    p === resolve(p) && p !== "/" && p.length <= 4096 && !/[\x00-\x1f]/.test(p))) {
    throw new Error("workspace: canonical absolute repositories required");
  }
  if (!Array.isArray(targets) || !targets.length || targets.length > 32 ||
    new Set(targets).size !== targets.length || ![source, ...targets].every(
      name => typeof name === "string" && name.trim() === name && name.length > 0)) {
    throw new Error("workspace: source and 1..32 distinct targets required");
  }
  if (!Array.isArray(include) || Buffer.byteLength(JSON.stringify(include)) > 32768) {
    throw new Error("workspace: invalid or oversized include");
  }
  const packet = await hub.call<Packet>(source, "workspace.capture", { repo, include });
  unpack(packet);
  const { base, snapshot, delta } = packet;
  const items = await Promise.all(targets.map(async target => {
    try {
      const result = await hub.call<Partial<Packet> & { cwd: string }>(target, "workspace.apply",
        { repo: destRepo, base, snapshot, delta });
      const { cwd } = result;
      if (result.snapshot !== snapshot || result.base !== base || typeof cwd !== "string" ||
        !/^snapshot-[a-zA-Z0-9]+$/.test(basename(cwd)) ||
        cwd !== `${destRepo}-wt/${basename(cwd)}`) {
        throw new Error("workspace: target did not confirm snapshot");
      }
      return { target, cwd };
    } catch (e) {
      return { target, error: e instanceof Error ? e.message : String(e) };
    }
  }));
  return { snapshot, base, items };
}
