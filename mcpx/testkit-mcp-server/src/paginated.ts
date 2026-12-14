import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  Tool,
} from "@modelcontextprotocol/sdk/types.js";

// Serves TOTAL tools (default 101) across tools/list pages of PAGE_SIZE (default 50).
// Tool 1 is `typed-tool`, whose output violates its declared outputSchema.
const total = Number(process.env["TOTAL"] ?? 101);
const pageSize = Number(process.env["PAGE_SIZE"] ?? 50);

const outputSchema: Tool["outputSchema"] = {
  type: "object",
  properties: { value: { type: "string" } },
  required: ["value"],
};

const tools: Tool[] = Array.from({ length: total }, (_, i) => ({
  name: i === 1 ? "typed-tool" : `tool-${i}`,
  description: `Paginated tool #${i}`,
  inputSchema: { type: "object" },
  outputSchema,
}));

function createServer(): Server {
  const server = new Server(
    { name: "test::paginated", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, (request) => {
    const cursor = request.params?.cursor;
    const start = cursor === undefined ? 0 : Number(cursor);
    if (!Number.isInteger(start) || start < 0 || start >= total) {
      throw new McpError(ErrorCode.InvalidParams, `Invalid cursor: ${cursor}`);
    }
    const end = start + pageSize;
    const page = tools.slice(start, end);
    return end < total
      ? { tools: page, nextCursor: String(end) }
      : { tools: page };
  });

  server.setRequestHandler(CallToolRequestSchema, (request) => ({
    content: [{ type: "text", text: `called ${request.params.name}` }],
    structuredContent: {
      value: request.params.name === "typed-tool" ? 42 : "ok",
    },
  }));

  return server;
}

async function main(): Promise<void> {
  await createServer().connect(new StdioServerTransport());
}

main().catch((error) => {
  console.error("Fatal error in main():", error);
  process.exit(1);
});
