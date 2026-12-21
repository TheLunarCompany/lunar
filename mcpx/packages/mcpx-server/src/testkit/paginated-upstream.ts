import {
  InMemoryTransport,
  Server,
  ListPromptsResult,
  ListToolsResult,
  Tool,
} from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";

// In-memory MCP upstream whose tools/list is scripted per request, for pagination tests.

export type ListRequestRecord = { cursor?: string; meta?: unknown };

export type CallRecord = { name: string; arguments?: Record<string, unknown> };

export type ListToolsHandler = (
  req: ListRequestRecord,
) => ListToolsResult | Promise<ListToolsResult>;

// Every fixture tool declares a string `value` output, so a numeric value fails validation.
export function fixtureTool(name: string): Tool {
  return {
    name,
    inputSchema: { type: "object" },
    outputSchema: {
      type: "object",
      properties: { value: { type: "string" } },
      required: ["value"],
    },
  };
}

// Slices `tools` by a numeric-offset cursor, `size` per page.
export function pagesOf(params: {
  tools: Tool[];
  size: number;
}): ListToolsHandler {
  const { tools, size } = params;
  return ({ cursor }) => {
    const start = cursor === undefined ? 0 : Number(cursor);
    const end = start + size;
    return end < tools.length
      ? { tools: tools.slice(start, end), nextCursor: String(end) }
      : { tools: tools.slice(start, end) };
  };
}

export async function startUpstream(params: {
  // Omit to serve no tools/list handler at all (the server answers MethodNotFound).
  listTools?: ListToolsHandler;
  listPrompts?: () => ListPromptsResult;
  buildClient?: () => Client;
}): Promise<{
  client: Client;
  requests: ListRequestRecord[];
  calls: CallRecord[];
  close(): Promise<void>;
}> {
  const { listTools, listPrompts } = params;
  const server = new Server(
    { name: "paginated-upstream", version: "1.0.0" },
    {
      capabilities: {
        ...(listTools ? { tools: {} } : {}),
        ...(listPrompts ? { prompts: {} } : {}),
      },
    },
  );
  const requests: ListRequestRecord[] = [];
  const calls: CallRecord[] = [];
  if (listTools) {
    server.setRequestHandler("tools/list", (request) => {
      const record = {
        cursor: request.params?.cursor,
        meta: request.params?._meta,
      };
      requests.push(record);
      return listTools(record);
    });
    server.setRequestHandler("tools/call", (request) => {
      calls.push({
        name: request.params.name,
        arguments: request.params.arguments,
      });
      return {
        content: [{ type: "text", text: "ok" }],
        // `typed-*` tools return output that violates their declared schema.
        structuredContent: {
          value: request.params.name.startsWith("typed-") ? 42 : "ok",
        },
      };
    });
  }
  if (listPrompts) {
    server.setRequestHandler("prompts/list", () => listPrompts());
  }

  const client =
    params.buildClient?.() ?? new Client({ name: "test", version: "1.0.0" });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    client,
    requests,
    calls,
    async close(): Promise<void> {
      await client.close();
      await server.close();
    },
  };
}
