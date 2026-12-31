import { loggableError } from "@aigw/core/logging";
import { type Logger } from "winston";
import type { UnindexedResourceClientI } from "./unindexed-resource-client.js";

export interface SnapshotCacheI<K, V> {
  read(key: K, fetch: () => Promise<V>): Promise<V>;
  invalidate(key: K): Promise<void>;
}

export interface SnapshotCacheProps<K, V> {
  store: UnindexedResourceClientI<K, V>;
  // How to hold the key's lock while running fn; the cache supplies fn (its
  // fetch-and-store step), so T is opaque here.
  runUnderLock: <T>(key: K, fn: () => Promise<T>) => Promise<T>;
  ttlS: number;
  logger: Logger;
}

type FetchOutcome<V> =
  | { _kind: "value"; value: V }
  | { _kind: "error"; error: unknown };

// Thrown when the lock could not be taken (Redis down or the holder outlived
// the wait): the read fails rather than every waiter fetching on its own.
export class SnapshotCacheUnavailableError extends Error {
  constructor(cause: unknown) {
    super("SnapshotCache: lock unavailable, read refused", { cause });
    this.name = "SnapshotCacheUnavailableError";
  }
}

// Read-through cache shared by every process on the same Redis; the key's
// Redis TTL is the freshness. Lock wait and TTL must outlast the slowest
// fetch, or waiters fail with SnapshotCacheUnavailableError.
export class SnapshotCache<K, V> implements SnapshotCacheI<K, V> {
  constructor(private readonly props: SnapshotCacheProps<K, V>) {}

  async read(key: K, fetch: () => Promise<V>): Promise<V> {
    // Fast path: a hit costs one GET and never waits on the lock.
    const cached = await this.safeGet(key);
    if (cached !== null) return cached;

    // The lock is the coalescer: one caller fetches, the rest wait and re-read.
    const outcome = await this.fetchUnderLock(key, fetch);
    // The fetch itself failed: that is the caller's error, surfaced as thrown.
    if (outcome._kind === "error") throw outcome.error;
    return outcome.value;
  }

  // Best effort: a failed delete leaves the snapshot to age out by ttl.
  // Not taken under the lock: a fill already in flight may store its pre-write
  // snapshot right after this DEL, and it then lives until the ttl.
  async invalidate(key: K): Promise<void> {
    try {
      await this.props.store.del(key);
    } catch (e) {
      this.props.logger.warn("SnapshotCache: invalidate failed", {
        error: loggableError(e),
      });
    }
  }

  // A fetch error is carried out as an outcome so it is never mistaken for
  // the lock being unavailable.
  private async fetchUnderLock(
    key: K,
    fetch: () => Promise<V>,
  ): Promise<FetchOutcome<V>> {
    try {
      // The lock blocks until acquired, so concurrent misses queue here and
      // pick up the holder's result via the double check below.
      return await this.props.runUnderLock(key, async () => {
        // Double check: a waiter usually finds what the lock holder just stored.
        const latest = await this.safeGet(key);
        if (latest !== null) return { _kind: "value", value: latest };
        try {
          const value = await fetch();
          await this.safeSet(key, value);
          return { _kind: "value", value };
        } catch (error) {
          return { _kind: "error", error };
        }
      });
    } catch (e) {
      this.props.logger.warn("SnapshotCache: lock unavailable, read refused", {
        error: loggableError(e),
      });
      throw new SnapshotCacheUnavailableError(e);
    }
  }

  private async safeGet(key: K): Promise<V | null> {
    try {
      return await this.props.store.get(key);
    } catch (e) {
      this.props.logger.warn("SnapshotCache: read failed", {
        error: loggableError(e),
      });
      return null;
    }
  }

  private async safeSet(key: K, value: V): Promise<void> {
    try {
      await this.props.store.set(key, value, { ttlS: this.props.ttlS });
    } catch (e) {
      this.props.logger.warn("SnapshotCache: write failed", {
        error: loggableError(e),
      });
    }
  }
}
