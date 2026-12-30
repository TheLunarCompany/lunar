import { Clock } from "@aigw/core/time";
import { env } from "../../env.js";
import { AuditLog, AuditLogEvent } from "../../model/audit-log-type.js";
import {
  AuditLogPersistence,
  AuditLogReadOptions,
} from "./audit-log-persistence.js";
import { matchesEventTypeFilter } from "./audit-log-filter.js";
import { TelemetryLogger } from "@aigw/core/logging";

type AuditLogSend = (events: AuditLog[]) => Promise<"requeue" | void>;

export class AuditLogService {
  private buffer: AuditLog[] = [];
  private flushIntervalMs: number;
  private flushTimer: NodeJS.Timeout | null = null;
  private flushChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly clock: Clock,
    private readonly logger: TelemetryLogger,
    private readonly persistence: AuditLogPersistence,
    flushIntervalMs?: number,
  ) {
    this.flushIntervalMs =
      flushIntervalMs ?? env.AUDIT_LOG_FLUSH_INTERVAL_IN_SEC * 1000;
  }

  async initialize(): Promise<void> {
    await this.persistence.initialize();
    this.startFlushTimer();
  }

  // Flushes run one at a time, so shutdown's final flush waits for one the timer already started.
  private flush(send: AuditLogSend): Promise<void> {
    const flushed = this.flushChain.then(() => this.persistBuffer(send));
    this.flushChain = flushed.catch(() => undefined);
    return flushed;
  }

  private flushPlain(): Promise<void> {
    return this.flush((events) => this.persistence.persist(events));
  }

  // Waits for the store to confirm; for the last send before the process exits.
  flushFinal(): Promise<void> {
    return this.flush((events) => this.persistence.persistFinal(events));
  }

  private async persistBuffer(send: AuditLogSend): Promise<void> {
    // Check if buffer has events to flush
    if (this.buffer.length === 0) {
      return;
    }

    // Get all events from buffer while preserving order
    const eventsToFlush = [...this.buffer];

    // Clear the buffer
    this.buffer = [];

    try {
      const outcome = await send(eventsToFlush);
      // Handed back: keep them ahead of anything logged since, for the next flush.
      if (outcome === "requeue")
        this.buffer = [...eventsToFlush, ...this.buffer];
    } catch (error) {
      this.logger.error("Error during audit log persistence", { error });
      throw error;
    }
  }

  public async read({
    eventTypes,
    limit,
  }: AuditLogReadOptions): Promise<AuditLog[]> {
    // Buffered events haven't been flushed to disk yet, so they're newer than
    // anything persistence.read can return. Drain them first newest-first, then
    // fill the remaining limit from disk.
    const bufferedNewestFirst: AuditLog[] = [];
    for (let i = this.buffer.length - 1; i >= 0; i--) {
      const event = this.buffer[i];
      if (!event) continue;
      if (!matchesEventTypeFilter(event, eventTypes)) continue;
      bufferedNewestFirst.push(event);
      if (bufferedNewestFirst.length >= limit) break;
    }

    if (bufferedNewestFirst.length >= limit) {
      return bufferedNewestFirst;
    }

    const persisted = await this.persistence.read({
      eventTypes,
      limit: limit - bufferedNewestFirst.length,
    });

    return [...bufferedNewestFirst, ...persisted];
  }

  public log(event: AuditLogEvent): void {
    // Create new audit log event
    const log: AuditLog = {
      timestamp: this.clock.now(),
      createdAt: undefined,
      ...event,
    };
    if (env.ENABLE_AUDIT_LOG) {
      this.buffer.push(log);
    }
  }

  private startFlushTimer(): void {
    // Clear any existing timer
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
    }

    // Start new timer that calls flush every flushIntervalMs
    this.flushTimer = setInterval(async () => {
      try {
        await this.flushPlain();
      } catch (error) {
        this.logger.warn("Error during periodic audit log flush", { error });
      }
    }, this.flushIntervalMs);

    // Call .unref() to prevent the timer from keeping the process alive
    this.flushTimer.unref();
  }

  async shutdown(): Promise<void> {
    this.logger.info("Shutting down AuditLogService...");

    // Clear the timer
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }

    // Final flush on shutdown
    await this.flushPlain();
    this.logger.info("AuditLogService shutdown complete");
  }
}
