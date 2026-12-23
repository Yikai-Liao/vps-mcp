import type { AppConfig } from "./config.ts";

export function createLlmGuardHandler(
  config: AppConfig,
  verifyGatewayKey: (key: string) => boolean,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const url = new URL(request.url);
    const authorization = request.headers.get("authorization") ?? "";
    const bearer = /^Bearer\s+(\S+)$/i.exec(authorization.trim())?.[1];
    const key = bearer ?? request.headers.get("x-api-key") ??
      request.headers.get("x-goog-api-key") ?? url.searchParams.get("key") ?? "";
    if (!key || !verifyGatewayKey(key)) {
      return new Response("Unauthorized", { status: 401 });
    }
    let path: string;
    try {
      path = decodeURIComponent(new URL(request.url).pathname);
    } catch {
      return new Response("Bad path", { status: 400 });
    }
    path = path.replace(/\/+/g, "/");
    if (path.split("/").includes("..")) {
      return new Response("Forbidden", { status: 403 });
    }
    if (!/^\/(v1|v1beta)\//.test(path) && path !== "/responses") {
      return new Response("Forbidden", { status: 403 });
    }
    url.searchParams.delete("key");
    const target = new URL(path + url.search, config.cliproxyEndpoint);
    const headers = new Headers(request.headers);
    headers.delete("x-api-key");
    headers.delete("x-goog-api-key");
    headers.delete("host");
    headers.delete("cookie");
    headers.delete("x-management-key");
    const upstreamKey = config.cliproxyApiKey || key;
    headers.set("authorization", `Bearer ${upstreamKey}`);
    if (request.headers.has("x-api-key")) headers.set("x-api-key", upstreamKey);
    if (request.headers.has("x-goog-api-key")) headers.set("x-goog-api-key", upstreamKey);
    const upstream = await fetch(target, {
      method: request.method,
      headers,
      body: ["GET", "HEAD"].includes(request.method) ? undefined : request.body,
      // @ts-expect-error Bun supports streaming request bodies.
      duplex: "half",
      redirect: "manual",
    });
    return new Response(upstream.body, { status: upstream.status, headers: upstream.headers });
  };
}
