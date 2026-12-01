// During shutdown a late request gets 503 instead of restoring or creating a session.
// Tests close the client first (no DELETE, hub record kept) so its reconnects can't race the test.

import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CloseSessionReason } from "../src/services/sessions.js";
import { getTestHarness, MCPX_BASE_URL, TestHarness } from "./utils.js";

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

const TOOLS_LIST_BODY = { jsonrpc: "2.0", id: 2, method: "tools/list" };

interface LateResponse {
  status: number;
  retryAfter: string | null;
  sessionIdHeader: string | null;
}

// Reads the status and headers, then aborts: a restored GET is a stream that
// would otherwise stay open.
async function sendLate(props: {
  method: "GET" | "POST";
  path: "/mcp" | "/sse";
  sessionId?: string;
  body?: unknown;
}): Promise<LateResponse> {
  const { method, path, sessionId, body } = props;
  const controller = new AbortController();
  const headers: Record<string, string> = {
    accept: "application/json, text/event-stream",
  };
  if (sessionId) {
    headers["mcp-session-id"] = sessionId;
  }
  if (body !== undefined) {
    headers["content-type"] = "application/json";
  }
  const res = await fetch(`${MCPX_BASE_URL}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: controller.signal,
  });
  const response = {
    status: res.status,
    retryAfter: res.headers.get("retry-after"),
    sessionIdHeader: res.headers.get("mcp-session-id"),
  };
  controller.abort();
  return response;
}

async function waitForNotificationStreamOpen(props: {
  harness: TestHarness;
  sessionId: string;
}): Promise<void> {
  const { harness, sessionId } = props;
  const deadline = Date.now() + 3000;
  while (
    harness.services.sessions.getSession(sessionId)?.liveness
      ?.notificationStream._type !== "open"
  ) {
    if (Date.now() > deadline) {
      throw new Error("Notification stream never opened");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("Downstream sessions once MCPX shutdown starts", () => {
  const holder: { harness?: TestHarness } = {};

  async function connect(): Promise<{
    harness: TestHarness;
    sessionId: string;
  }> {
    const harness = getTestHarness({ targetServers: [], catalogItems: [] });
    holder.harness = harness;
    await harness.initialize("StreamableHTTP");
    const transport = harness.client.transport as StreamableHTTPClientTransport;
    const sessionId = transport.sessionId;
    if (!sessionId) {
      throw new Error("End-client has no session id");
    }
    // Wait until MCPX accepted the client's GET, so none is in flight to take the test's hub-load hold.
    await waitForNotificationStreamOpen({ harness, sessionId });
    return { harness, sessionId };
  }

  // Connect, drop the client, shut MCPX's services down with the HTTP server
  // still listening: the state a late request meets on a pod going away.
  async function connectThenShutDown(): Promise<{
    harness: TestHarness;
    sessionId: string;
    storesBefore: number;
  }> {
    const { harness, sessionId } = await connect();
    await harness.client.close();
    await harness.services.shutdown();
    return {
      harness,
      sessionId,
      storesBefore:
        harness.mockHubServer.getDownstreamSessionStoreCount(sessionId),
    };
  }

  afterEach(async () => {
    await holder.harness?.shutdown();
    holder.harness = undefined;
  });

  it("refuses a late GET restore after shutdown", async () => {
    const { harness, sessionId, storesBefore } = await connectThenShutDown();

    const res = await sendLate({ method: "GET", path: "/mcp", sessionId });

    expect(res.status).toBe(503);
    expect(res.retryAfter).toBe("5");
    expect(harness.services.sessions.getSession(sessionId)).toBeUndefined();
    expect(
      harness.mockHubServer.getDownstreamSessionStoreCount(sessionId),
    ).toBe(storesBefore);
  });

  it("refuses a late POST restore after shutdown", async () => {
    const { harness, sessionId, storesBefore } = await connectThenShutDown();

    const res = await sendLate({
      method: "POST",
      path: "/mcp",
      sessionId,
      body: TOOLS_LIST_BODY,
    });

    expect(res.status).toBe(503);
    expect(res.retryAfter).toBe("5");
    expect(harness.services.sessions.getSession(sessionId)).toBeUndefined();
    expect(
      harness.mockHubServer.getDownstreamSessionStoreCount(sessionId),
    ).toBe(storesBefore);
  });

  it("refuses a reinitialize", async () => {
    const { harness, sessionId } = await connectThenShutDown();

    const res = await sendLate({
      method: "POST",
      path: "/mcp",
      sessionId,
      body: INITIALIZE_BODY,
    });

    expect(res.status).toBe(503);
    expect(harness.services.sessions.getSession(sessionId)).toBeUndefined();
  });

  it("refuses a new session", async () => {
    await connectThenShutDown();

    const res = await sendLate({
      method: "POST",
      path: "/mcp",
      body: INITIALIZE_BODY,
    });

    expect(res.status).toBe(503);
    expect(res.sessionIdHeader).toBeNull();
  });

  it("refuses an SSE connect", async () => {
    await connectThenShutDown();

    const res = await sendLate({ method: "GET", path: "/sse" });

    expect(res.status).toBe(503);
  });

  it("refuses a restore that was in flight when shutdown started", async () => {
    const { harness, sessionId } = await connect();
    await harness.client.close();
    // Shutdown's own close keeps the hub record, so the late GET restores
    // from it, and the flag is still on when the GET passes the route check.
    await harness.services.sessions.closeSession(
      sessionId,
      CloseSessionReason.Shutdown,
    );
    const load = harness.mockHubServer.holdNextDownstreamSessionLoad();

    const pending = sendLate({ method: "GET", path: "/mcp", sessionId });
    await load.entered;
    harness.services.sessions.stopAcceptingSessions();
    load.release();
    const res = await pending;

    expect(res.status).toBe(503);
    expect(harness.services.sessions.getSession(sessionId)).toBeUndefined();
  });

  it("refuses a reinitialize that was in flight when shutdown started", async () => {
    const { harness, sessionId } = await connect();
    await harness.client.close();
    await harness.services.sessions.closeSession(
      sessionId,
      CloseSessionReason.Shutdown,
    );
    const load = harness.mockHubServer.holdNextDownstreamSessionLoad();

    const pending = sendLate({
      method: "POST",
      path: "/mcp",
      sessionId,
      body: INITIALIZE_BODY,
    });
    await load.entered;
    harness.services.sessions.stopAcceptingSessions();
    load.release();
    const res = await pending;

    expect(res.status).toBe(503);
    expect(res.retryAfter).toBe("5");
    expect(harness.services.sessions.getSession(sessionId)).toBeUndefined();
  });

  it("serves a live session after refusal starts", async () => {
    const { harness } = await connect();
    harness.services.sessions.stopAcceptingSessions();

    await expect(harness.client.listTools()).resolves.toBeDefined();
  });
});
