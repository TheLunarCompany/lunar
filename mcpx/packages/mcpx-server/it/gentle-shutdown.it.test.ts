import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { withAsyncPolling } from "@aigw/core/time";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { McpServer } from "@modelcontextprotocol/server";
import express from "express";
import http, { createServer } from "http";
import { AddressInfo } from "net";
import { v7 as uuidv7 } from "uuid";
import { z } from "zod";
import { resetEnv } from "../src/env.js";
import { createRequestHold, RequestHold } from "./request-hold.js";
import {
  echoCatalogItem,
  echoTargetServer,
  getTestHarness,
  MCPX_BASE_URL,
  TestHarness,
} from "./utils.js";

jest.setTimeout(20_000);

// Flush intervals no test reaches, so only shutdown can send the buffered rows.
const LONG_FLUSH_INTERVALS = {
  AUDIT_LOG_FLUSH_INTERVAL_IN_SEC: "3600",
  TOOL_CALL_BATCH_INTERVAL_MS: "3600000",
};

const INITIALIZE_BODY = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "late-client", version: "1.0.0" },
  },
};

function getHealthcheck(): Promise<{
  status: number;
  connection: string | undefined;
  body: { status: string };
}> {
  // A keep-alive client, as a probe or proxy would be; destroyed so it cannot hold the server open.
  const agent = new http.Agent({ keepAlive: true });
  return new Promise((resolve, reject) => {
    http
      .get(`${MCPX_BASE_URL}/healthcheck`, { agent }, (res) => {
        let raw = "";
        res.on("data", (chunk) => (raw += chunk));
        res.on("end", () => {
          agent.destroy();
          resolve({
            status: res.statusCode ?? 0,
            connection: res.headers.connection,
            body: JSON.parse(raw),
          });
        });
      })
      .on("error", (e) => {
        agent.destroy();
        reject(e);
      });
  });
}

describe("Gentle shutdown: HTTP behavior", () => {
  let testHarness: ReturnType<typeof getTestHarness>;

  beforeEach(async () => {
    testHarness = getTestHarness();
    await testHarness.initialize();
  });

  afterEach(async () => {
    await testHarness.shutdown();
  });

  it("healthcheck answers OK before shutdown", async () => {
    const res = await getHealthcheck();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "OK" });
    expect(res.connection).not.toBe("close");
  });

  it("healthcheck answers 503 once shutdown starts", async () => {
    testHarness.services.sessions.stopAcceptingSessions();
    const res = await getHealthcheck();
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: "SHUTTING_DOWN" });
  });

  it("responses carry Connection: close once shutdown starts", async () => {
    testHarness.services.sessions.stopAcceptingSessions();
    const res = await getHealthcheck();
    expect(res.connection).toBe("close");
  });
});

const SLOW_SERVER_NAME = "slow-upstream";
const SLOW_TOOL = `${SLOW_SERVER_NAME}__slow`;

interface SlowUpstream {
  url: string;
  // Holds the next `slow` call until released.
  holdNextCall: () => RequestHold;
  stop: () => Promise<void>;
}

// A stateless streamable-http upstream whose `slow` tool waits on a test hold.
async function startSlowUpstream(): Promise<SlowUpstream> {
  const waits: Array<() => Promise<void>> = [];
  const holds: RequestHold[] = [];
  const app = express();
  app.use(express.json());
  app.all("/mcp", async (req, res) => {
    const mcp = new McpServer({ name: SLOW_SERVER_NAME, version: "1.0.0" });
    mcp.registerTool("slow", { inputSchema: z.object({}) }, async () => {
      await waits.shift()?.();
      return { content: [{ type: "text", text: "done" }] };
    });
    const transport = new NodeStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    res.on("close", () => void transport.close());
    await mcp.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  const httpServer = createServer(app);
  await new Promise<void>((resolve) => httpServer.listen(0, resolve));
  const { port } = httpServer.address() as AddressInfo;
  return {
    url: `http://localhost:${port}/mcp`,
    holdNextCall: () => {
      const { hold, wait } = createRequestHold();
      waits.push(wait);
      holds.push(hold);
      return hold;
    },
    stop: async () => {
      holds.forEach((hold) => hold.release());
      httpServer.closeAllConnections();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

function sessionIdOf(harness: TestHarness): string {
  const sessionId = (harness.client.transport as StreamableHTTPClientTransport)
    .sessionId;
  if (!sessionId) throw new Error("End-client has no session id");
  return sessionId;
}

// The response body ends when MCPX ends the call.
function postSlowCall(props: {
  sessionId: string;
  signal?: AbortSignal;
}): Promise<Response> {
  return fetch(`${MCPX_BASE_URL}/mcp`, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-session-id": props.sessionId,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 99,
      method: "tools/call",
      params: { name: SLOW_TOOL, arguments: {} },
    }),
    signal: props.signal,
  });
}

async function timed(run: () => Promise<void>): Promise<number> {
  const startedAt = Date.now();
  await run();
  return Date.now() - startedAt;
}

const hasToolUsedEvent = (batches: unknown[]): boolean =>
  (batches as { payload: { events: { eventType: string }[] } }[]).some((b) =>
    b.payload.events.some((e) => e.eventType === "tool_used"),
  );

describe("Gentle shutdown: drain and final sends", () => {
  const holder: { harness?: TestHarness; upstream?: SlowUpstream } = {};
  const originalEnv = { ...process.env };

  async function start(envOverrides: Record<string, string> = {}): Promise<{
    harness: TestHarness;
    upstream: SlowUpstream;
  }> {
    process.env = { ...originalEnv, ...envOverrides };
    resetEnv();
    const upstream = await startSlowUpstream();
    holder.upstream = upstream;
    const catalogItemId = uuidv7();
    const harness = getTestHarness({
      targetServers: [
        echoTargetServer,
        {
          type: "streamable-http",
          name: SLOW_SERVER_NAME,
          url: upstream.url,
          catalogItemId,
        },
      ],
      catalogItems: [
        echoCatalogItem,
        {
          id: catalogItemId,
          name: SLOW_SERVER_NAME,
          displayName: SLOW_SERVER_NAME,
          config: { type: "streamable-http", url: upstream.url },
        },
      ],
    });
    holder.harness = harness;
    await harness.initialize();
    return { harness, upstream };
  }

  afterEach(async () => {
    await holder.harness?.shutdown();
    await holder.upstream?.stop();
    holder.harness = undefined;
    holder.upstream = undefined;
    process.env = { ...originalEnv };
    resetEnv();
  });

  it("a tool call running at shutdown completes", async () => {
    const { harness, upstream } = await start();
    const hold = upstream.holdNextCall();
    const order: string[] = [];

    const call = harness.client
      .callTool({ name: SLOW_TOOL, arguments: {} })
      .then((result) => {
        order.push("call");
        return result;
      });
    await hold.entered;
    const shutdown = harness.services
      .shutdown()
      .then(() => order.push("shutdown"));
    setTimeout(() => hold.release(), 1000);

    const result = await call;
    await shutdown;
    expect(result.content).toEqual([{ type: "text", text: "done" }]);
    expect(order).toEqual(["call", "shutdown"]);
  });

  it("a new session during the drain gets 503", async () => {
    const { harness, upstream } = await start();
    const hold = upstream.holdNextCall();
    const call = harness.client.callTool({ name: SLOW_TOOL, arguments: {} });
    await hold.entered;
    const shutdown = harness.services.shutdown();

    const res = await fetch(`${MCPX_BASE_URL}/mcp`, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify(INITIALIZE_BODY),
    });

    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).not.toBeNull();
    hold.release();
    await call;
    await shutdown;
  });

  it("the drain gives up at its deadline", async () => {
    // Grace 20s leaves a 5s drain.
    const { harness, upstream } = await start({
      MCPX_SHUTDOWN_GRACE_SECONDS: "20",
    });
    const hold = upstream.holdNextCall();
    // Raw HTTP: the SDK client keeps a cut call pending while it tries to resume the stream.
    const body = postSlowCall({ sessionId: sessionIdOf(harness) }).then((r) =>
      r.text(),
    );
    await hold.entered;

    const elapsedMs = await timed(() => harness.services.shutdown());

    expect(elapsedMs).toBeGreaterThanOrEqual(4_500);
    expect(elapsedMs).toBeLessThan(5_000 + 5_000 + 3_000);
    expect(await body).not.toContain("done");
  }, 30_000);

  it("a client that drops a held call does not hold up shutdown", async () => {
    const { harness, upstream } = await start();
    const hold = upstream.holdNextCall();
    const controller = new AbortController();
    const dropped = postSlowCall({
      sessionId: sessionIdOf(harness),
      signal: controller.signal,
    }).catch(() => undefined);
    await hold.entered;
    controller.abort();
    await dropped;

    const elapsedMs = await timed(() => harness.services.shutdown());

    expect(elapsedMs).toBeLessThan(2_000);
  });

  it("buffered rows reach the hub, acked, before the disconnect", async () => {
    const { harness } = await start(LONG_FLUSH_INTERVALS);
    await harness.client.callTool({
      name: "echo-service__echo",
      arguments: { message: "bye" },
    });
    expect(hasToolUsedEvent(harness.mockHubServer.getAuditLogBatches())).toBe(
      false,
    );
    expect(harness.mockHubServer.getToolCallBatchMessages()).toEqual([]);

    await harness.services.shutdown();

    expect(hasToolUsedEvent(harness.mockHubServer.getAuditLogBatches())).toBe(
      true,
    );
    expect(harness.mockHubServer.getToolCallBatchMessages()).toHaveLength(1);
  });

  it("a hub that never acks does not hold shutdown past the budget", async () => {
    const { harness } = await start(LONG_FLUSH_INTERVALS);
    harness.mockHubServer.setBatchAckMode("never");
    await harness.client.callTool({
      name: "echo-service__echo",
      arguments: { message: "bye" },
    });

    const elapsedMs = await timed(() => harness.services.shutdown());

    expect(elapsedMs).toBeGreaterThanOrEqual(4_500);
    expect(elapsedMs).toBeLessThan(12_000);
    expect(harness.mockHubServer.getToolCallBatchMessages()).toHaveLength(1);
  }, 30_000);

  it("a failing step still sends and disconnects, then shutdown rejects", async () => {
    const { harness } = await start(LONG_FLUSH_INTERVALS);
    const thrown = { once: false };
    harness.services.onShutdownStart(() => {
      if (thrown.once) return;
      thrown.once = true;
      throw new Error("listener broke");
    });
    await harness.client.callTool({
      name: "echo-service__echo",
      arguments: { message: "bye" },
    });

    await expect(harness.services.shutdown()).rejects.toThrow(
      "shutdownStartListener",
    );

    expect(harness.mockHubServer.getToolCallBatchMessages()).toHaveLength(1);
    expect(harness.services.hubService.status.status).toBe("unauthenticated");
  });

  it("logging out of the hub delivers the buffered tool calls with an ack", async () => {
    const { harness } = await start(LONG_FLUSH_INTERVALS);
    await harness.client.callTool({
      name: "echo-service__echo",
      arguments: { message: "bye" },
    });
    expect(harness.mockHubServer.getToolCallBatchMessages()).toEqual([]);

    await harness.services.hubService.disconnect();

    await withAsyncPolling({
      maxAttempts: 40,
      sleepTimeMs: 25,
      getValue: async () =>
        harness.mockHubServer.getToolCallBatchMessages().length,
      found: (n): n is 1 => n === 1,
    });
    expect(harness.mockHubServer.getAckRequestedBatches()).toContain(
      "tool-call-batch",
    );
  });

  it("shutdown after the hub closed the connection gives up the final sends at once", async () => {
    const { harness } = await start(LONG_FLUSH_INTERVALS);
    await harness.client.callTool({
      name: "echo-service__echo",
      arguments: { message: "bye" },
    });
    // Closing the server disconnects the socket server-side, so MCPX won't reconnect.
    await harness.mockHubServer.close();

    const elapsedMs = await timed(() => harness.services.shutdown());

    expect(elapsedMs).toBeLessThan(3_000);
  });
});

describe("Gentle shutdown: hub kicks and drops during the drain", () => {
  const holder: { harness?: TestHarness; upstream?: SlowUpstream } = {};
  const originalEnv = { ...process.env };

  async function startWithSlowUpstream(
    envOverrides: Record<string, string> = {},
  ): Promise<{ harness: TestHarness; upstream: SlowUpstream }> {
    process.env = { ...originalEnv, ...envOverrides };
    resetEnv();
    const upstream = await startSlowUpstream();
    holder.upstream = upstream;
    const catalogItemId = uuidv7();
    const harness = getTestHarness({
      targetServers: [
        echoTargetServer,
        {
          type: "streamable-http",
          name: SLOW_SERVER_NAME,
          url: upstream.url,
          catalogItemId,
        },
      ],
      catalogItems: [
        echoCatalogItem,
        {
          id: catalogItemId,
          name: SLOW_SERVER_NAME,
          displayName: SLOW_SERVER_NAME,
          config: { type: "streamable-http", url: upstream.url },
        },
      ],
    });
    holder.harness = harness;
    await harness.initialize();
    return { harness, upstream };
  }

  const connectedClients = (harness: TestHarness): string[] =>
    harness.mockHubServer.getConnectedClients();

  afterEach(async () => {
    await holder.harness?.shutdown();
    await holder.upstream?.stop();
    holder.harness = undefined;
    holder.upstream = undefined;
    process.env = { ...originalEnv };
    resetEnv();
  });

  it("a kick during the drain is not followed by a reconnect", async () => {
    const { harness, upstream } = await startWithSlowUpstream();
    const hold = upstream.holdNextCall();
    const call = harness.client.callTool({ name: SLOW_TOOL, arguments: {} });
    await hold.entered;
    const shutdown = harness.services.shutdown();
    const [socketId] = connectedClients(harness);

    harness.mockHubServer.disconnectClient(socketId!);
    await withAsyncPolling({
      maxAttempts: 100,
      sleepTimeMs: 50,
      getValue: async () => connectedClients(harness).length,
      found: (n): n is 0 => n === 0,
    });
    // Longer than the first reconnect attempt would take.
    await new Promise((resolve) => setTimeout(resolve, 3_000));

    expect(connectedClients(harness)).toEqual([]);
    hold.release();
    await call;
    // A kicked socket won't come back, so the final send gives up at once.
    const elapsedMs = await timed(() => shutdown);
    expect(elapsedMs).toBeLessThan(2_000);
  });

  it("the early send lands before a kick", async () => {
    const { harness, upstream } =
      await startWithSlowUpstream(LONG_FLUSH_INTERVALS);
    await harness.client.callTool({
      name: "echo-service__echo",
      arguments: { message: "bye" },
    });
    const hold = upstream.holdNextCall();
    const call = harness.client.callTool({ name: SLOW_TOOL, arguments: {} });
    await hold.entered;
    const shutdown = harness.services.shutdown();
    await withAsyncPolling({
      maxAttempts: 200,
      sleepTimeMs: 50,
      getValue: async () => harness.mockHubServer.getAuditLogBatches(),
      found: (batches): batches is unknown[] => hasToolUsedEvent(batches),
    });
    const [socketId] = connectedClients(harness);

    harness.mockHubServer.disconnectClient(socketId!);
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    hold.release();
    await call;
    await shutdown;

    expect(hasToolUsedEvent(harness.mockHubServer.getAuditLogBatches())).toBe(
      true,
    );
    expect(connectedClients(harness)).toEqual([]);
  });

  it("a transport drop during the drain is followed by a reconnect", async () => {
    const { harness, upstream } = await startWithSlowUpstream();
    const hold = upstream.holdNextCall();
    const call = harness.client.callTool({ name: SLOW_TOOL, arguments: {} });
    await hold.entered;
    const shutdown = harness.services.shutdown();
    const [socketId] = connectedClients(harness);

    harness.mockHubServer.dropClientTransport(socketId!);

    await withAsyncPolling({
      maxAttempts: 200,
      sleepTimeMs: 50,
      getValue: async () => connectedClients(harness).length,
      found: (n): n is 1 => n === 1,
    });
    hold.release();
    await call;
    await shutdown;
  });

  it("a rejected reconnect before shutdown does not hold the final send", async () => {
    const { harness } = await startWithSlowUpstream(LONG_FLUSH_INTERVALS);
    await harness.client.callTool({
      name: "echo-service__echo",
      arguments: { message: "bye" },
    });
    const [socketId] = connectedClients(harness);
    harness.mockHubServer.rejectHandshakes(true);
    harness.mockHubServer.dropClientTransport(socketId!);
    // A rejected handshake leaves a re-arm pending, which shutdown makes pointless.
    await withAsyncPolling({
      maxAttempts: 200,
      sleepTimeMs: 25,
      getValue: async () => harness.mockHubServer.getRejectedHandshakeCount(),
      found: (count): count is number => count >= 1,
    });

    const elapsedMs = await timed(() => harness.services.shutdown());

    expect(elapsedMs).toBeLessThan(2_000);
  });

  it("the final send waits for a dropped transport to come back, then sends with ack", async () => {
    const { harness } = await startWithSlowUpstream(LONG_FLUSH_INTERVALS);
    await harness.client.callTool({
      name: "echo-service__echo",
      arguments: { message: "bye" },
    });
    const [socketId] = connectedClients(harness);

    harness.mockHubServer.dropClientTransport(socketId!);
    // Shut down only once MCPX has seen the drop, so the send has to wait for the reconnect.
    await withAsyncPolling({
      maxAttempts: 100,
      sleepTimeMs: 20,
      getValue: async () => harness.services.hubService.status.status,
      found: (status): status is "unauthenticated" =>
        status === "unauthenticated",
    });
    await harness.services.shutdown();

    const acked = harness.mockHubServer.getAckRequestedBatches();
    expect(acked).toContain("tool-call-batch");
    expect(acked).toContain("audit-log-batch");
    expect(hasToolUsedEvent(harness.mockHubServer.getAuditLogBatches())).toBe(
      true,
    );
  });
});
