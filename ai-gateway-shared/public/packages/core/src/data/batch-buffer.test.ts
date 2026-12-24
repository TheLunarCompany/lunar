import { noOpLogger } from "../logging/logger.js";
import { createLatch } from "../test/latch.js";
import {
  createManualIntervalClock,
  ManualIntervalClock,
} from "../time/clock.js";
import { BatchBuffer, FlushSend } from "./batch-buffer.js";

interface MakeBufferResult<T> {
  buf: BatchBuffer<T>;
  clock: ManualIntervalClock;
}

function makeBuffer<T>(params: {
  flushIntervalMs?: number;
  maxBufferSize?: number;
  onFlush: FlushSend<T>;
}): MakeBufferResult<T> {
  const clock = createManualIntervalClock();
  const buf = new BatchBuffer<T>({
    name: "test",
    flushIntervalMs: params.flushIntervalMs ?? 10000,
    maxBufferSize: params.maxBufferSize ?? 10,
    logger: noOpLogger,
    clock,
    onFlush: params.onFlush,
  });
  return { buf, clock };
}

describe("BatchBuffer", () => {
  describe("add()", () => {
    it("accumulates items without flushing when under maxBufferSize", async () => {
      const flushed: number[][] = [];
      const { buf, clock: _clock } = makeBuffer<number>({
        maxBufferSize: 5,
        onFlush: async (items) => {
          flushed.push([...items]);
        },
      });

      buf.start();
      buf.add([1, 2, 3]);
      await Promise.resolve(); // drain microtask queue — clock was never ticked, so no interval flush either

      expect(flushed).toHaveLength(0);
      buf.stop();
    });

    it("flushes immediately when maxBufferSize is reached", async () => {
      const latch = createLatch();
      const flushed: number[][] = [];
      const { buf } = makeBuffer<number>({
        maxBufferSize: 3,
        onFlush: async (items) => {
          flushed.push([...items]);
          latch.resolve();
        },
      });

      buf.start();
      buf.add([1, 2, 3]);
      await latch.promise;
      buf.stop();

      expect(flushed).toHaveLength(1);
      expect(flushed[0]).toEqual([1, 2, 3]);
    });

    it("flushes immediately when items push buffer past maxBufferSize", async () => {
      const latch = createLatch();
      const flushed: number[][] = [];
      const { buf } = makeBuffer<number>({
        maxBufferSize: 3,
        onFlush: async (items) => {
          flushed.push([...items]);
          latch.resolve();
        },
      });

      buf.start();
      buf.add([1, 2]);
      buf.add([3, 4]);
      await latch.promise;
      buf.stop();

      expect(flushed).toHaveLength(1);
      expect(flushed[0]).toEqual([1, 2, 3, 4]);
    });
  });

  describe("interval flush via start()", () => {
    it("flushes on interval tick when items are pending", async () => {
      const latch = createLatch();
      const flushed: number[][] = [];
      const { buf, clock } = makeBuffer<number>({
        maxBufferSize: 10000, // deliberately large to avoid interference from size-based flushing
        onFlush: async (items) => {
          flushed.push([...items]);
          latch.resolve();
        },
      });

      buf.start();
      buf.add([10, 20]);
      clock.tick();

      await latch.promise;
      buf.stop();

      expect(flushed).toHaveLength(1);
      expect(flushed[0]).toEqual([10, 20]);
    });

    it("does not call onFlush when buffer is empty on interval tick", async () => {
      const flushed: number[][] = [];
      const { buf, clock } = makeBuffer<number>({
        maxBufferSize: 10000,
        onFlush: async (items) => {
          flushed.push([...items]);
        },
      });

      buf.start();
      clock.tick();
      await Promise.resolve();
      buf.stop();

      // no empty array - nothing flushed
      expect(flushed).toHaveLength(0);
    });
  });

  describe("shutdown()", () => {
    it("flushes remaining items and stops the interval", async () => {
      const flushed: number[][] = [];
      const { buf, clock } = makeBuffer<number>({
        maxBufferSize: 10000,
        onFlush: async (items) => {
          flushed.push([...items]);
        },
      });

      buf.start();
      buf.add([7, 8, 9]);

      await buf.shutdown();

      expect(flushed).toHaveLength(1);
      expect(flushed[0]).toEqual([7, 8, 9]);

      // Verify interval is stopped — ticking should not trigger another flush
      clock.tick();
      await Promise.resolve();

      expect(flushed).toHaveLength(1);
    });

    it("does not call onFlush when buffer is empty at shutdown", async () => {
      const flushed: number[][] = [];
      const { buf } = makeBuffer<number>({
        onFlush: async (items) => {
          flushed.push([...items]);
        },
      });

      buf.start();
      await buf.shutdown();

      expect(flushed).toHaveLength(0);
    });
  });

  describe("buffer swap prevents duplicate flush", () => {
    it("items added during an in-flight flush are not lost and appear in the next flush", async () => {
      const flushCalls: number[][] = [];
      const firstFlushLatch = createLatch();
      const { buf } = makeBuffer<number>({
        maxBufferSize: 2,
        onFlush: async (items) => {
          flushCalls.push([...items]);
          if (flushCalls.length === 1) {
            // At this point the buffer was already swapped — [3] hasn't been added yet
            // but even when it is (line below), it won't be in this flush's items
            expect(items).toEqual([1, 2]);
            await firstFlushLatch.promise; // simulate slow first flush
          }
        },
      });

      buf.start();
      buf.add([1, 2]); // triggers first flush — buffer swapped synchronously before onFlush awaits
      buf.add([3]); // arrives while first flush is still in-flight; goes into the new empty buffer

      firstFlushLatch.resolve(); // unblock first flush
      await Promise.resolve(); // let first flush complete

      await buf.shutdown(); // flushes remaining [3]

      expect(flushCalls[0]).toEqual([1, 2]);
      expect(flushCalls[1]).toEqual([3]);
    });
  });

  describe("concurrent flushes", () => {
    it("a held size flush does not block the next one from starting", async () => {
      const gate = createLatch();
      const calls: number[][] = [];
      const { buf } = makeBuffer<number>({
        maxBufferSize: 1,
        onFlush: async (items) => {
          calls.push([...items]);
          if (calls.length === 1) await gate.promise;
        },
      });

      buf.add([1]);
      buf.add([2]);
      await Promise.resolve();

      expect(calls).toEqual([[1], [2]]);
      gate.resolve();
      await buf.shutdown();
    });

    it("shutdown waits for a running flush as well as its own", async () => {
      const gate = createLatch();
      const calls: number[][] = [];
      const { buf } = makeBuffer<number>({
        maxBufferSize: 2,
        onFlush: async (items) => {
          if (items[0] === 1) await gate.promise;
          calls.push([...items]);
        },
      });

      buf.add([1, 2]);
      buf.add([3]);
      const state = { settled: false };
      const done = buf.shutdown().then(() => {
        state.settled = true;
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(state.settled).toBe(false);
      expect(calls).toEqual([[3]]);
      gate.resolve();
      await done;

      expect(calls).toEqual([[3], [1, 2]]);
    });
  });

  describe("flush failure handling", () => {
    it("drops a failed batch and continues with fresh items on the next flush", async () => {
      const flushed: number[][] = [];
      const failLatch = createLatch();
      const okLatch = createLatch();
      const state = { fail: true };
      const { buf } = makeBuffer<number>({
        maxBufferSize: 2,
        onFlush: async (items) => {
          if (state.fail) {
            failLatch.resolve();
            throw new Error("boom");
          }
          flushed.push([...items]);
          okLatch.resolve();
        },
      });

      buf.start();
      buf.add([1, 2]); // flush fails - batch dropped, not re-queued
      await failLatch.promise;

      state.fail = false;
      buf.add([3, 4]); // next flush carries only the fresh items
      await okLatch.promise;
      buf.stop();

      expect(flushed).toEqual([[3, 4]]);
    });

    it("shutdown resolves even when the final flush fails", async () => {
      const { buf } = makeBuffer<number>({
        onFlush: async () => {
          throw new Error("boom");
        },
      });

      buf.start();
      buf.add([1]);

      await expect(buf.shutdown()).resolves.toBeUndefined();
    });
  });

  describe("pendingCount", () => {
    it("counts buffered items, including ones a send handed back", async () => {
      const { buf } = makeBuffer<number>({ onFlush: async () => {} });
      expect(buf.pendingCount).toBe(0);

      buf.add([1, 2]);
      expect(buf.pendingCount).toBe(2);

      await buf.flushNow(async () => "requeue");
      expect(buf.pendingCount).toBe(2);
    });
  });

  describe("flushNow()", () => {
    it("sends the items a send hands back with the next flush", async () => {
      const calls: number[][] = [];
      const state = { handBack: true };
      const send: FlushSend<number> = async (items) => {
        calls.push([...items]);
        if (!state.handBack) return;
        state.handBack = false;
        return "requeue";
      };
      const { buf } = makeBuffer<number>({ onFlush: async () => {} });

      buf.add([1, 2]);
      await buf.flushNow(send);
      buf.add([3]);
      await buf.flushNow(send);

      expect(calls).toEqual([
        [1, 2],
        [1, 2, 3],
      ]);
    });

    it("sends with the given send, not onFlush", async () => {
      const calls: [string, number[]][] = [];
      const { buf } = makeBuffer<number>({
        onFlush: async (items) => {
          calls.push(["onFlush", [...items]]);
        },
      });

      buf.add([1, 2]);
      await buf.flushNow(async (items) => {
        calls.push(["send", [...items]]);
      });

      expect(calls).toEqual([["send", [1, 2]]]);
    });

    it("leaves periodic, size and shutdown flushes on onFlush", async () => {
      const calls: number[][] = [];
      const { buf, clock } = makeBuffer<number>({
        maxBufferSize: 2,
        onFlush: async (items) => {
          calls.push([...items]);
        },
      });

      buf.start();
      buf.add([1]);
      clock.tick();
      await Promise.resolve();
      buf.add([2, 3]);
      buf.add([4]);
      await buf.shutdown();

      expect(calls).toEqual([[1], [2, 3], [4]]);
    });

    it("loses nothing and sends nothing twice while a flush is running", async () => {
      const gate = createLatch();
      const calls: [string, string[]][] = [];
      const { buf, clock } = makeBuffer<string>({
        onFlush: async (items) => {
          calls.push(["onFlush", [...items]]);
          if (calls.length === 1) await gate.promise;
        },
      });

      buf.start();
      buf.add(["A"]);
      clock.tick();
      buf.add(["B"]);
      const done = buf.flushNow(async (items) => {
        calls.push(["send", [...items]]);
      });
      await Promise.resolve();
      expect(calls).toHaveLength(1);
      gate.resolve();
      await done;
      buf.stop();

      expect(calls).toEqual([
        ["onFlush", ["A"]],
        ["send", ["B"]],
      ]);
    });

    it("still sends after an earlier flush threw", async () => {
      const calls: [string, number[]][] = [];
      const { buf, clock } = makeBuffer<number>({
        onFlush: async (items) => {
          calls.push(["onFlush", [...items]]);
          throw new Error("boom");
        },
      });

      buf.start();
      buf.add([1]);
      clock.tick();
      buf.add([2]);
      await buf.flushNow(async (items) => {
        calls.push(["send", [...items]]);
      });
      buf.stop();

      expect(calls).toEqual([
        ["onFlush", [1]],
        ["send", [2]],
      ]);
    });

    it("does not call the send on an empty buffer", async () => {
      const calls: number[][] = [];
      const { buf } = makeBuffer<number>({ onFlush: async () => {} });

      await buf.flushNow(async (items) => {
        calls.push(items);
      });

      expect(calls).toEqual([]);
    });
  });
});
