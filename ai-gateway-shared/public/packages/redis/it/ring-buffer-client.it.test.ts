import { tenantIdSchema } from "@aigw/core/tenancy";
import { buildLogger, loggableError } from "@aigw/core/logging";
import { createClient } from "redis";
import z from "zod/v4";
import { getBuilder } from "../src/client/builder.js";
import { zodValueCodec } from "../src/codec/codec.js";
import { RingBuffer } from "../src/codec/ring-buffer.js";

const toolCallSchema = z.object({
  toolName: z.string(),
  durationMs: z.number().int().nonnegative(),
  at: z.coerce.date(),
});
type ToolCall = z.infer<typeof toolCallSchema>;

const MAX_LEN = 5;
const acme = tenantIdSchema.parse("01937f5e-0000-7000-8000-000000000a01");
const ringBuffer = new RingBuffer<ToolCall, "tenant">({
  name: "recent-tool-calls-it",
  scope: "tenant",
  valueCodec: zodValueCodec(toolCallSchema),
  maxLen: MAX_LEN,
});

const makeCall = (overrides: Partial<ToolCall> = {}): ToolCall => ({
  toolName: "search",
  durationMs: 42,
  at: new Date("2026-05-15T12:00:00Z"),
  ...overrides,
});

describe("RingBufferClient", () => {
  const redisURL = process.env["REDIS_URL"] || "redis://localhost:6380";
  const lowLevelClient: ReturnType<typeof createClient> = createClient({
    url: redisURL,
  });
  const logger = buildLogger({
    logLevel: process.env["LOG_LEVEL"] || "debug",
    label: "test",
  });
  const builder = getBuilder(false, redisURL, logger);
  const client = builder
    .buildTenantRingBufferClient(ringBuffer)
    .forTenant(acme);

  beforeAll(async () => {
    await lowLevelClient
      .connect()
      .then(() => logger.info("Connected to Redis"))
      .catch((error) => {
        logger.error("Failed to connect to Redis", loggableError(error));
        process.exit(1);
      });
    await builder.initialize();
  });

  afterAll(async () => {
    await lowLevelClient.flushAll();
    await builder.shutdown();
    await lowLevelClient.quit();
  });

  beforeEach(async () => {
    await lowLevelClient.flushAll();
  });

  describe("#push and #getLatest", () => {
    it("roundtrips a single item", async () => {
      const call = makeCall({ toolName: "first" });
      await client.push([call]);

      const got = await client.getLatest({ limit: 10 });
      expect(got).toEqual([call]);
    });

    it("returns items newest-first", async () => {
      const a = makeCall({ toolName: "a" });
      const b = makeCall({ toolName: "b" });
      const c = makeCall({ toolName: "c" });
      await client.push([a]);
      await client.push([b]);
      await client.push([c]);

      const got = await client.getLatest({ limit: 10 });
      expect(got.map((g) => g.toolName)).toEqual(["c", "b", "a"]);
    });

    it("preserves newest-first within a single batch", async () => {
      const a = makeCall({ toolName: "a" });
      const b = makeCall({ toolName: "b" });
      const c = makeCall({ toolName: "c" });
      // Items earlier in the array were emitted earlier in time, so they should
      // come out last in newest-first order.
      await client.push([a, b, c]);

      const got = await client.getLatest({ limit: 10 });
      expect(got.map((g) => g.toolName)).toEqual(["c", "b", "a"]);
    });

    it("respects limit", async () => {
      await client.push([
        makeCall({ toolName: "a" }),
        makeCall({ toolName: "b" }),
        makeCall({ toolName: "c" }),
        makeCall({ toolName: "d" }),
      ]);

      const got = await client.getLatest({ limit: 2 });
      expect(got.map((g) => g.toolName)).toEqual(["d", "c"]);
    });
  });

  describe("capping", () => {
    it("evicts oldest items beyond maxLen", async () => {
      // Exceeds maxLen by 3, so the 3 oldest should be evicted and the 5 newest should remain.
      const calls = Array.from({ length: MAX_LEN + 3 }, (_, i) =>
        makeCall({ toolName: `tool-${i}` }),
      );
      for (const call of calls) {
        await client.push([call]);
      }

      const got = await client.getLatest({ limit: 100 });
      expect(got).toHaveLength(MAX_LEN);
      // The 3 oldest (tool-0, tool-1, tool-2) should have been trimmed.
      expect(got.map((g) => g.toolName)).toEqual([
        "tool-7",
        "tool-6",
        "tool-5",
        "tool-4",
        "tool-3",
      ]);
    });

    it("caps a single oversized batch to maxLen", async () => {
      const calls = Array.from({ length: MAX_LEN + 2 }, (_, i) =>
        makeCall({ toolName: `tool-${i}` }),
      );
      expect(calls.map((c) => c.toolName)).toEqual([
        "tool-0",
        "tool-1",
        "tool-2",
        "tool-3",
        "tool-4",
        "tool-5",
        "tool-6",
      ]);
      await client.push(calls);

      // High limit to ensure capped response is due to maxLen, not the limit.
      const got = await client.getLatest({ limit: 100 });
      expect(got).toHaveLength(MAX_LEN);
      // Newest items survive; oldest (tool-0, tool-1) are trimmed.
      expect(got.map((g) => g.toolName)).toEqual([
        "tool-6",
        "tool-5",
        "tool-4",
        "tool-3",
        "tool-2",
      ]);
    });

    it("clamps limit to maxLen", async () => {
      await client.push(
        Array.from({ length: MAX_LEN + 2 }, (_, i) =>
          makeCall({ toolName: `tool-${i}` }),
        ),
      );

      const got = await client.getLatest({ limit: 1000 });
      expect(got).toHaveLength(MAX_LEN);
    });
  });

  describe("edge cases", () => {
    it("returns an empty array when the buffer is empty", async () => {
      const got = await client.getLatest({ limit: 10 });
      expect(got).toEqual([]);
    });

    it("push([]) is a no-op", async () => {
      await client.push([makeCall({ toolName: "a" })]);
      const gotBefore = await client.getLatest({ limit: 10 });
      expect(gotBefore.map((g) => g.toolName)).toEqual(["a"]);
      await client.push([]);

      const gotAfter = await client.getLatest({ limit: 10 });
      expect(gotAfter.map((g) => g.toolName)).toEqual(["a"]);
    });

    it("returns an empty array for limit <= 0", async () => {
      await client.push([makeCall({ toolName: "a" })]);

      // Proof that there is an item available
      expect(await client.getLatest({ limit: 1 })).toEqual([
        makeCall({ toolName: "a" }),
      ]);
      // But limit <= 0 should return an empty array, not throw an error or return items.
      expect(await client.getLatest({ limit: 0 })).toEqual([]);
      expect(await client.getLatest({ limit: -5 })).toEqual([]);
    });
  });

  describe("#size and #clear", () => {
    it("reports the current item count, capped at maxLen", async () => {
      expect(await client.size()).toBe(0);

      await client.push([
        makeCall({ toolName: "a" }),
        makeCall({ toolName: "b" }),
      ]);
      expect(await client.size()).toBe(2);

      await client.push(
        Array.from({ length: MAX_LEN }, (_, i) =>
          makeCall({ toolName: `extra-${i}` }),
        ),
      );
      expect(await client.size()).toBe(MAX_LEN);
    });

    it("clear() empties the buffer", async () => {
      await client.push([
        makeCall({ toolName: "a" }),
        makeCall({ toolName: "b" }),
      ]);
      expect(await client.size()).toBe(2);

      await client.clear();

      expect(await client.size()).toBe(0);
      expect(await client.getLatest({ limit: 10 })).toEqual([]);
    });
  });
});
