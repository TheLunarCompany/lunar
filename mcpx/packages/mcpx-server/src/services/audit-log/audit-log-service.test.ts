import { describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import { AuditLogService } from "./audit-log-service.js";
import {
  AuditLogPersistence,
  AuditLogReadOptions,
} from "./audit-log-persistence.js";
import { AuditLog } from "../../model/audit-log-type.js";
import { ToolUsedPayload } from "../../model/audit-log-type.js";
import { matchesEventTypeFilter } from "./audit-log-filter.js";
import { systemClock } from "@aigw/core/time";
import { noOpLogger } from "@aigw/core/logging";
import { createLatch } from "@aigw/core/test";
import { resetEnv } from "../../env.js";

export class InMemoryAuditLogPersistence implements AuditLogPersistence {
  private events: AuditLog[] = [];

  async initialize(): Promise<void> {}

  readonly calls: ("persist" | "persistFinal")[] = [];
  private gate: Promise<void> | null = null;
  private handBack = { next: false };

  handBackNextPersist(): void {
    this.handBack.next = true;
  }

  holdPersists(): () => void {
    const latch = createLatch();
    this.gate = latch.promise;
    return latch.resolve;
  }

  async persist(events: AuditLog[]): Promise<void> {
    this.calls.push("persist");
    await this.gate;
    this.events.push(...events);
  }

  async persistFinal(events: AuditLog[]): Promise<"requeue" | void> {
    this.calls.push("persistFinal");
    await this.gate;
    if (this.handBack.next) {
      this.handBack.next = false;
      return "requeue";
    }
    this.events.push(...events);
  }

  async read({ eventTypes, limit }: AuditLogReadOptions): Promise<AuditLog[]> {
    const newestFirst = [...this.events].reverse();
    const filtered = newestFirst.filter((e) =>
      matchesEventTypeFilter(e, eventTypes),
    );
    return filtered.slice(0, limit);
  }

  getEvents(): AuditLog[] {
    return [...this.events];
  }

  clear(): void {
    this.events = [];
  }
}

describe("AuditLogService", () => {
  let auditLogService: AuditLogService;
  let persistence: InMemoryAuditLogPersistence;

  beforeEach(async () => {
    process.env["VERSION"] = "test-version";
    process.env["INSTANCE_ID"] = "test-instance";
    resetEnv();

    persistence = new InMemoryAuditLogPersistence();
    auditLogService = new AuditLogService(
      systemClock,
      noOpLogger,
      persistence,
      1000,
    );
    await auditLogService.initialize();
  });

  afterEach(() => {
    delete process.env["VERSION"];
    delete process.env["INSTANCE_ID"];
    persistence.clear();
  });

  describe("flushFinal", () => {
    it("waits for a running flush, then sends with persistFinal", async () => {
      const release = persistence.holdPersists();
      auditLogService.log({
        eventType: "target_server_added",
        payload: { name: "first" },
      });
      const running = auditLogService["flushPlain"]();
      await new Promise((resolve) => setImmediate(resolve));
      auditLogService.log({
        eventType: "target_server_added",
        payload: { name: "second" },
      });

      const final = auditLogService.flushFinal();
      await new Promise((resolve) => setImmediate(resolve));
      expect(persistence.calls).toEqual(["persist"]);

      release();
      await running;
      await final;

      expect(persistence.calls).toEqual(["persist", "persistFinal"]);
      expect(persistence.getEvents()).toHaveLength(2);
    });

    it("keeps events the persistence hands back for the next flush", async () => {
      persistence.handBackNextPersist();
      auditLogService.log({
        eventType: "target_server_added",
        payload: { name: "kept" },
      });

      await auditLogService.flushFinal();
      expect(persistence.getEvents()).toEqual([]);

      await auditLogService.flushFinal();
      expect(persistence.getEvents()).toHaveLength(1);
    });
  });

  describe("buffer operations", () => {
    it("buffers and flushes tool_used events", async () => {
      const payload: ToolUsedPayload = {
        toolName: "test_tool",
        targetServerName: "test_server",
        argNames: ["param1", "param2"],
        consumerTag: "test_consumer",
      };

      auditLogService.log({ eventType: "tool_used", payload });

      await new Promise((resolve) => setTimeout(resolve, 1100));

      const persistedEvents = persistence.getEvents();
      expect(persistedEvents).toHaveLength(1);
      expect(persistedEvents[0]?.payload).toEqual(payload);
    });

    it("buffers and flushes target_server_added events", async () => {
      auditLogService.log({
        eventType: "target_server_added",
        payload: { name: "slack" },
      });

      await new Promise((resolve) => setTimeout(resolve, 1100));

      const persistedEvents = persistence.getEvents();
      expect(persistedEvents).toHaveLength(1);
      expect(persistedEvents[0]?.payload).toEqual({ name: "slack" });
    });
  });

  describe("shutdown", () => {
    it("flushes pending events", async () => {
      auditLogService.log({
        eventType: "tool_used",
        payload: {
          toolName: "t",
          targetServerName: "s",
          argNames: [],
        },
      });
      auditLogService.log({
        eventType: "target_server_added",
        payload: { name: "slack" },
      });

      await auditLogService.shutdown();

      expect(persistence.getEvents()).toHaveLength(2);
    });

    it("rejects with the persistence error when the final flush fails", async () => {
      const persistError = new Error("disk full");
      const failingPersistence: AuditLogPersistence = {
        initialize: async () => {},
        persist: async () => {
          throw persistError;
        },
        persistFinal: async () => {},
        read: async () => [],
      };
      const failingService = new AuditLogService(
        systemClock,
        noOpLogger,
        failingPersistence,
        60_000,
      );
      failingService.log({
        eventType: "target_server_added",
        payload: { name: "slack" },
      });

      await expect(failingService.shutdown()).rejects.toBe(persistError);
    });

    it("waits for a flush the timer already started", async () => {
      const persistStarted = createLatch();
      const releasePersist = createLatch();
      const order: string[] = [];
      const blockingPersistence: AuditLogPersistence = {
        initialize: async () => {},
        persist: async () => {
          persistStarted.resolve();
          await releasePersist.promise;
          order.push("persisted");
        },
        persistFinal: async () => {},
        read: async () => [],
      };
      const service = new AuditLogService(
        systemClock,
        noOpLogger,
        blockingPersistence,
        10,
      );
      await service.initialize();
      service.log({
        eventType: "target_server_added",
        payload: { name: "slack" },
      });
      await persistStarted.promise;

      const shutdown = service.shutdown().then(() => {
        order.push("shutdown");
      });
      // A shutdown that skips the in-flight flush has resolved by now.
      await new Promise((resolve) => setImmediate(resolve));
      releasePersist.resolve();
      await shutdown;

      expect(order).toEqual(["persisted", "shutdown"]);
    });
  });

  describe("read", () => {
    it("returns newest events first, capped at limit", async () => {
      auditLogService.log({
        eventType: "target_server_added",
        payload: { name: "a" },
      });
      auditLogService.log({
        eventType: "target_server_added",
        payload: { name: "b" },
      });
      auditLogService.log({
        eventType: "target_server_added",
        payload: { name: "c" },
      });

      const events = await auditLogService.read({ limit: 2 });
      expect(events).toHaveLength(2);
      expect(events.map((e) => e.eventType)).toEqual([
        "target_server_added",
        "target_server_added",
      ]);
    });

    it("filters by eventTypes", async () => {
      auditLogService.log({
        eventType: "tool_used",
        payload: { toolName: "t", targetServerName: "s", argNames: [] },
      });
      auditLogService.log({
        eventType: "target_server_added",
        payload: { name: "a" },
      });

      const events = await auditLogService.read({
        eventTypes: new Set(["target_server_added"]),
        limit: 10,
      });
      expect(events).toHaveLength(1);
      expect(events[0]?.eventType).toBe("target_server_added");
    });

    it("merges buffered (unflushed) and persisted events newest-first", async () => {
      // Force one event into persistence
      auditLogService.log({
        eventType: "target_server_added",
        payload: { name: "older" },
      });
      await auditLogService.shutdown();

      // Recreate service so the older event lives only on disk
      auditLogService = new AuditLogService(
        systemClock,
        noOpLogger,
        persistence,
        60_000,
      );
      auditLogService.log({
        eventType: "target_server_added",
        payload: { name: "newer" },
      });

      const events = await auditLogService.read({ limit: 10 });
      expect(events).toHaveLength(2);
      expect((events[0]?.payload as { name: string }).name).toBe("newer");
      expect((events[1]?.payload as { name: string }).name).toBe("older");
    });
  });
});
