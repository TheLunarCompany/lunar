// import Redis, { Cluster } from "ioredis";
import type { TenantScoped } from "@aigw/core/tenancy";
import { createClient, createCluster } from "redis";
import { Logger } from "winston";
import { loggableError } from "@aigw/core/logging";
import { EncodeResult } from "../codec/codec.js";
import { EncodeError, encodedItemKey } from "./encode-error.js";
import { ResourceRedisClient } from "./plain-resource-client.js";
import { UnindexedResourceClient } from "./unindexed-resource-client.js";
import { SingletonResourceClient } from "./singleton-resource-client.js";
import {
  Resource,
  ScopedResource,
  ScopedSingletonResource,
  SingletonResource,
} from "../codec/resource.js";
import {
  PubSubRedisClient,
  TenantPubSubRedisClient,
} from "./pub-sub-client.js";
import { PubSub } from "../codec/message.js";
import {
  KeyedLockClientI,
  LockClient,
  LockClientI,
  WithLockOptions,
  withLock,
} from "./lock.js";
import { RejectingLockClient } from "./rejecting-lock-client.js";
import { IntervalGate } from "./interval-gate.js";
import { RingBufferClient } from "./ring-buffer-client.js";
import { RingBuffer, ScopedRingBuffer } from "../codec/ring-buffer.js";
import { SnapshotCache } from "./snapshot-cache.js";
import { Keyspace } from "../codec/keyspace.js";
import { Gate, KeyedLock, Lock } from "../codec/lock.js";

export type InternalRedisClient =
  | ReturnType<typeof createClient>
  | ReturnType<typeof createCluster>;

// buildX takes install-wide definitions; buildTenantX takes tenant ones and gives a client only via forTenant.
export interface RedisClientBuilder {
  initialize: () => Promise<void>;
  shutdown: () => Promise<void>;

  // Keyed items with an index, so getAll can list them.
  buildResourceClient<K, V>(
    resource: Resource<K, V, "installWide">,
  ): ResourceRedisClient<K, V>;
  buildTenantResourceClient<K, V>(
    resource: Resource<K, V, "tenant">,
  ): TenantScoped<ResourceRedisClient<K, V>>;

  // Keyed items without an index: short-lived, never listed.
  buildUnindexedResourceClient<K, V>(
    resource: Resource<K, V, "installWide">,
  ): UnindexedResourceClient<K, V>;
  buildTenantUnindexedResourceClient<K, V>(
    resource: Resource<K, V, "tenant">,
  ): TenantScoped<UnindexedResourceClient<K, V>>;

  // One value install-wide.
  buildSingletonResourceClient<V>(
    resource: SingletonResource<V>,
  ): SingletonResourceClient<V>;

  // Channels: messages between processes, install-wide or carrying their tenant.
  buildPubSubClient<T, C extends object | null = null>(
    pubSub: PubSub<T, C, "installWide">,
  ): PubSubRedisClient<T, C>;
  buildTenantPubSubClient<T, C extends object | null = null>(
    pubSub: PubSub<T, C, "tenant">,
  ): TenantPubSubRedisClient<T, C>;

  // Locks: one per keyspace, or one per key within a tenant.
  buildLockClient(
    lock: Lock<"installWide">,
    options?: WithLockOptions,
  ): LockClient;
  buildTenantLockClient(
    lock: Lock<"tenant">,
    options?: WithLockOptions,
  ): TenantScoped<LockClient>;
  buildTenantKeyedLockClient<K>(
    lock: KeyedLock<K, "tenant">,
    options?: WithLockOptions,
  ): TenantScoped<KeyedLockClientI<K>>;

  // Gates: run roughly once per interval, install-wide.
  buildIntervalGate(gate: Gate, intervalS: number): IntervalGate;

  // The last N entries, per tenant.
  buildTenantRingBufferClient<V>(
    ringBuffer: RingBuffer<V, "tenant">,
  ): TenantScoped<RingBufferClient<V>>;

  // A read-through cache shared by every process, per tenant.
  buildTenantSnapshotCache<K, V>(
    params: SnapshotCacheParams<K, V>,
  ): TenantScoped<SnapshotCache<K, V>>;
}

export interface SnapshotCacheParams<K, V> {
  resource: Resource<K, V, "tenant">;
  ttlS: number;
  lockOptions?: WithLockOptions;
}

export function getBuilder(
  isCluster: boolean,
  url: string,
  logger: Logger,
): RedisClientBuilder {
  let shuttingDown = false;

  const reconnectStrategy = (retries: number): number | Error => {
    if (shuttingDown) {
      return new Error("Shutdown in progress");
    }
    // Exponential backoff: 50ms, 100ms, 200ms... up to 3s
    return Math.min(50 * Math.pow(2, retries), 3000);
  };

  let client: InternalRedisClient;
  if (isCluster) {
    client = createCluster({
      rootNodes: [{ url }],
      defaults: { socket: { reconnectStrategy } },
    });
  } else {
    client = createClient({
      url,
      socket: { reconnectStrategy },
    });
  }
  const subscriberClient = client.duplicate();

  setEventHandlers(client, logger);
  setEventHandlers(subscriberClient, logger);

  // One client per kind, built from keys already placed in a keyspace.
  const resourceClient = <K, V>(
    scoped: ScopedResource<K, V>,
  ): ResourceRedisClient<K, V> =>
    new ResourceRedisClient<K, V>(client, scoped, logger);

  const unindexedResourceClient = <K, V>(
    scoped: ScopedResource<K, V>,
  ): UnindexedResourceClient<K, V> =>
    new UnindexedResourceClient<K, V>(client, scoped);

  const singletonResourceClient = <V>(
    scoped: ScopedSingletonResource<V>,
  ): SingletonResourceClient<V> =>
    new SingletonResourceClient<V>(client, scoped);

  const lockClient = (key: string, options?: WithLockOptions): LockClient =>
    new LockClient(client, key, options);

  const keyedLockClient = <K>(params: {
    name: string;
    keyOf: (key: K) => EncodeResult<string>;
    options?: WithLockOptions;
  }): KeyedLockClientI<K> => ({
    forKey: (key): LockClientI => {
      const lockKey = params.keyOf(key);
      if (lockKey._kind === "success") {
        return lockClient(lockKey.value, params.options);
      }
      return new RejectingLockClient(
        new EncodeError({
          subject: `key of lock "${params.name}"`,
          cause: lockKey.error,
        }),
      );
    },
  });

  const ringBufferClient = <V>(
    scoped: ScopedRingBuffer<V>,
  ): RingBufferClient<V> => new RingBufferClient<V>(client, scoped);

  const snapshotCache = <K, V>(
    scoped: ScopedResource<K, V>,
    params: { ttlS: number; lockOptions?: WithLockOptions },
  ): SnapshotCache<K, V> =>
    new SnapshotCache<K, V>({
      store: unindexedResourceClient(scoped),
      // Lock key derived from the item key: same hash tag, same cluster slot.
      runUnderLock: async <T>(key: K, fn: () => Promise<T>): Promise<T> => {
        const itemKey = encodedItemKey({ resource: scoped, key });
        return withLock(client, `${itemKey}::lock`, fn, params.lockOptions);
      },
      ttlS: params.ttlS,
      logger,
    });

  async function initialize(): Promise<void> {
    await client.connect();
    await subscriberClient.connect();
  }

  async function shutdown(): Promise<void> {
    logger.info("Shutting down Redis clients...");
    shuttingDown = true;
    await safeDisconnect(subscriberClient);
    await safeDisconnect(client);
  }

  async function safeDisconnect(c: InternalRedisClient): Promise<void> {
    try {
      await c.disconnect();
    } catch (error) {
      logger.debug("Redis disconnect error (expected if connection was lost)", {
        error,
      });
    }
  }

  // Each method places its definition: in the install-wide keyspace, or in the tenant's once named.
  const installWide = Keyspace.installWide();

  return {
    initialize,
    shutdown,

    // Keyed items with an index, so getAll can list them.
    buildResourceClient: (resource) => resourceClient(resource.at(installWide)),
    buildTenantResourceClient: (resource) => ({
      forTenant: (tenantId) =>
        resourceClient(resource.at(Keyspace.tenant(tenantId))),
    }),

    // Keyed items without an index: short-lived, never listed.
    buildUnindexedResourceClient: (resource) =>
      unindexedResourceClient(resource.at(installWide)),
    buildTenantUnindexedResourceClient: (resource) => ({
      forTenant: (tenantId) =>
        unindexedResourceClient(resource.at(Keyspace.tenant(tenantId))),
    }),

    // One value install-wide.
    buildSingletonResourceClient: (resource) =>
      singletonResourceClient(resource.at(installWide)),

    // Channels: messages between processes, install-wide or carrying their tenant.
    buildPubSubClient: (pubSub) =>
      new PubSubRedisClient(client, subscriberClient, pubSub),
    buildTenantPubSubClient: (pubSub) =>
      new TenantPubSubRedisClient({ client, subscriberClient }, pubSub),

    // Locks: one per keyspace, or one per key within a tenant.
    buildLockClient: (lock, options) =>
      lockClient(lock.at(installWide), options),
    buildTenantLockClient: (lock, options) => ({
      forTenant: (tenantId) =>
        lockClient(lock.at(Keyspace.tenant(tenantId)), options),
    }),
    buildTenantKeyedLockClient: (lock, options) => ({
      forTenant: (tenantId) =>
        keyedLockClient({
          name: lock.name,
          keyOf: lock.at(Keyspace.tenant(tenantId)),
          options,
        }),
    }),

    // Gates: run roughly once per interval, install-wide.
    buildIntervalGate: (gate, intervalS) =>
      new IntervalGate(client, gate.at(installWide), intervalS),

    // The last N entries, per tenant.
    buildTenantRingBufferClient: (ringBuffer) => ({
      forTenant: (tenantId) =>
        ringBufferClient(ringBuffer.at(Keyspace.tenant(tenantId))),
    }),

    // A read-through cache shared by every process, per tenant.
    buildTenantSnapshotCache: (params) => ({
      forTenant: (tenantId) =>
        snapshotCache(params.resource.at(Keyspace.tenant(tenantId)), params),
    }),
  };
}

function setEventHandlers(client: InternalRedisClient, logger: Logger): void {
  client.on("error", (error: unknown) => {
    logger.error("Redis client encountered an error", {
      error: loggableError(error),
    });
  });

  client.on("connect", () => {
    logger.debug("Connecting to Redis");
  });

  client.on("ready", () => {
    logger.debug("Connected to Redis");
  });

  client.on("end", () => {
    logger.debug("Redis connection was closed");
  });

  client.on("reconnecting", () => {
    logger.debug("Redis client is reconnecting");
  });
}
