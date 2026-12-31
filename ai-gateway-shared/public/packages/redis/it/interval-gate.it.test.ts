import { createClient } from "redis";
import { IntervalGate } from "../src/client/interval-gate.js";

describe("IntervalGate", () => {
  const redisClient = createClient({ url: process.env["REDIS_URL"] });
  const GATE_KEY = "test:interval-gate:it";

  beforeAll(async () => {
    await redisClient.connect();
  });

  afterAll(async () => {
    await redisClient.quit();
  });

  beforeEach(async () => {
    await redisClient.flushAll();
  });

  describe("tryAcquire", () => {
    it("acquires when the window is free, then blocks within the same window", async () => {
      const gate = new IntervalGate(redisClient, GATE_KEY, 60);

      expect(await gate.tryAcquire()).toBe(true);
      expect(await gate.tryAcquire()).toBe(false);
      expect(await gate.tryAcquire()).toBe(false);
    });

    it("is not released after acquisition (TTL is the schedule)", async () => {
      const gate = new IntervalGate(redisClient, GATE_KEY, 60);

      await gate.tryAcquire();

      const value = await redisClient.get(GATE_KEY);
      expect(value).toBe("1");
      const ttlMs = await redisClient.pTTL(GATE_KEY);
      expect(ttlMs).toBeGreaterThan(59_000);
      expect(ttlMs).toBeLessThanOrEqual(60_000);
    });

    it("acquires again in the next window once the TTL expires", async () => {
      const gate = new IntervalGate(redisClient, GATE_KEY, 1);

      expect(await gate.tryAcquire()).toBe(true);
      expect(await gate.tryAcquire()).toBe(false);

      await sleep(1_100);

      expect(await gate.tryAcquire()).toBe(true);
    });
  });

  it("lets exactly one of many concurrent callers win a window", async () => {
    const callers = Array.from({ length: 10 }, () => {
      const gate = new IntervalGate(redisClient, GATE_KEY, 60);
      return gate.tryAcquire();
    });

    const results = await Promise.all(callers);

    expect(results.filter((won) => won)).toHaveLength(1);
  });
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
