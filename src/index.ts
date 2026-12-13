import { loadConfig } from "./config.ts";
import { createVpsMcpApp } from "./server.ts";

const config = loadConfig();
const app = createVpsMcpApp(config);

const server = Bun.serve({
  hostname: config.listenHost,
  port: config.listenPort,
  idleTimeout: 30,
  maxRequestBodySize: 2 * 1024 * 1024,
  fetch: app.handleFetch,
});

console.log(
  `[vps-mcp] listening on http://${server.hostname}:${server.port}/mcp (public=${config.publicUrl}, auth=${config.authMode}, targets=${app.transports.names().join(",")})`,
);

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  console.log("[vps-mcp] shutting down...");
  await server.stop();
  app.close();
  process.exit(0);
};

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
