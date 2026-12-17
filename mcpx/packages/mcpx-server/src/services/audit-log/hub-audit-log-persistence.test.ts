import { describe, expect, it } from "@jest/globals";
import { noOpLogger } from "@aigw/core/logging";
import {
  WEBAPP_BOUND_EVENTS,
  type AuditLogBatchPayload,
  type EnvelopedMessage,
} from "@mcpx/webapp-protocol/messages";
import { AuditLog } from "../../model/audit-log-type.js";
import {
  AuditLogHubSocket,
  HubAuditLogPersistence,
} from "./hub-audit-log-persistence.js";

interface Sent {
  event: string;
  envelope: { payload: Record<string, unknown> };
}

// Records what MCPX sends and answers every ask with the scripted ack.
class FakeHubSocket implements AuditLogHubSocket {
  readonly emitted: Sent[] = [];
  readonly asked: Sent[] = [];
  constructor(private readonly ack: unknown = { success: true, events: [] }) {}

  emit(
    event: typeof WEBAPP_BOUND_EVENTS.AUDIT_LOG_BATCH,
    envelope: EnvelopedMessage<AuditLogBatchPayload>,
  ): void {
    this.emitted.push({ event, envelope });
  }

  async emitWithAck(event: string, envelope: unknown): Promise<unknown> {
    this.asked.push({ event, envelope: envelope as Sent["envelope"] });
    return this.ack;
  }
}

function serverAdded(name: string): AuditLog {
  return {
    eventType: "target_server_added",
    timestamp: new Date("2026-12-09T10:00:00.000Z"),
    payload: { name },
  };
}

function persistenceWith(
  socket: AuditLogHubSocket | null,
): HubAuditLogPersistence {
  return new HubAuditLogPersistence({
    getSocket: () => socket,
    logger: noOpLogger,
  });
}

function batchSizes(socket: FakeHubSocket): number[] {
  return socket.emitted.map(
    ({ envelope }) => (envelope.payload["events"] as unknown[]).length,
  );
}

describe("HubAuditLogPersistence.persist", () => {
  it("splits a flush into emits of at most 500", async () => {
    const socket = new FakeHubSocket();
    const events = Array.from({ length: 1_201 }, (_, i) =>
      serverAdded(`s${i}`),
    );

    await persistenceWith(socket).persist(events);

    expect(socket.emitted.map(({ event }) => event)).toEqual([
      "audit-log-batch",
      "audit-log-batch",
      "audit-log-batch",
    ]);
    expect(batchSizes(socket)).toEqual([500, 500, 201]);
  });

  it("sends events without createdAt", async () => {
    const socket = new FakeHubSocket();

    await persistenceWith(socket).persist([
      { ...serverAdded("slack"), createdAt: new Date() },
    ]);

    const [sent] = socket.emitted[0]!.envelope.payload["events"] as object[];
    expect(sent).toMatchObject({ payload: { name: "slack" } });
    expect(sent).not.toHaveProperty("createdAt");
  });

  it("drops only invalid events", async () => {
    const socket = new FakeHubSocket();
    const invalid = {
      eventType: "tool_used",
      payload: {},
    } as unknown as AuditLog;

    await persistenceWith(socket).persist([serverAdded("slack"), invalid]);

    expect(batchSizes(socket)).toEqual([1]);
  });

  it("drops the batch without throwing when there is no socket", async () => {
    await expect(
      persistenceWith(null).persist([serverAdded("slack")]),
    ).resolves.toBeUndefined();
  });
});

describe("HubAuditLogPersistence.read", () => {
  const entry = {
    eventType: "target_server_added",
    timestamp: "2026-12-09T10:00:00.000Z",
    createdAt: "2026-12-09T10:00:01.000Z",
    payload: { name: "slack" },
  };

  it("reads the hub's events", async () => {
    const socket = new FakeHubSocket({ success: true, events: [entry] });

    const events = await persistenceWith(socket).read({ limit: 10 });

    expect(events).toEqual([
      {
        eventType: "target_server_added",
        timestamp: new Date(entry.timestamp),
        createdAt: new Date(entry.createdAt),
        payload: { name: "slack" },
      },
    ]);
    expect(socket.asked).toEqual([
      {
        event: "list-audit-logs",
        envelope: expect.objectContaining({ payload: { limit: 10 } }),
      },
    ]);
  });

  it("sends the event types it filters on", async () => {
    const socket = new FakeHubSocket();

    await persistenceWith(socket).read({
      eventTypes: new Set(["tool_used"]),
      limit: 5,
    });

    expect(socket.asked[0]?.envelope.payload).toEqual({
      eventTypes: ["tool_used"],
      limit: 5,
    });
  });

  it.each([
    [
      "the hub refused",
      { success: false, error: "x", errorCode: "internal_error" },
    ],
    ["the ack is invalid", { nope: true }],
  ])("fails when %s", async (_case, ack) => {
    await expect(
      persistenceWith(new FakeHubSocket(ack)).read({ limit: 10 }),
    ).rejects.toThrow();
  });

  it("fails when there is no socket", async () => {
    await expect(persistenceWith(null).read({ limit: 10 })).rejects.toThrow();
  });
});
