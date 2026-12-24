import { chunk } from "@aigw/core/data";
import { loggableError } from "@aigw/core/logging";
import {
  recordedAuditLogEventSchema,
  type RecordedAuditLogEvent,
} from "@mcpx/shared-model";
import {
  auditLogBatchAckSchema,
  listAuditLogsAckSchema,
  WEBAPP_BOUND_EVENTS,
  wrapInEnvelope,
  type AuditLogBatchPayload,
  type EnvelopedMessage,
  type ListAuditLogsPayload,
} from "@mcpx/webapp-protocol/messages";
import { Logger } from "winston";
import { AuditLog } from "../../model/audit-log-type.js";
import { HubSocketAdapter } from "../saved-setups-client.js";
import { sendFinalAcked } from "../final-acked-send.js";
import {
  AuditLogPersistence,
  AuditLogReadOptions,
} from "./audit-log-persistence.js";

// Keeps one emit well under the hub's per-message limit, which would otherwise drop the socket.
export const AUDIT_LOG_BATCH_MAX_EVENTS = 500;

export interface AuditLogHubSocket extends HubSocketAdapter {
  emit(
    event: typeof WEBAPP_BOUND_EVENTS.AUDIT_LOG_BATCH,
    envelope: EnvelopedMessage<AuditLogBatchPayload>,
  ): void;
}

// Enterprise audit log: the hub stores it in Postgres, so it survives a pod replacement.
export class HubAuditLogPersistence implements AuditLogPersistence {
  private readonly getSocket: () => AuditLogHubSocket | null;
  private readonly waitForSocket: (params: {
    timeoutMs: number;
  }) => Promise<AuditLogHubSocket | null>;
  private readonly logger: Logger;

  constructor(params: {
    getSocket: () => AuditLogHubSocket | null;
    // The final acked flush waits for an authenticated Hub, within its ack budget.
    waitForSocket: (params: {
      timeoutMs: number;
    }) => Promise<AuditLogHubSocket | null>;
    logger: Logger;
  }) {
    this.getSocket = params.getSocket;
    this.waitForSocket = params.waitForSocket;
    this.logger = params.logger.child({
      component: "HubAuditLogPersistence",
    });
  }

  async initialize(): Promise<void> {}

  async persist(events: AuditLog[]): Promise<void> {
    if (events.length === 0) return;
    const socket = this.getSocket();
    if (!socket) {
      this.logger.warn("Not connected to Hub, dropping audit log batch", {
        eventCount: events.length,
      });
      return;
    }
    const batches = chunk(this.validEvents(events), AUDIT_LOG_BATCH_MAX_EVENTS);
    for (const batch of batches) {
      const payload: AuditLogBatchPayload = { events: batch };
      socket.emit(
        WEBAPP_BOUND_EVENTS.AUDIT_LOG_BATCH,
        wrapInEnvelope({ payload }),
      );
    }
  }

  // Waits for the Hub, then sends every chunk together, all within one ack budget.
  async persistFinal(events: AuditLog[]): Promise<"requeue" | void> {
    const batches = chunk(this.validEvents(events), AUDIT_LOG_BATCH_MAX_EVENTS);
    if (batches.length === 0) return;
    return sendFinalAcked({
      what: "audit log batch",
      eventCount: batches.flat().length,
      logger: this.logger,
      waitForSocket: this.waitForSocket,
      send: ({ socket, timeoutMs }) =>
        this.sendAcked({ socket, batches, timeoutMs }),
    });
  }

  // Chunks go out together so one slow ack costs one timeout; resolves to the events not acked.
  private async sendAcked(params: {
    socket: AuditLogHubSocket;
    batches: RecordedAuditLogEvent[][];
    timeoutMs: number;
  }): Promise<number> {
    const { socket, batches, timeoutMs } = params;
    const results = await Promise.allSettled(
      batches.map(async (batch) => {
        const payload: AuditLogBatchPayload = { events: batch };
        const ack = await socket.emitWithAck(
          WEBAPP_BOUND_EVENTS.AUDIT_LOG_BATCH,
          wrapInEnvelope({ payload }),
          { timeoutMs },
        );
        const parsed = auditLogBatchAckSchema.safeParse(ack);
        if (!parsed.success || !parsed.data.success) {
          throw new Error("Hub did not ack audit log batch");
        }
      }),
    );
    return results.reduce(
      (sum, result, i) =>
        result.status === "rejected" ? sum + (batches[i]?.length ?? 0) : sum,
      0,
    );
  }

  async read({ eventTypes, limit }: AuditLogReadOptions): Promise<AuditLog[]> {
    const socket = this.getSocket();
    if (!socket) {
      throw new Error("Not connected to Hub");
    }
    const payload: ListAuditLogsPayload = {
      eventTypes: eventTypes?.size ? [...eventTypes] : undefined,
      limit,
    };
    const ack = await socket.emitWithAck(
      WEBAPP_BOUND_EVENTS.LIST_AUDIT_LOGS,
      wrapInEnvelope({ payload }),
    );
    const parsed = listAuditLogsAckSchema.safeParse(ack);
    if (!parsed.success) {
      this.logger.error("Invalid list-audit-logs ack from Hub", {
        error: loggableError(parsed.error),
      });
      throw new Error("Invalid response from Hub");
    }
    if (!parsed.data.success) {
      throw new Error(`Hub failed to list audit logs: ${parsed.data.error}`);
    }
    return parsed.data.events;
  }

  // The hub refuses a whole batch for one bad event, so bad events are dropped here instead.
  private validEvents(events: AuditLog[]): RecordedAuditLogEvent[] {
    const valid: RecordedAuditLogEvent[] = [];
    for (const { createdAt: _createdAt, ...event } of events) {
      const parsed = recordedAuditLogEventSchema.safeParse(event);
      if (parsed.success) valid.push(parsed.data);
    }
    const dropped = events.length - valid.length;
    if (dropped > 0) {
      this.logger.warn("Dropping invalid audit log events", { dropped });
    }
    return valid;
  }
}
