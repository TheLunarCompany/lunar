import { afterEach, beforeEach, describe, it } from "@jest/globals";
import { withAsyncPolling } from "@aigw/core/time";
import fs from "fs";
import path from "path";
import { env, resetEnv } from "../src/env.js";
import {
  deleteAllAuditLogFiles,
  getTestHarness,
  MCPX_BASE_URL,
} from "./utils.js";

describe("Audit Log Service over", () => {
  let testHarness: ReturnType<typeof getTestHarness>;

  const originalEnv = { ...process.env };

  beforeEach(async () => {
    process.env = { ...originalEnv };
    process.env["AUDIT_LOG_FLUSH_INTERVAL_IN_SEC"] = "1";
    // Personal mode: without an instance key MCPX keeps its audit log on disk.
    delete process.env["INSTANCE_KEY"];
    resetEnv();
    await deleteAllAuditLogFiles();
    testHarness = getTestHarness();
    await testHarness.initialize();
  });

  afterEach(async () => {
    process.env = { ...originalEnv };
    resetEnv();
    await deleteAllAuditLogFiles();
    await testHarness.shutdown();
  });

  it("should persist events to file", async () => {
    await testHarness.client.callTool({
      name: "echo-service__echo",
      arguments: { message: "The sound of silence?" },
    });

    // poll for 10 seconds
    const auditFile = await withAsyncPolling({
      maxAttempts: 200,
      sleepTimeMs: 50,
      getValue: async () => await findLatestAuditLogFile(),
      found: (fileContent): fileContent is string => Boolean(fileContent),
    });

    console.log("Audit file content:", auditFile);
    expect(auditFile).toBeDefined();
    const events = auditFile
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));

    const toolUsedEvent = events.find((e) => e.eventType === "tool_used");
    expect(toolUsedEvent).toBeDefined();
    expect(toolUsedEvent.payload).toMatchSnapshot();
  });

  it("GET /audit-logs reads the file in personal mode", async () => {
    await testHarness.client.callTool({
      name: "echo-service__echo",
      arguments: { message: "hello" },
    });
    await withAsyncPolling({
      maxAttempts: 200,
      sleepTimeMs: 50,
      getValue: async () => await findLatestAuditLogFile(),
      found: (fileContent): fileContent is string => Boolean(fileContent),
    });

    const response = await fetch(
      `${MCPX_BASE_URL}/audit-logs?eventType=tool_used`,
    );

    expect(response.status).toBe(200);
    const { events } = (await response.json()) as {
      events: { payload: { toolName: string } }[];
    };
    expect(events[0]?.payload.toolName).toBe("echo");
  });
});

async function findLatestAuditLogFile(): Promise<string | null> {
  try {
    const files = await fs.promises.readdir(env.AUDIT_LOG_DIR);
    if (files.length === 0) {
      return null;
    }

    const fileStats = await Promise.all(
      files.map(async (file) => {
        const filePath = path.join(env.AUDIT_LOG_DIR, file);
        const stats = await fs.promises.stat(filePath);
        return { file, time: stats.mtime };
      }),
    );

    // Find the latest file
    const latest = fileStats.reduce((a, b) => (a.time > b.time ? a : b));

    // Read and return its content
    const content = await fs.promises.readFile(
      path.join(env.AUDIT_LOG_DIR, latest.file),
      "utf-8",
    );
    console.log("Latest file read successfully:", path.basename(latest.file));
    return content;
  } catch (err) {
    console.error("Error finding latest file:", err);
    return null;
  }
}
