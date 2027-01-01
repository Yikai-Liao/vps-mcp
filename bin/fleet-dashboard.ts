#!/usr/bin/env bun
// Optional single-user viewer. No MCP handler, admin cookie, control plane or writable routes.
import { existsSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { handleNetRpc } from "../src/agent-net.ts";
import { loadConfig } from "../src/config.ts";
import { dashboard } from "../src/enroll.ts";
import { PiSupervisor } from "../src/pi.ts";
import { RpcHub } from "../src/rpc-hub.ts";
import { TargetFacade } from "../src/target.ts";
import template from "../web/dashboard.html" with { type: "text" };

const host = "127.0.0.1";
const html = String(template).replace(/<a href="\/fleet">[\s\S]*?<\/a>/, "<span>本机只读</span>");

export function viewer(port: number, collect: () => Promise<unknown>) {
  const authority = `${host}:${port}`;
  const origin = `http://${authority}`;
  let pending: Promise<unknown> | undefined;
  return async (req: Request) => {
    const url = new URL(req.url), site = req.headers.get("sec-fetch-site");
    if (req.method !== "GET" || req.headers.get("host") !== authority || url.origin !== origin ||
        (req.headers.has("origin") && req.headers.get("origin") !== origin) ||
        (site && site !== "same-origin" && site !== "none")) {
      return new Response("Forbidden", { status: 403 });
    }
    const headers = new Headers({
      "cache-control": "no-store", "cross-origin-resource-policy": "same-origin",
      "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; " +
        "style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
    });
    if (url.pathname === "/fleet/dashboard" || url.pathname === "/") {
      headers.set("content-type", "text/html; charset=utf-8");
      return new Response(html, { headers });
    }
    if (url.pathname !== "/fleet/api/dashboard") return new Response(null, { status: 404 });
    try {
      pending ??= collect().finally(() => { pending = undefined; });
      return Response.json(await pending, { headers });
    } catch { return new Response("Snapshot unavailable", { status: 503, headers }); }
  };
}

// Local collector and agent live on this machine even when the agent predates net.status.
class ViewerHub extends RpcHub {
  override call<T = unknown>(target: string, method: string, params?: unknown, timeoutMs?: number) {
    if (target === "local" && method === "net.status") return handleNetRpc(method, {}) as Promise<T>;
    return super.call<T>(target, method, params, timeoutMs);
  }
}

if (import.meta.main) {
  const root = join(homedir(), ".config/vps-fleet"), peers = join(root, "peers.json");
  const port = Number(process.env.FLEET_VIEW_PORT || 8792);
  const config = loadConfig({
    VPS_MCP_AUTH_MODE: "none", VPS_MCP_CLIPROXY_API_KEY: "unused",
    VPS_MCP_LOCAL_NODE_ID: process.env.VPS_MCP_LOCAL_NODE_ID || hostname(),
    VPS_MCP_DATA_DIR: process.env.VPS_MCP_DATA_DIR || join(root, "mcp-data"),
    VPS_AGENT_SOCKET: process.env.VPS_AGENT_SOCKET || join(root, "agent.sock"),
    VPS_MCP_PEERS_FILE: process.env.VPS_MCP_PEERS_FILE || (existsSync(peers) ? peers : undefined),
    PASEO_ENDPOINT: process.env.PASEO_ENDPOINT,
  });
  const hub = new ViewerHub(config), targets = new TargetFacade(config, hub);
  const pi = new PiSupervisor(config);
  const server = Bun.serve({ hostname: host, port, idleTimeout: 15,
    fetch: viewer(port, () => dashboard(config, { targets, pi })) });
  console.log(`Read-only Fleet dashboard for local users: http://${host}:${port}/fleet/dashboard`);
  const stop = () => { server.stop(true); hub.close(); pi.close(); };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
