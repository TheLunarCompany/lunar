import z, { ZodError } from "zod/v4";
import { PubSub, Channel, fixedChannel } from "../src/codec/message.js";
import { zodMessageCodec } from "../src/codec/codec.js";
import { buildLogger, loggableError } from "@aigw/core/logging";
import { getBuilder } from "../src/client/builder.js";
import { createClient } from "redis";

const releaseSchema = z.object({
  artist: z.string(),
  title: z.string(),
  releaseDate: z.coerce.date(),
  trackCount: z.number().int().min(1),
});

type Release = z.infer<typeof releaseSchema>;
const releasePubSub = new PubSub({
  channel: fixedChannel("release"),
  scope: "installWide",
  messageCodec: zodMessageCodec(releaseSchema),
});

// Test-specific PubSub with optional channel params for testing isolation
type UserNotificationChannelParams = { userId?: string };

class UserNotificationChannel
  implements Channel<UserNotificationChannelParams>
{
  build(params: UserNotificationChannelParams): string {
    return params.userId
      ? `test::notification::user-${params.userId}`
      : `test::notification::global`;
  }
}

const userNotificationPubSub = new PubSub({
  channel: new UserNotificationChannel(),
  scope: "installWide",
  messageCodec: zodMessageCodec(releaseSchema),
});

// Helper function to create a latch for async callbacks
// Needed because the subscribe callback is async and we need to wait for it to complete
function createLatch(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve: resolve! };
}

describe("PubSubClient", () => {
  const redisURL = process.env["REDIS_URL"] || "redis://localhost:6380";
  const lowLevelClient: ReturnType<typeof createClient> = createClient({
    url: redisURL,
  });
  const logger = buildLogger({
    logLevel: process.env["LOG_LEVEL"] || "debug",
    label: "test",
  });
  const builder = getBuilder(false, redisURL, logger);

  const releasePubSubClient = builder.buildPubSubClient(releasePubSub);

  beforeAll(async () => {
    await lowLevelClient
      .connect()
      .then(() => logger.info("Connected to Redis"))
      .catch((error) => {
        logger.error("Failed to connect to Redis", loggableError(error));
        process.exit(1);
      });
    await builder
      .initialize()
      .then(() => logger.info("Release PubSub client initialized"));
  });

  afterAll(async () => {
    await lowLevelClient.flushAll();
    await builder.shutdown();
    await lowLevelClient.quit();
  });

  beforeEach(async () => {
    await lowLevelClient.flushAll();
  });

  describe("simple publish/subscribe", () => {
    it("should publish and subscribe to messages", async () => {
      const receivedMessages: Release[] = [];
      const latch = createLatch();
      const callback = async (message: Release) => {
        receivedMessages.push(message);
        latch.resolve();
      };

      await releasePubSubClient.subscribe(callback, null);

      const testRelease: Release = {
        artist: "Talking Heads",
        title: "Remain in Light",
        releaseDate: new Date("1980-10-08"),
        trackCount: 8,
      };

      await Promise.all([
        releasePubSubClient.publish(testRelease, null),
        latch.promise,
      ]);

      expect(receivedMessages).toHaveLength(1);
      expect(receivedMessages[0]).toEqual(testRelease);

      // Cleanup
      await releasePubSubClient.unsubscribe(null);
    });

    it("should fan-out the same message to multiple subscribers", async () => {
      const receivedMessages1: Release[] = [];
      const receivedMessages2: Release[] = [];

      const latch1 = createLatch();
      const latch2 = createLatch();

      const callback1 = async (message: Release) => {
        receivedMessages1.push(message);
        latch1.resolve();
      };
      const callback2 = async (message: Release) => {
        receivedMessages2.push(message);
        latch2.resolve();
      };

      await releasePubSubClient.subscribe(callback1, null);
      await releasePubSubClient.subscribe(callback2, null);

      const testRelease: Release = {
        artist: "David Bowie",
        title: "Heroes",
        releaseDate: new Date("1977-10-14"),
        trackCount: 10,
      };

      await releasePubSubClient.publish(testRelease, null);

      // Wait for both callbacks to receive the message
      await Promise.all([latch1.promise, latch2.promise]);

      expect(receivedMessages1).toHaveLength(1);
      expect(receivedMessages1[0]).toEqual(testRelease);
      expect(receivedMessages2).toHaveLength(1);
      expect(receivedMessages2[0]).toEqual(testRelease);

      // Cleanup
      await releasePubSubClient.unsubscribe(null);
    });

    // publish the message first then make a breaking change to the schema somehow
    it("should handle subscribe decode errors via a dedicated callback", async () => {
      const receivedMessages: Release[] = [];
      const decodeErrors: Error[] = [];
      const errorLatch = createLatch();

      const callback = async (message: Release) => {
        receivedMessages.push(message);
      };

      const failureCallbacks = {
        onDecodeError: (error: Error) => {
          decodeErrors.push(error);
          errorLatch.resolve();
        },
      };

      await releasePubSubClient.subscribe(callback, null, failureCallbacks);
      const brokenRelease = {
        artist: "Queen",
        title: "A Night at the Opera",
        releaseDate: "Invalid Date", // This should cause a decode error
        trackCount: 12,
      };
      const brokenMessage = JSON.stringify(brokenRelease);
      // We cannot use the codec to encode a broken message, so we publish it directly
      await lowLevelClient.publish(
        releasePubSub.channel.build(null),
        brokenMessage,
      );

      // Wait for the decode error to be processed
      await errorLatch.promise;

      expect(receivedMessages).toHaveLength(0);
      expect(decodeErrors).toHaveLength(1);
      expect(decodeErrors[0]).toBeInstanceOf(ZodError);
      expect(decodeErrors[0]!.message).toContain("Invalid Date");

      // Cleanup
      await releasePubSubClient.unsubscribe(null);
    });

    it("should handle callback errors via a dedicated callback", async () => {
      const receivedMessages: Release[] = [];
      const callbackErrors: Error[] = [];
      const errorLatch = createLatch();

      const callback = async (message: Release) => {
        receivedMessages.push(message);
        throw new Error("Simulated callback error");
      };

      const failureCallbacks = {
        onCallbackError: (error: Error) => {
          callbackErrors.push(error);
          errorLatch.resolve();
        },
      };

      await releasePubSubClient.subscribe(callback, null, failureCallbacks);

      const testRelease: Release = {
        artist: "The Clash",
        title: "London Calling",
        releaseDate: new Date("1979-12-14"),
        trackCount: 19,
      };

      await releasePubSubClient.publish(testRelease, null);

      // Wait for the callback error to be processed
      await errorLatch.promise;

      expect(receivedMessages).toHaveLength(1);
      expect(receivedMessages[0]).toEqual(testRelease);
      expect(callbackErrors).toHaveLength(1);
      expect(callbackErrors[0]!.message).toBe("Simulated callback error");

      // Cleanup
      await releasePubSubClient.unsubscribe(null);
    });
  });

  describe("channel isolation with params", () => {
    const userNotificationClient = builder.buildPubSubClient(
      userNotificationPubSub,
    );

    it("should isolate messages by channel params (userId)", async () => {
      const user1Messages: Release[] = [];
      const user2Messages: Release[] = [];

      const user1Latch = createLatch();

      const user1Callback = async (message: Release) => {
        user1Messages.push(message);
        user1Latch.resolve();
      };

      const user2Callback = async (message: Release) => {
        user2Messages.push(message);
      };

      // Subscribe two users to their respective channels
      await userNotificationClient.subscribe(user1Callback, {
        userId: "user-1",
      });
      await userNotificationClient.subscribe(user2Callback, {
        userId: "user-2",
      });

      const testRelease: Release = {
        artist: "Radiohead",
        title: "OK Computer",
        releaseDate: new Date("1997-05-21"),
        trackCount: 12,
      };

      // Publish only to user-1's channel
      await userNotificationClient.publish(testRelease, { userId: "user-1" });

      // Wait for user1 to receive the message
      await user1Latch.promise;

      // Give a small window for user2 to potentially (incorrectly) receive the message
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Assert: only user1 received the message
      expect(user1Messages).toHaveLength(1);
      expect(user1Messages[0]).toEqual(testRelease);
      expect(user2Messages).toHaveLength(0);

      // Cleanup
      await userNotificationClient.unsubscribe({ userId: "user-1" });
      await userNotificationClient.unsubscribe({ userId: "user-2" });
    });
  });
});
