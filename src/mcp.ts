import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError,
  type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { MemoryConfig } from "./config.ts";

export function tool<S extends z.ZodObject>(name: string, description: string, schema: S,
  invoke: (args: z.output<S>) => Promise<CallToolResult>, annotations?: Tool["annotations"]) {
  const inputSchema = z.toJSONSchema(schema, { io: "input" }) as Tool["inputSchema"];
  return {
    definition: { name, description, inputSchema, annotations },
    run(args: unknown) {
      const parsed = schema.safeParse(args);
      if (!parsed.success) throw new McpError(ErrorCode.InvalidParams, "Invalid tool arguments");
      return invoke(parsed.data);
    },
  };
}

// agent-kit serves stateless JSON POST. Never forward client headers, metadata or RPC envelopes.
const reply = z.object({ jsonrpc: z.literal("2.0"), id: z.literal(1), result: z.object({
  structuredContent: z.looseObject({ ok: z.boolean() }),
}) });
async function forward(config: MemoryConfig, name: string, args: unknown): Promise<CallToolResult> {
  try {
    const response = await fetch(config.url, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(8000), keepalive: false,
      tls: { ca: config.ca, rejectUnauthorized: true },
      headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json",
        accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name, arguments: args } }),
    });
    if (!response.ok) throw Error();
    const { structuredContent } = reply.parse(await response.json()).result;
    return { isError: !structuredContent.ok, structuredContent,
      content: [{ type: "text", text: JSON.stringify(structuredContent) }] };
  } catch {
    return { isError: true, content: [{ type: "text", text: "Memory service unavailable" }] };
  }
}

function memoryTools(config: MemoryConfig) {
  const memory = (name: string, description: string, shape: z.ZodRawShape) =>
    tool(name, description, z.strictObject(shape), args => forward(config, name, args));
  const id = z.string().min(1), topics = z.array(id);
  return [
    memory("memory_search", "Find memories by query or topics. Omit filters to browse.", {
      query: z.string().optional(), topics: topics.optional(), limit: z.int().min(1).max(1000)
        .optional(),
    }),
    memory("memory_get", "Read a memory by ID, including its current version.", { id }),
    memory("memory_put", "Save a durable memory. Use base 0 for new IDs or the current version " +
      "for corrections. Provide full text and topics. Never store secrets.", {
      id, base: z.int().nonnegative(), text: id, topics, kind: id.optional(),
      requestId: id.optional().describe("Reuse only when retrying the same write."),
    }),
  ];
}

export function makeMcpServer(codemode?: ReturnType<typeof tool>, memory?: MemoryConfig) {
  const tools = [...(codemode ? [codemode] : []), ...(memory ? memoryTools(memory) : [])];
  const server = new Server({ name: "vps-mcp", version: "1.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: tools.map(t => t.definition) }));
  server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
    const selected = tools.find(t => t.definition.name === params.name);
    if (!selected || params.task) {
      throw new McpError(ErrorCode.InvalidParams, "Unknown tool or unsupported task mode");
    }
    return selected.run(params.arguments ?? {});
  });
  return server;
}
