import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { withAsyncPolling } from "@aigw/core/time";
import fs from "fs";
import { env, resetEnv } from "../src/env.js";
import {
  deleteAllAuditLogFiles,
  getTestHarness,
  MCPX_BASE_URL,
} from "./utils.js";

interface BatchEnvelope {
  payload: {
    events: { eventType: string; payload: Record<string, unknown> }[];
  };
}

jest.setTimeout(20_000);

// ITs run as enterprise (.it.env sets INSTANCE_KEY), so the audit log goes to the hub.
describe("Audit log through the hub", () => {
  let testHarness: ReturnType<typeof getTestHarness>;
  const originalEnv = { ...process.env };

  beforeEach(async () => {
    process.env = { ...originalEnv };
    process.env["AUDIT_LOG_FLUSH_INTERVAL_IN_SEC"] = "1";
    resetEnv();
    await deleteAllAuditLogFiles();
    testHarness = getTestHarness();
    await testHarness.initialize();
  });

  afterEach(async () => {
    process.env = { ...originalEnv };
    resetEnv();
    await testHarness.shutdown();
  });

  async function callEchoAndWaitForBatch(
    args: Record<string, unknown>,
  ): Promise<BatchEnvelope> {
    await testHarness.client.callTool({
      name: "echo-service__echo",
      arguments: args,
    });
    // Other batches (e.g. the startup catalog_updated) may arrive first; wait for the tool call's.
    return await withAsyncPolling({
      maxAttempts: 200,
      sleepTimeMs: 50,
      getValue: async () =>
        (
          testHarness.mockHubServer.getAuditLogBatches() as BatchEnvelope[]
        ).find((b) =>
          b.payload.events.some((e) => e.eventType === "tool_used"),
        ),
      found: (b): b is BatchEnvelope => b !== undefined,
    });
  }

  it("sends declared argument names to the hub, never values", async () => {
    const batch = await callEchoAndWaitForBatch({
      message: "secret text",
      "jane@acme.com": "x",
    });

    const toolUsed = batch.payload.events.find(
      (e) => e.eventType === "tool_used",
    );
    expect(toolUsed?.payload["argNames"]).toEqual(["message"]);
    expect(JSON.stringify(batch)).not.toContain("secret text");
    expect(JSON.stringify(batch)).not.toContain("jane@acme.com");
  });

  it("GET /audit-logs returns the hub's answer", async () => {
    // Once the batch is out, MCPX's buffer is empty, so the answer can only come from the hub.
    await callEchoAndWaitForBatch({ message: "hello" });

    const response = await fetch(
      `${MCPX_BASE_URL}/audit-logs?eventType=tool_used`,
    );

    expect(response.status).toBe(200);
    const { events } = (await response.json()) as {
      events: { payload: { toolName: string; argNames: string[] } }[];
    };
    expect(events[0]?.payload).toMatchObject({
      toolName: "echo",
      argNames: ["message"],
    });
  });

  it("writes no audit file in enterprise", async () => {
    await callEchoAndWaitForBatch({ message: "hello" });

    const files = await fs.promises.readdir(env.AUDIT_LOG_DIR).catch(() => []);
    expect(files.filter((f) => f.startsWith("audit-"))).toEqual([]);
  });

  it("GET /audit-logs fails when the hub refuses", async () => {
    await callEchoAndWaitForBatch({ message: "hello" });
    testHarness.mockHubServer.failListAuditLogs("boom");

    const response = await fetch(`${MCPX_BASE_URL}/audit-logs`);

    expect(response.status).toBe(500);
  });

  it("GET /audit-logs fails with no hub socket", async () => {
    await testHarness.mockHubServer.close();
    await withAsyncPolling({
      maxAttempts: 200,
      sleepTimeMs: 50,
      getValue: async () => testHarness.services.hubService.status.status,
      found: (status): status is "unauthenticated" =>
        status !== "authenticated",
    });

    const response = await fetch(`${MCPX_BASE_URL}/audit-logs`);

    expect(response.status).toBe(500);
  });
});

describe("Audit log through the hub on shutdown", () => {
  let testHarness: ReturnType<typeof getTestHarness>;
  let shutDown = false;
  const originalEnv = { ...process.env };

  beforeEach(async () => {
    process.env = { ...originalEnv };
    // A flush interval no test reaches, so only the shutdown flush can send the batch.
    process.env["AUDIT_LOG_FLUSH_INTERVAL_IN_SEC"] = "3600";
    resetEnv();
    shutDown = false;
    testHarness = getTestHarness();
    await testHarness.initialize();
  });

  afterEach(async () => {
    process.env = { ...originalEnv };
    resetEnv();
    if (!shutDown) {
      await testHarness.shutdown();
    }
  });

  it("sends buffered events to the hub before disconnecting", async () => {
    await testHarness.client.callTool({
      name: "echo-service__echo",
      arguments: { message: "bye" },
    });
    expect(testHarness.mockHubServer.getAuditLogBatches()).toEqual([]);

    shutDown = true;
    await testHarness.shutdown();

    const eventTypes = (
      testHarness.mockHubServer.getAuditLogBatches() as BatchEnvelope[]
    ).flatMap((b) => b.payload.events.map((e) => e.eventType));
    expect(eventTypes).toContain("tool_used");
  });
});
