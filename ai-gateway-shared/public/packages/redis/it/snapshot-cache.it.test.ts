import { tenantIdSchema } from "@aigw/core/tenancy";
import { buildLogger } from "@aigw/core/logging";
import { createClient } from "redis";
import z from "zod/v4";
import { EncodeError, encodedOrThrow } from "../src/client/encode-error.js";
import { getBuilder, RedisClientBuilder } from "../src/client/builder.js";
import { SnapshotCacheUnavailableError } from "../src/client/snapshot-cache.js";
import { zodKeyCodec, zodValueCodec } from "../src/codec/codec.js";
import { Resource } from "../src/codec/resource.js";
import { Keyspace } from "../src/codec/keyspace.js";

// A fleet-like snapshot: the key names a scope, the value is a list.
const scopeSchema = z.object({ scope: z.string() });
const instancesSchema = z.array(z.object({ id: z.string() }));
type Scope = z.infer<typeof scopeSchema>;
type Instances = z.infer<typeof instancesSchema>;

const fleetResource = new Resource<Scope, Instances, "tenant">({
  name: "it-snapshot-cache",
  scope: "tenant",
  keyCodec: zodKeyCodec(scopeSchema),
  valueCodec: zodValueCodec(instancesSchema),
});
// Rules its types cannot express, so a well-typed key or value can still fail to encode.
const strictFleetResource = new Resource<Scope, Instances, "tenant">({
  name: "it-strict-snapshot-cache",
  scope: "tenant",
  keyCodec: zodKeyCodec(z.object({ scope: z.string().min(1) })),
  valueCodec: zodValueCodec(z.array(z.object({ id: z.string().min(1) }))),
});
const acme = tenantIdSchema.parse("01937f5e-0000-7000-8000-000000000a01");
const zenith = tenantIdSchema.parse("01937f5e-0000-7000-8000-000000000a02");
const FLEET: Scope = { scope: "fleet" };
const INSTANCES: Instances = [{ id: "a" }, { id: "b" }];

const redisKeyOf = (key: Scope): string =>
  encodedOrThrow({
    result: fleetResource.at(Keyspace.tenant(acme)).encodeItemKey(key),
    subject: "key",
  });
const lockKeyOf = (key: Scope): string => `${redisKeyOf(key)}::lock`;

// The expensive call: slow enough that concurrent readers really overlap.
class SlowFetch {
  calls = 0;
  constructor(
    private readonly delayMs: number,
    private readonly error?: Error,
  ) {}

  fn = async (): Promise<Instances> => {
    this.calls += 1;
    await sleep(this.delayMs);
    if (this.error) throw this.error;
    return INSTANCES;
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("SnapshotCache (real Redis)", () => {
  const redisURL = process.env["REDIS_URL"] || "redis://localhost:6380";
  const logger = buildLogger({ logLevel: "warn", label: "it" });
  const lowLevel = createClient({ url: redisURL });
  // "Pod" = one reader service (e.g. webserver) replica:
  // its own Redis connection and its own cache object,
  // sharing nothing in memory with the other. Only Redis is common.
  const podA: RedisClientBuilder = getBuilder(false, redisURL, logger);
  const podB: RedisClientBuilder = getBuilder(false, redisURL, logger);

  beforeAll(async () => {
    await lowLevel.connect();
    await podA.initialize();
    await podB.initialize();
  });

  afterAll(async () => {
    await lowLevel.flushAll();
    await podA.shutdown();
    await podB.shutdown();
    await lowLevel.quit();
  });

  beforeEach(async () => {
    await lowLevel.flushAll();
  });

  it("stores a miss in Redis under the resource key, with the ttl", async () => {
    const cache = podA
      .buildTenantSnapshotCache({
        resource: fleetResource,
        ttlS: 30,
      })
      .forTenant(acme);
    const fetch = new SlowFetch(10);

    const value = await cache.read(FLEET, fetch.fn);

    expect(value).toEqual(INSTANCES);
    const ttlMs = await lowLevel.pTTL(redisKeyOf(FLEET));
    expect(ttlMs).toBeGreaterThan(25_000);
    expect(ttlMs).toBeLessThanOrEqual(30_000);
  });

  it("serves the next read from Redis, and from another pod too", async () => {
    const cacheA = podA
      .buildTenantSnapshotCache({
        resource: fleetResource,
        ttlS: 30,
      })
      .forTenant(acme);
    const cacheB = podB
      .buildTenantSnapshotCache({
        resource: fleetResource,
        ttlS: 30,
      })
      .forTenant(acme);
    const fetch = new SlowFetch(10);

    await cacheA.read(FLEET, fetch.fn);
    const fromB = await cacheB.read(FLEET, fetch.fn);

    expect(fromB).toEqual(INSTANCES);
    expect(fetch.calls).toBe(1);
  });

  it("ten concurrent misses across two pods cost one fetch", async () => {
    const cacheA = podA
      .buildTenantSnapshotCache({
        resource: fleetResource,
        ttlS: 30,
      })
      .forTenant(acme);
    const cacheB = podB
      .buildTenantSnapshotCache({
        resource: fleetResource,
        ttlS: 30,
      })
      .forTenant(acme);
    const fetch = new SlowFetch(300);

    const alternatingPods = Array.from({ length: 10 }, (_, i) =>
      i % 2 === 0 ? cacheA : cacheB,
    );
    const reads = alternatingPods.map((cache) => cache.read(FLEET, fetch.fn));
    const values = await Promise.all(reads);

    expect(values).toHaveLength(10);
    values.forEach((value) => expect(value).toEqual(INSTANCES));
    expect(fetch.calls).toBe(1);
  });

  it("releases the lock once the holder has stored the value", async () => {
    const cache = podA
      .buildTenantSnapshotCache({
        resource: fleetResource,
        ttlS: 30,
      })
      .forTenant(acme);

    await cache.read(FLEET, new SlowFetch(10).fn);

    expect(await lowLevel.get(lockKeyOf(FLEET))).toBeNull();
  });

  it("fetches again once the ttl has passed", async () => {
    const cache = podA
      .buildTenantSnapshotCache({ resource: fleetResource, ttlS: 1 })
      .forTenant(acme);
    const fetch = new SlowFetch(10);

    await cache.read(FLEET, fetch.fn);
    await sleep(1_100);
    await cache.read(FLEET, fetch.fn);

    expect(fetch.calls).toBe(2);
  });

  it("invalidate on one pod is seen by the other", async () => {
    const cacheA = podA
      .buildTenantSnapshotCache({
        resource: fleetResource,
        ttlS: 30,
      })
      .forTenant(acme);
    const cacheB = podB
      .buildTenantSnapshotCache({
        resource: fleetResource,
        ttlS: 30,
      })
      .forTenant(acme);
    const fetch = new SlowFetch(10);
    await cacheA.read(FLEET, fetch.fn);

    await cacheB.invalidate(FLEET);
    await cacheA.read(FLEET, fetch.fn);

    expect(fetch.calls).toBe(2);
  });

  it("keeps each tenant's value apart under the same key", async () => {
    const cache = podA.buildTenantSnapshotCache({
      resource: fleetResource,
      ttlS: 30,
    });
    const acmeInstances: Instances = [{ id: "acme-1" }];
    const zenithInstances: Instances = [{ id: "zenith-1" }];
    const readAcme = (): Promise<Instances> =>
      cache.forTenant(acme).read(FLEET, async () => acmeInstances);
    const readZenith = (): Promise<Instances> =>
      cache.forTenant(zenith).read(FLEET, async () => zenithInstances);

    expect(await readAcme()).toEqual(acmeInstances);
    expect(await readZenith()).toEqual(zenithInstances);

    await cache.forTenant(acme).invalidate(FLEET);
    const zenithRefetch = new SlowFetch(10);
    expect(await cache.forTenant(zenith).read(FLEET, zenithRefetch.fn)).toEqual(
      zenithInstances,
    );
    expect(zenithRefetch.calls).toBe(0);
  });

  it("a failed fetch stores nothing and leaves the lock free", async () => {
    const cache = podA
      .buildTenantSnapshotCache({
        resource: fleetResource,
        ttlS: 30,
      })
      .forTenant(acme);
    const boom = new Error("controller 503");

    await expect(cache.read(FLEET, new SlowFetch(10, boom).fn)).rejects.toBe(
      boom,
    );

    expect(await lowLevel.get(redisKeyOf(FLEET))).toBeNull();
    expect(await lowLevel.get(lockKeyOf(FLEET))).toBeNull();
  });

  // A waiter that outlives the lock wait is refused rather than fetching on
  // its own, so a slow holder never fans out into one fetch per waiter.
  // Either read may win the lock, so the assertion is on the pair.
  it("a lock wait shorter than the fetch refuses the waiter", async () => {
    const cache = podA
      .buildTenantSnapshotCache({
        resource: fleetResource,
        ttlS: 30,
        lockOptions: { waitTimeoutMs: 50, retryIntervalMs: 10 },
      })
      .forTenant(acme);
    const fetch = new SlowFetch(300);

    const outcomes = await Promise.allSettled([
      cache.read(FLEET, fetch.fn),
      cache.read(FLEET, fetch.fn),
    ]);

    const fulfilled = outcomes.filter((o) => o.status === "fulfilled");
    const rejected = outcomes.filter((o) => o.status === "rejected");
    expect(fulfilled.map((o) => o.value)).toEqual([INSTANCES]);
    expect(rejected.map((o) => o.reason)).toEqual([
      expect.any(SnapshotCacheUnavailableError),
    ]);
    expect(fetch.calls).toBe(1);
  });

  it("refuses the read for a key that cannot be encoded", async () => {
    const cache = podA
      .buildTenantSnapshotCache({ resource: strictFleetResource, ttlS: 30 })
      .forTenant(acme);
    const goodFetch = new SlowFetch(10);
    await cache.read(FLEET, goodFetch.fn);
    expect(goodFetch.calls).toBe(1);

    const fetch = new SlowFetch(10);
    await expect(cache.read({ scope: "" }, fetch.fn)).rejects.toMatchObject({
      name: "SnapshotCacheUnavailableError",
      cause: expect.any(EncodeError),
    });
    expect(fetch.calls).toBe(0);
  });

  it("returns a fetched value that cannot be encoded, without caching it", async () => {
    const cache = podA
      .buildTenantSnapshotCache({ resource: strictFleetResource, ttlS: 30 })
      .forTenant(acme);
    await cache.read(FLEET, async () => INSTANCES);
    await expect(lowLevel.keys("*")).resolves.toHaveLength(1);
    await lowLevel.flushAll();

    const unstorable: Instances = [{ id: "" }];
    await expect(cache.read(FLEET, async () => unstorable)).resolves.toEqual(
      unstorable,
    );

    await expect(lowLevel.keys("*")).resolves.toEqual([]);
  });
});
