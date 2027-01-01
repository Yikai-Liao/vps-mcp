#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { PiSupervisor } from "../src/pi.ts";

export function parseArgs(args: string[]) {
  let mode = "any", timeout = 1800, target: string | undefined, compact = true;
  const ids: string[] = [];
  let notify = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--mode") mode = args[++i] ?? "";
    else if (a === "--timeout") timeout = Number(args[++i]);
    else if (a === "--target") {
      target = args[++i]?.trim();
      if (!target || target.startsWith("-")) throw new Error("--target needs a node name");
    }
    else if (a === "--notify") notify = true;
    else if (a === "--compact") compact = true;
    else if (a === "--verbose") compact = false;
    else if (a.startsWith("-")) throw new Error(`Unknown option: ${a}`);
    else ids.push(a);
  }
  if (!ids.length || !["any", "all"].includes(mode) || !Number.isFinite(timeout) ||
      timeout < 0 || timeout > 7200) throw new Error("Expected IDs; mode any|all; timeout 0..7200");
  return { ids, mode, timeout, target, compact, notify };
}

export async function waitLoop(supervisor: PiSupervisor,
  options: Omit<ReturnType<typeof parseArgs>, "notify">, now = Date.now) {
  const started = now(), deadline = started + options.timeout * 1000;
  let result: any;
  do {
    const slice = Math.min(150, Math.max(0, (deadline - now()) / 1000));
    result = await supervisor.dispatch("wait", [options.ids, { target: options.target,
      mode: options.mode, timeoutSec: slice, compact: options.compact }]);
    if (result.ready || result.done) break;
  } while (now() < deadline);
  return { ...result, elapsedMs: now() - started };
}

if (import.meta.main) {
  let options;
  try { options = parseArgs(process.argv.slice(2)); }
  catch (e) { console.error(String(e)); process.exit(2); }
  const data = join(homedir(), ".config/vps-fleet/mcp-data");
  const supervisor = new PiSupervisor(loadConfig({
    ...process.env, VPS_MCP_AUTH_MODE: "none",
    VPS_MCP_LOCAL_NODE_ID: process.env.VPS_MCP_LOCAL_NODE_ID || hostname(),
    VPS_MCP_DATA_DIR: process.env.VPS_MCP_DATA_DIR || (existsSync(data) ? data : undefined),
  }));
  // Terminate the local observer promptly. No stop message is sent to the remote agent.
  process.once("SIGINT", () => { supervisor.close(); process.exit(130); });
  process.once("SIGTERM", () => { supervisor.close(); process.exit(143); });
  try {
    const result = await waitLoop(supervisor, options);
    console.log(JSON.stringify(result));
    const code = result.unknownIds?.length ? 1 : result.attentionIds?.length ? 3 :
      result.done ? 0 : 124;
    process.exitCode = code;
    if (options.notify) {
      const summary = code === 3 ? "需要确认" : code === 1 ? "状态未知" :
        code === 124 ? "等待超时，任务可能仍在运行" : "本轮已结束，请检查结果";
      const send = Bun.which("notify-send");
      if (!send || Bun.spawnSync([send, "Fleet · Pi", summary], { timeout: 3000 }).exitCode) {
        console.error("Desktop notification unavailable");
      }
    }
  } catch (e) { console.error(String(e)); process.exitCode = 1; }
  finally { supervisor.close(); }
}
