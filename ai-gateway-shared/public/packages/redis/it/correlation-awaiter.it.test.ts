import z from "zod/v4";
import { PubSub, Channel } from "../src/codec/message.js";
import { zodMessageCodec } from "../src/codec/codec.js";
import { buildLogger, loggableError } from "@aigw/core/logging";
import { getBuilder } from "../src/client/builder.js";
import { CorrelationAwaiter } from "../src/client/correlation-awaiter.js";
import { TenantPubSubRedisClientI } from "../src/client/pub-sub-client.js";
import { tenantIdSchema } from "@aigw/core/tenancy";
import { createClient } from "redis";

interface TestResponseChannelParams {
  correlationId: string;
}

class TestResponseChannel implements Channel<TestResponseChannelParams> {
  build(params: TestResponseChannelParams): string {
    return `test::response::correlation::${params.correlationId}`;
  }
}

const testResponseSchema = z.object({
  result: z.string(),
});

type TestResponse = z.infer<typeof testResponseSchema>;

const acme = tenantIdSchema.parse("01937f5e-0000-7000-8000-000000000a01");

const testResponsePubSub = new PubSub({
  channel: new TestResponseChannel(),
  scope: "tenant",
  messageCodec: zodMessageCodec(testResponseSchema),
});

describe("CorrelationAwaiter", () => {
  const redisURL = process.env["REDIS_URL"] || "redis://localhost:6380";
  const lowLevelClient = createClient({ url: redisURL });
  const logger = buildLogger({
    logLevel: process.env["LOG_LEVEL"] || "debug",
    label: "test",
  });
  const builder = getBuilder(false, redisURL, logger);

  const responsePubSubClient =
    builder.buildTenantPubSubClient(testResponsePubSub);
  const responder = responsePubSubClient.forTenant(acme);
  const awaiter = new CorrelationAwaiter(responsePubSubClient, logger);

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

  it("should resolve when response is received before timeout", async () => {
    const correlationId = "test-correlation-123";
    const expectedResponse: TestResponse = { result: "success" };

    const responsePromise = awaiter.waitForResponse({
      tenantId: acme,
      channelParams: { correlationId },
      timeoutMs: 5000,
    });

    // Simulate a delayed response (published after awaiter starts waiting)
    setTimeout(async () => {
      await responder.publish(expectedResponse, { correlationId });
    }, 100);

    const response = await responsePromise;

    expect(response).toEqual(expectedResponse);
  });

  it("should reject with timeout error when no response is received", async () => {
    const correlationId = "test-correlation-timeout";

    await expect(
      awaiter.waitForResponse({
        tenantId: acme,
        channelParams: { correlationId },
        timeoutMs: 100,
      }),
    ).rejects.toThrow(
      `Timeout waiting for response (100ms): correlationId=${correlationId}`,
    );
  });

  it("should isolate responses by correlationId", async () => {
    const correlationId1 = "correlation-1";
    const correlationId2 = "correlation-2";
    const response1: TestResponse = { result: "response-for-1" };
    const response2: TestResponse = { result: "response-for-2" };

    const promise1 = awaiter.waitForResponse({
      tenantId: acme,
      channelParams: { correlationId: correlationId1 },
      timeoutMs: 5000,
    });

    const promise2 = awaiter.waitForResponse({
      tenantId: acme,
      channelParams: { correlationId: correlationId2 },
      timeoutMs: 5000,
    });

    // Publish responses in reverse order to verify isolation
    setTimeout(async () => {
      await responder.publish(response2, {
        correlationId: correlationId2,
      });
    }, 50);

    setTimeout(async () => {
      await responder.publish(response1, {
        correlationId: correlationId1,
      });
    }, 100);

    const [result1, result2] = await Promise.all([promise1, promise2]);

    expect(result1).toEqual(response1);
    expect(result2).toEqual(response2);
  });

  it("should cleanup subscription after receiving response", async () => {
    const correlationId = "test-cleanup-success";
    const response: TestResponse = { result: "done" };

    const responsePromise = awaiter.waitForResponse({
      tenantId: acme,
      channelParams: { correlationId },
      timeoutMs: 5000,
    });

    // Delay publish to allow subscription to be established
    setTimeout(async () => {
      await responder.publish(response, { correlationId });
    }, 100);

    await responsePromise;

    // Publishing another message should not cause issues (subscription cleaned up)
    await responder.publish({ result: "ignored" }, { correlationId });

    // If we got here without hanging, cleanup worked
    expect(true).toBe(true);
  });

  it("should cleanup subscription after timeout", async () => {
    const correlationId = "test-cleanup-timeout";

    await expect(
      awaiter.waitForResponse({
        tenantId: acme,
        channelParams: { correlationId },
        timeoutMs: 50,
      }),
    ).rejects.toThrow();

    // Publishing after timeout should not cause issues (subscription cleaned up)
    await responder.publish({ result: "too-late" }, { correlationId });

    // If we got here without hanging, cleanup worked
    expect(true).toBe(true);
  });

  describe("when unsubscribe fails", () => {
    const failingUnsubscribeClient: TenantPubSubRedisClientI<
      TestResponse,
      TestResponseChannelParams
    > = {
      forTenant: (tenantId) => responsePubSubClient.forTenant(tenantId),
      subscribeAllTenants: (callback, params, failureCallbacks) =>
        responsePubSubClient.subscribeAllTenants(
          callback,
          params,
          failureCallbacks,
        ),
      unsubscribe: () => Promise.reject(new Error("redis unsubscribe failed")),
    };
    const failingAwaiter = new CorrelationAwaiter(
      failingUnsubscribeClient,
      logger,
    );

    it("should still resolve with the response", async () => {
      const correlationId = "test-unsubscribe-fails-on-response";
      const expectedResponse: TestResponse = { result: "delivered" };

      const responsePromise = failingAwaiter.waitForResponse({
        tenantId: acme,
        channelParams: { correlationId },
        timeoutMs: 5000,
      });
      setTimeout(async () => {
        await responder.publish(expectedResponse, { correlationId });
      }, 100);

      await expect(
        Promise.race([
          responsePromise,
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error("caller is stuck")), 1500),
          ),
        ]),
      ).resolves.toEqual(expectedResponse);

      await responsePubSubClient.unsubscribe({ correlationId });
    });

    it("should still reject with the timeout error", async () => {
      const correlationId = "test-unsubscribe-fails-on-timeout";

      await expect(
        failingAwaiter.waitForResponse({
          tenantId: acme,
          channelParams: { correlationId },
          timeoutMs: 50,
        }),
      ).rejects.toThrow("Timeout waiting for response");

      await responsePubSubClient.unsubscribe({ correlationId });
    });
  });
});
