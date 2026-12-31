import { createClient } from "redis";
import { LockClient, LockAcquisitionError } from "../src/client/lock.js";

describe("LockClient", () => {
  const redisClient = createClient({ url: process.env["REDIS_URL"] });
  const TEST_LOCK_KEY = "test:lock:it";

  beforeAll(async () => {
    await redisClient.connect();
  });

  afterAll(async () => {
    await redisClient.quit();
  });

  beforeEach(async () => {
    await redisClient.del(TEST_LOCK_KEY);
  });

  describe("basic functionality", () => {
    it("should execute function and return result", async () => {
      const lockClient = new LockClient(redisClient, TEST_LOCK_KEY);
      const result = await lockClient.withLock(async () => {
        return "hello";
      });

      expect(result).toBe("hello");
    });

    it("should release lock after function completes", async () => {
      const lockClient = new LockClient(redisClient, TEST_LOCK_KEY);
      await lockClient.withLock(async () => {
        // Lock should be held here
        const lockValue = await redisClient.get(TEST_LOCK_KEY);
        expect(lockValue).not.toBeNull();
      });

      // Lock should be released now
      const lockValue = await redisClient.get(TEST_LOCK_KEY);
      expect(lockValue).toBeNull();
    });

    it("should release lock even if function throws", async () => {
      const lockClient = new LockClient(redisClient, TEST_LOCK_KEY);
      await expect(
        lockClient.withLock(async () => {
          throw new Error("intentional error");
        }),
      ).rejects.toThrow("intentional error");

      // Lock should still be released
      const lockValue = await redisClient.get(TEST_LOCK_KEY);
      expect(lockValue).toBeNull();
    });
  });

  describe("mutual exclusion", () => {
    it("should block second caller until first releases", async () => {
      const executionOrder: string[] = [];
      const firstAcquiredLatch = createLatch();

      const firstLockClient = new LockClient(redisClient, TEST_LOCK_KEY);
      const firstCaller = firstLockClient.withLock(async () => {
        executionOrder.push("first-start");
        firstAcquiredLatch.resolve();
        await sleep(50);
        executionOrder.push("first-end");
        return "first";
      });

      // Wait for first caller to actually acquire the lock
      await firstAcquiredLatch.promise;

      const secondLockClient = new LockClient(redisClient, TEST_LOCK_KEY, {
        retryIntervalMs: 10,
      });
      const secondCaller = secondLockClient.withLock(async () => {
        executionOrder.push("second-start");
        executionOrder.push("second-end");
        return "second";
      });

      const [firstResult, secondResult] = await Promise.all([
        firstCaller,
        secondCaller,
      ]);

      expect(firstResult).toBe("first");
      expect(secondResult).toBe("second");

      // Second should not start until first ends
      expect(executionOrder).toEqual([
        "first-start",
        "first-end",
        "second-start",
        "second-end",
      ]);
    });

    it("should serialize multiple concurrent callers", async () => {
      let concurrentCount = 0;
      let maxConcurrent = 0;
      const results: number[] = [];

      const callers = Array.from({ length: 5 }, (_, i) => {
        const lockClient = new LockClient(redisClient, TEST_LOCK_KEY, {
          retryIntervalMs: 10,
        });
        return lockClient.withLock(async () => {
          concurrentCount++;
          maxConcurrent = Math.max(maxConcurrent, concurrentCount);

          await sleep(5);
          results.push(i);

          concurrentCount--;
          return i;
        });
      });

      await Promise.all(callers);

      // Critical section should never have more than 1 caller
      expect(maxConcurrent).toBe(1);
      // All callers should complete
      expect(results.sort()).toEqual([0, 1, 2, 3, 4]);
    });
  });

  describe("timeout behavior", () => {
    it("should throw LockAcquisitionError when timeout exceeded", async () => {
      // Hold lock indefinitely
      await redisClient.set(TEST_LOCK_KEY, "blocker", { EX: 60 });

      const lockClient = new LockClient(redisClient, TEST_LOCK_KEY, {
        waitTimeoutMs: 200,
        retryIntervalMs: 50,
      });

      await expect(
        lockClient.withLock(async () => "should not run"),
      ).rejects.toThrow(LockAcquisitionError);

      // Clean up
      await redisClient.del(TEST_LOCK_KEY);
    });

    it("should acquire lock if it becomes available before timeout", async () => {
      // Hold lock temporarily
      await redisClient.set(TEST_LOCK_KEY, "blocker", { PX: 100 });

      const lockClient = new LockClient(redisClient, TEST_LOCK_KEY, {
        waitTimeoutMs: 500,
        retryIntervalMs: 20,
      });
      const result = await lockClient.withLock(async () => "acquired");

      expect(result).toBe("acquired");
    });
  });

  describe("owner verification (Lua script correctness)", () => {
    it("should not release lock if ownership changed during execution", async () => {
      // This simulates: our lock TTL expired, someone else acquired, we try to release
      const lockKey = `${TEST_LOCK_KEY}:ownership`;

      // First, acquire normally with very short TTL
      let releaseAttempted = false;

      const lockClient = new LockClient(redisClient, lockKey, { lockTtlS: 60 });
      await lockClient.withLock(async () => {
        // Simulate TTL expiry + re-acquisition by another process
        // by directly overwriting the lock with a different value
        await redisClient.set(lockKey, "other-owner", { EX: 60 });
        releaseAttempted = true;
      });

      expect(releaseAttempted).toBe(true);

      // The lock should NOT have been deleted - other-owner still holds it
      const lockValue = await redisClient.get(lockKey);
      expect(lockValue).toBe("other-owner");

      // Clean up
      await redisClient.del(lockKey);
    });
  });

  describe("TTL safety net", () => {
    it("should set lock TTL using lockTtlS parameter", async () => {
      const lockKey = `${TEST_LOCK_KEY}:ttl-param`;
      const lockTtlS = 5;

      const lockClient = new LockClient(redisClient, lockKey, { lockTtlS });
      await lockClient.withLock(async () => {
        // While holding lock, verify TTL was set correctly
        const ttlMs = await redisClient.pTTL(lockKey);
        // TTL should be close to lockTtlS (within 1 second tolerance)
        expect(ttlMs).toBeGreaterThan((lockTtlS - 1) * 1000);
        expect(ttlMs).toBeLessThanOrEqual(lockTtlS * 1000);
      });
    });

    it("should auto-release lock via TTL if holder never releases", async () => {
      const lockKey = `${TEST_LOCK_KEY}:ttl-crash`;

      // Manually acquire lock with short TTL (simulating a crash - no release)
      await redisClient.set(lockKey, "crashed-owner", { PX: 100 });

      // Another caller should be able to acquire after TTL expires
      const lockClient = new LockClient(redisClient, lockKey, {
        waitTimeoutMs: 500,
        retryIntervalMs: 20,
      });
      const result = await lockClient.withLock(async () => "recovered");

      expect(result).toBe("recovered");
    });
  });

  describe("explicit release timing", () => {
    it("should release lock immediately, not wait for TTL", async () => {
      const lockTtlS = 30; // Long TTL
      const startTime = Date.now();

      const lockClient1 = new LockClient(redisClient, TEST_LOCK_KEY, {
        lockTtlS,
      });
      await lockClient1.withLock(async () => {
        await sleep(50);
      });

      // Second caller should get lock immediately after first releases
      const lockClient2 = new LockClient(redisClient, TEST_LOCK_KEY, {
        waitTimeoutMs: 100,
        retryIntervalMs: 10,
      });
      await lockClient2.withLock(async () => {});

      const elapsedMs = Date.now() - startTime;

      // Should complete much faster than TTL
      expect(elapsedMs).toBeLessThan(500);
    });
  });

  describe("stress test", () => {
    it("should handle 20 concurrent lock requests without deadlock", async () => {
      const lockKey = `${TEST_LOCK_KEY}:stress`;
      const completedCallers: number[] = [];
      let concurrentInCriticalSection = 0;
      let maxConcurrent = 0;

      const callers = Array.from({ length: 20 }, (_, i) => {
        const lockClient = new LockClient(redisClient, lockKey, {
          waitTimeoutMs: 30000,
          retryIntervalMs: 10,
        });
        return lockClient.withLock(async () => {
          concurrentInCriticalSection++;
          maxConcurrent = Math.max(maxConcurrent, concurrentInCriticalSection);

          // Simulate some work
          await sleep(5 + Math.random() * 10);

          completedCallers.push(i);
          concurrentInCriticalSection--;
          return i;
        });
      });

      const results = await Promise.all(callers);

      // All should complete
      expect(results.sort((a, b) => a - b)).toEqual(
        Array.from({ length: 20 }, (_, i) => i),
      );
      expect(completedCallers.length).toBe(20);

      // Mutual exclusion maintained
      expect(maxConcurrent).toBe(1);
    });
  });

  describe("tryWithLock", () => {
    it("should return acquired:true with result when lock is free", async () => {
      const lockClient = new LockClient(redisClient, TEST_LOCK_KEY);
      const result = await lockClient.tryWithLock(async () => "success");

      expect(result).toEqual({ acquired: true, result: "success" });
    });

    it("should return acquired:false when lock is held", async () => {
      await redisClient.set(TEST_LOCK_KEY, "blocker", { EX: 60 });

      const lockClient = new LockClient(redisClient, TEST_LOCK_KEY);
      const result = await lockClient.tryWithLock(async () => "should not run");

      expect(result).toEqual({ acquired: false });

      await redisClient.del(TEST_LOCK_KEY);
    });

    it("should return immediately without blocking", async () => {
      await redisClient.set(TEST_LOCK_KEY, "blocker", { EX: 60 });

      const lockClient = new LockClient(redisClient, TEST_LOCK_KEY);
      const startTime = Date.now();
      await lockClient.tryWithLock(async () => "should not run");
      const elapsedMs = Date.now() - startTime;

      // Should return almost immediately (< 50ms), not wait for any retry.
      // 50ms is a generous upper bound to avoid flaky test, but it represents the very runtime overhead.
      expect(elapsedMs).toBeLessThan(50);

      await redisClient.del(TEST_LOCK_KEY);
    });

    it("should release lock after successful execution", async () => {
      const lockClient = new LockClient(redisClient, TEST_LOCK_KEY);
      const response = await lockClient.tryWithLock(async () => {
        const lockValue = await redisClient.get(TEST_LOCK_KEY);
        expect(lockValue).not.toBeNull();
        return "hi";
      });
      // This proves that the function executed under the lock
      expect(response).toEqual({ acquired: true, result: "hi" });

      const lockValue = await redisClient.get(TEST_LOCK_KEY);
      expect(lockValue).toBeNull();
    });

    it("should release lock even if function throws", async () => {
      const lockClient = new LockClient(redisClient, TEST_LOCK_KEY);

      await expect(
        lockClient.tryWithLock(async () => {
          throw new Error("intentional error");
        }),
      ).rejects.toThrow("intentional error");

      const lockValue = await redisClient.get(TEST_LOCK_KEY);
      expect(lockValue).toBeNull();
    });

    it("should propagate non-LockAcquisitionError errors", async () => {
      const lockClient = new LockClient(redisClient, TEST_LOCK_KEY);

      await expect(
        lockClient.tryWithLock(async () => {
          throw new Error("custom error");
        }),
      ).rejects.toThrow("custom error");
    });
  });
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createLatch(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve: resolve! };
}
