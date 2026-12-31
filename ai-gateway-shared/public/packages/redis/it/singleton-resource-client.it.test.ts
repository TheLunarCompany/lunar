import { buildLogger, loggableError } from "@aigw/core/logging";
import { createClient } from "redis";
import z from "zod/v4";
import { getBuilder } from "../src/client/builder.js";
import { DecodeError } from "../src/client/plain-resource-client.js";
import { zodValueCodec } from "../src/codec/codec.js";
import { SingletonResource } from "../src/codec/resource.js";
import { Keyspace } from "../src/codec/keyspace.js";

// Just an object to play with in the tests
const settingsSchema = z.object({
  mode: z.enum(["fast", "safe"]),
  retries: z.number().int().min(0),
});
type Settings = z.infer<typeof settingsSchema>;
const settingsResource = new SingletonResource<Settings>({
  name: "it-settings",
  scope: "installWide",
  valueCodec: zodValueCodec(settingsSchema),
});

describe("SingletonResourceClient", () => {
  const redisURL = process.env["REDIS_URL"] || "redis://localhost:6380";
  const lowLevelClient: ReturnType<typeof createClient> = createClient({
    url: redisURL,
  });
  const logger = buildLogger({
    logLevel: process.env["LOG_LEVEL"] || "debug",
    label: "test",
  });
  const builder = getBuilder(false, redisURL, logger);

  const settingsClient = builder.buildSingletonResourceClient(settingsResource);

  beforeAll(async () => {
    await lowLevelClient.connect().catch((error) => {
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

  it("allows set/get roundtrip", async () => {
    const settings: Settings = { mode: "fast", retries: 3 };
    await settingsClient.set(settings);

    expect(await settingsClient.get()).toEqual(settings);
  });

  it("returns null when never set", async () => {
    expect(await settingsClient.get()).toBeNull();
  });

  it("set overwrites the previous value", async () => {
    await settingsClient.set({ mode: "fast", retries: 3 });
    await settingsClient.set({ mode: "safe", retries: 0 });

    expect(await settingsClient.get()).toEqual({ mode: "safe", retries: 0 });
  });

  it("del removes the value; get returns null again", async () => {
    await settingsClient.set({ mode: "fast", retries: 3 });
    await settingsClient.del();

    expect(await settingsClient.get()).toBeNull();
  });

  it("rejects with DecodeError on an undecodable stored value", async () => {
    await lowLevelClient.set(
      settingsResource.at(Keyspace.installWide()).key,
      "not-json-at-all",
    );

    await expect(settingsClient.get()).rejects.toBeInstanceOf(DecodeError);
  });
});
