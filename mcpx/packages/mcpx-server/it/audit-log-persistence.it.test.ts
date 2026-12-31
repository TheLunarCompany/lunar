import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import { noOpLogger } from "@aigw/core/logging";
import { systemClock } from "@aigw/core/time";
import fs from "fs";
import os from "os";
import path from "path";
import { resetEnv } from "../src/env.js";
import { FileAuditLogPersistence } from "../src/services/audit-log/audit-log-persistence.js";
import { AuditLogService } from "../src/services/audit-log/audit-log-service.js";

describe("AuditLogService with FileAuditLogPersistence (integration)", () => {
  let tmpDir: string;
  let service: AuditLogService;

  beforeEach(() => {
    process.env["VERSION"] = "test-version";
    process.env["INSTANCE_ID"] = "test-instance";
    resetEnv();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-log-it-"));
    const persistence = new FileAuditLogPersistence(
      tmpDir,
      24,
      systemClock,
      noOpLogger,
    );
    service = new AuditLogService(systemClock, noOpLogger, persistence, 60_000);
  });

  afterEach(async () => {
    await service.shutdown().catch(() => {});
    delete process.env["VERSION"];
    delete process.env["INSTANCE_ID"];
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("round-trips events through disk and parses them via the shared schema", async () => {
    service.log({
      eventType: "target_server_added",
      payload: { name: "slack" },
    });
    service.log({
      eventType: "agent_permission_updated",
      payload: {
        name: "dev",
        identityType: "consumers",
        addedServers: ["github"],
        removedServers: [],
      },
    });
    service.log({
      eventType: "catalog_updated",
      payload: {
        addedServers: ["jira"],
        removedServers: [],
        displayNameChanges: [],
        approvedToolsChanges: [
          {
            serverName: "github",
            addedTools: ["create_issue"],
            removedTools: [],
          },
        ],
        approvedPromptsChanges: [
          {
            serverName: "github",
            addedPrompts: ["summarize"],
            removedPrompts: [],
          },
        ],
      },
    });

    // Force flush to disk
    await service.shutdown();

    // Re-create service to read off disk (buffer is empty)
    const persistence = new FileAuditLogPersistence(
      tmpDir,
      24,
      systemClock,
      noOpLogger,
    );
    service = new AuditLogService(systemClock, noOpLogger, persistence, 60_000);

    const events = await service.read({ limit: 10 });
    expect(events).toHaveLength(3);

    // Newest first
    expect(events[0]?.eventType).toBe("catalog_updated");
    expect(events[1]?.eventType).toBe("agent_permission_updated");
    expect(events[2]?.eventType).toBe("target_server_added");

    // Timestamps round-tripped as Date (via z.coerce.date)
    for (const event of events) {
      expect(event.timestamp).toBeInstanceOf(Date);
    }
  });

  it("filters by eventTypes when reading off disk", async () => {
    service.log({
      eventType: "tool_used",
      payload: { toolName: "t", targetServerName: "s", argNames: [] },
    });
    service.log({
      eventType: "target_server_added",
      payload: { name: "slack" },
    });
    await service.shutdown();

    const persistence = new FileAuditLogPersistence(
      tmpDir,
      24,
      systemClock,
      noOpLogger,
    );
    service = new AuditLogService(systemClock, noOpLogger, persistence, 60_000);

    const events = await service.read({
      eventTypes: new Set(["target_server_added"]),
      limit: 10,
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.eventType).toBe("target_server_added");
  });

  it("creates a missing audit log directory on initialize", async () => {
    const nestedDir = path.join(tmpDir, "nested", "audit-logs");
    const persistence = new FileAuditLogPersistence(
      nestedDir,
      24,
      systemClock,
      noOpLogger,
    );

    await persistence.initialize();

    expect(fs.statSync(nestedDir).isDirectory()).toBe(true);
  });

  it("returns valid lines around unreadable ones", async () => {
    const lines = [
      {
        eventType: "target_server_added",
        timestamp: "2026-12-01T10:00:00.000Z",
        payload: { name: "old" },
      },
      {
        eventType: "tool_used",
        timestamp: "2026-12-01T10:01:00.000Z",
        payload: { toolName: "t", targetServerName: "s", args: { k: "v" } },
      },
    ].map((line) => JSON.stringify(line));
    lines.push("not json");
    lines.push(
      JSON.stringify({
        eventType: "target_server_removed",
        timestamp: "2026-12-01T10:03:00.000Z",
        payload: { name: "new" },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, "audit-2026-12-01T10.jsonl"),
      lines.join("\n") + "\n",
    );
    const persistence = new FileAuditLogPersistence(
      tmpDir,
      24,
      systemClock,
      noOpLogger,
    );

    const events = await persistence.read({ limit: 10 });

    expect(events.map((e) => e.eventType)).toEqual([
      "target_server_removed",
      "tool_used",
      "target_server_added",
    ]);
  });

  it("reads a line written before argNames with no names and no values", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "audit-2026-12-01T10.jsonl"),
      JSON.stringify({
        eventType: "tool_used",
        timestamp: "2026-12-01T10:01:00.000Z",
        payload: { toolName: "t", targetServerName: "s", args: { k: "v" } },
      }) + "\n",
    );
    const persistence = new FileAuditLogPersistence(
      tmpDir,
      24,
      systemClock,
      noOpLogger,
    );

    const events = await persistence.read({ limit: 10 });

    expect(events.map((e) => e.payload)).toEqual([
      { toolName: "t", targetServerName: "s", argNames: [] },
    ]);
  });
});
