import {
  auditLogBatchPayloadSchema,
  listAuditLogsAckSchema,
  listAuditLogsPayloadSchema,
} from "./audit-log.js";

describe("auditLogBatchPayloadSchema", () => {
  it("accepts a batch and parses the timestamp to a Date", () => {
    const parsed = auditLogBatchPayloadSchema.parse({
      events: [
        {
          eventType: "target_server_added",
          timestamp: "2026-12-02T10:00:00.000Z",
          payload: { name: "slack" },
        },
      ],
    });
    expect(parsed.events[0]?.timestamp).toEqual(
      new Date("2026-12-02T10:00:00.000Z"),
    );
  });

  it("strips a createdAt the sender includes, since the database sets it", () => {
    const parsed = auditLogBatchPayloadSchema.parse({
      events: [
        {
          eventType: "target_server_added",
          timestamp: "2026-12-02T10:00:00.000Z",
          createdAt: "2026-12-02T10:00:01.000Z",
          payload: { name: "slack" },
        },
      ],
    });
    expect(parsed.events[0]).not.toHaveProperty("createdAt");
  });

  it("rejects a batch with one event whose payload does not match its type", () => {
    const result = auditLogBatchPayloadSchema.safeParse({
      events: [
        {
          eventType: "tool_used",
          timestamp: "2026-12-02T10:00:00.000Z",
          payload: { name: "x" },
        },
      ],
    });
    expect(result.success).toBe(false);
  });
});

describe("listAuditLogsPayloadSchema", () => {
  it.each([{ limit: 500 }, { limit: 1, eventTypes: ["tool_used"] }])(
    "accepts %j",
    (payload) => {
      expect(listAuditLogsPayloadSchema.safeParse(payload).success).toBe(true);
    },
  );

  it.each([
    { limit: 0 },
    { limit: 501 },
    { limit: "10" },
    { limit: 10, eventTypes: [] },
  ])("rejects %j", (payload) => {
    expect(listAuditLogsPayloadSchema.safeParse(payload).success).toBe(false);
  });
});

describe("listAuditLogsAckSchema", () => {
  it.each([
    { success: true, events: [] },
    { success: false, error: "x", errorCode: "internal_error" },
  ])("accepts %j", (ack) => {
    expect(listAuditLogsAckSchema.safeParse(ack).success).toBe(true);
  });
});
