import { tenantIdSchema } from "@aigw/core/tenancy";
import { noOpLogger } from "@aigw/core/logging";
import { createClient } from "redis";
import z from "zod/v4";
import { encodedOrThrow } from "../src/client/encode-error.js";
import { getBuilder } from "../src/client/builder.js";
import { zodKeyCodec, zodValueCodec } from "../src/codec/codec.js";
import { Resource } from "../src/codec/resource.js";
import { Keyspace } from "../src/codec/keyspace.js";

const sessionResource = new Resource({
  name: "unindexed-session",
  scope: "tenant",
  keyCodec: zodKeyCodec(z.object({ sessionId: z.string() })),
  valueCodec: zodValueCodec(z.object({ userId: z.string() })),
});

const keyHashResource = new Resource({
  name: "unindexed-key-hash",
  scope: "installWide",
  keyCodec: zodKeyCodec(z.object({ keyHash: z.string() })),
  valueCodec: zodValueCodec(z.object({ userId: z.string() })),
});

const acme = tenantIdSchema.parse("01937f5e-0000-7000-8000-000000000a01");
const SESSION = { sessionId: "s1" };

describe("UnindexedResourceClient", () => {
  const redisURL = process.env["REDIS_URL"] || "redis://localhost:6380";
  const lowLevelClient: ReturnType<typeof createClient> = createClient({
    url: redisURL,
  });
  const builder = getBuilder(false, redisURL, noOpLogger);
  const sessions = builder
    .buildTenantUnindexedResourceClient(sessionResource)
    .forTenant(acme);

  beforeAll(async () => {
    await lowLevelClient.connect();
    await builder.initialize();
  });

  beforeEach(async () => {
    await lowLevelClient.flushAll();
  });

  afterAll(async () => {
    await lowLevelClient.flushAll();
    await builder.shutdown();
    await lowLevelClient.quit();
  });

  it("returns what was set", async () => {
    await sessions.set(SESSION, { userId: "u1" });

    await expect(sessions.get(SESSION)).resolves.toEqual({ userId: "u1" });
  });

  it("returns null for a key never set", async () => {
    await expect(sessions.get(SESSION)).resolves.toBeNull();
  });

  it("sets the ttl in the same write", async () => {
    await sessions.set(SESSION, { userId: "u1" }, { ttlS: 60 });

    const ttl = await lowLevelClient.ttl(
      encodedOrThrow({
        result: sessionResource
          .at(Keyspace.tenant(acme))
          .encodeItemKey(SESSION),
        subject: "key",
      }),
    );
    expect(ttl).toBeGreaterThan(0);
  });

  it("replaces the ttl on expire", async () => {
    await sessions.set(SESSION, { userId: "u1" }, { ttlS: 600 });

    await sessions.expire(SESSION, { ttlS: 5 });

    const ttl = await lowLevelClient.ttl(
      encodedOrThrow({
        result: sessionResource
          .at(Keyspace.tenant(acme))
          .encodeItemKey(SESSION),
        subject: "key",
      }),
    );
    expect(ttl).toBeLessThanOrEqual(5);
  });

  it("forgets a deleted key", async () => {
    await sessions.set(SESSION, { userId: "u1" });

    await sessions.del(SESSION);

    await expect(sessions.get(SESSION)).resolves.toBeNull();
  });

  it("writes no index set", async () => {
    await sessions.set(SESSION, { userId: "u1" }, { ttlS: 60 });

    await expect(
      lowLevelClient.exists(sessionResource.at(Keyspace.tenant(acme)).indexKey),
    ).resolves.toBe(0);
  });

  it("writes no index set install-wide", async () => {
    const keyHashes = builder.buildUnindexedResourceClient(keyHashResource);
    const KEY_HASH = { keyHash: "9f86d081884c7d65" };

    await keyHashes.set(KEY_HASH, { userId: "u1" }, { ttlS: 60 });

    await expect(keyHashes.get(KEY_HASH)).resolves.toEqual({ userId: "u1" });
    await expect(
      lowLevelClient.exists(
        keyHashResource.at(Keyspace.installWide()).indexKey,
      ),
    ).resolves.toBe(0);
  });

  it("shares item keys with the indexed client", async () => {
    await sessions.set(SESSION, { userId: "u1" });

    const indexed = builder
      .buildTenantResourceClient(sessionResource)
      .forTenant(acme);
    await expect(indexed.get(SESSION)).resolves.toEqual({ userId: "u1" });
  });
});
