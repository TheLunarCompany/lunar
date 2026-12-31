import { noOpLogger } from "@aigw/core/logging";
import z from "zod/v4";
import { zodKeyCodec, zodValueCodec } from "../codec/codec.js";
import { Resource } from "../codec/resource.js";
import { InMemoryResourceClient } from "../test/index.js";
import {
  SnapshotCache,
  SnapshotCacheUnavailableError,
} from "./snapshot-cache.js";

type Key = { scope: string };
const FLEET: Key = { scope: "fleet" };
const OTHER: Key = { scope: "other" };
const TTL_S = 30;

const snapshotResource = new Resource({
  name: "snapshot",
  scope: "installWide",
  keyCodec: zodKeyCodec(z.object({ scope: z.string() })),
  valueCodec: zodValueCodec(z.string()),
});

type Store = InMemoryResourceClient<Key, string>;

// --- Fakes -----------------------------------------------------------------

// Every op the cache uses throws, like a lost connection.
function cutConnection(store: Store): void {
  (["get", "set", "del"] as const).forEach((op) => store.failing.add(op));
}

// A real mutex per key: callers queue in arrival order, exactly like
// LockClient.withLock does against Redis. `unavailable` throws on acquire.
class FakeKeyedLock {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly arrivals = new Counter();
  unavailable = false;

  // Resolves once n callers have reached this key's lock (holder included).
  whenQueued(key: Key, n: number): Promise<void> {
    return this.arrivals.whenReached(key.scope, n);
  }

  run = async <T>(key: Key, fn: () => Promise<T>): Promise<T> => {
    if (this.unavailable) throw new Error("lock: could not acquire");
    this.arrivals.bump(key.scope);
    const previous = this.tails.get(key.scope) ?? Promise.resolve();
    const mine = createLatch();
    this.tails.set(
      key.scope,
      previous.then(() => mine.promise),
    );
    await previous;
    try {
      return await fn();
    } finally {
      mine.release();
    }
  };
}

// The expensive call under test: counts invocations, can be held open so
// concurrent readers pile up, and can be told to fail the next call.
class FakeFetch {
  private readonly log: string[] = [];
  private readonly started = new Counter();
  private gate = createLatch();
  private nextError: Error | null = null;
  private held = false;

  constructor(private readonly value: string) {}

  hold() {
    this.held = true;
    this.gate = createLatch();
  }

  release() {
    this.held = false;
    this.gate.release();
  }

  failNext(error: Error) {
    this.nextError = error;
  }

  get calls(): number {
    return this.log.length;
  }

  // Resolves once n fetches have started (they may still be held open).
  whenCalled(n: number): Promise<void> {
    return this.started.whenReached("fetch", n);
  }

  fn = async (): Promise<string> => {
    this.log.push("fetch");
    this.started.bump("fetch");
    if (this.held) await this.gate.promise;
    if (this.nextError) {
      const error = this.nextError;
      this.nextError = null;
      throw error;
    }
    return this.value;
  };
}

// Named counters that tests can await: "tell me when X has happened n times".
class Counter {
  private readonly counts = new Map<string, number>();
  private readonly watchers: Array<{
    name: string;
    n: number;
    release: () => void;
  }> = [];

  bump(name: string): void {
    const count = (this.counts.get(name) ?? 0) + 1;
    this.counts.set(name, count);
    this.watchers
      .filter((w) => w.name === name && w.n <= count)
      .forEach((w) => w.release());
  }

  whenReached(name: string, n: number): Promise<void> {
    if ((this.counts.get(name) ?? 0) >= n) return Promise.resolve();
    const latch = createLatch();
    this.watchers.push({ name, n, release: latch.release });
    return latch.promise;
  }
}

function createLatch(): { promise: Promise<void>; release: () => void } {
  const box: { release: () => void } = { release: () => undefined };
  const promise = new Promise<void>((resolve) => {
    box.release = resolve;
  });
  return { promise, release: () => box.release() };
}

function createHarness() {
  const store = InMemoryResourceClient.forInstallWide(snapshotResource);
  const lock = new FakeKeyedLock();
  const fetch = new FakeFetch("fleet-v1");
  const cache = new SnapshotCache<Key, string>({
    store,
    runUnderLock: lock.run,
    ttlS: TTL_S,
    logger: noOpLogger,
  });
  return { store, lock, fetch, cache };
}

// --- Tests -----------------------------------------------------------------

describe("SnapshotCache", () => {
  describe("hit", () => {
    it("serves the stored value without calling fetch", async () => {
      const { store, fetch, cache } = createHarness();
      store.seed(FLEET, "stored");

      const value = await cache.read(FLEET, fetch.fn);

      expect(value).toBe("stored");
      expect(fetch.calls).toBe(0);
    });

    it("keeps keys apart: a hit on one key is not a hit on another", async () => {
      const { store, fetch, cache } = createHarness();
      store.seed(FLEET, "stored");

      const value = await cache.read(OTHER, fetch.fn);

      expect(value).toBe("fleet-v1");
      expect(fetch.calls).toBe(1);
    });
  });

  describe("miss", () => {
    it("fetches once, returns the value, and stores it with the ttl", async () => {
      const { store, fetch, cache } = createHarness();

      const value = await cache.read(FLEET, fetch.fn);

      expect(value).toBe("fleet-v1");
      expect(fetch.calls).toBe(1);
      expect(store.calls.filter((call) => call.op === "set")).toEqual([
        { op: "set", key: FLEET, value: "fleet-v1", ttlS: TTL_S },
      ]);
    });

    it("serves the second read from the store, not from fetch", async () => {
      const { fetch, cache } = createHarness();

      await cache.read(FLEET, fetch.fn);
      const again = await cache.read(FLEET, fetch.fn);

      expect(again).toBe("fleet-v1");
      expect(fetch.calls).toBe(1);
    });
  });

  describe("coalescing", () => {
    it("three simultaneous misses cost one fetch and all get its value", async () => {
      const { lock, fetch, cache } = createHarness();
      // Keeps the fetch open so readers pile up behind the lock.
      fetch.hold();

      const reads = [1, 2, 3].map(() => cache.read(FLEET, fetch.fn));
      // All three have reached the lock (one holds, two wait) before we let go.
      await lock.whenQueued(FLEET, 3);
      fetch.release();

      expect(await Promise.all(reads)).toEqual([
        "fleet-v1",
        "fleet-v1",
        "fleet-v1",
      ]);
      expect(fetch.calls).toBe(1);
    });

    it("a miss arriving mid-fetch waits for the holder and takes what it stored", async () => {
      const { lock, fetch, cache } = createHarness();
      fetch.hold();

      const first = cache.read(FLEET, fetch.fn);
      // The holder is inside the fetch now; the next reader arrives mid-flight.
      await fetch.whenCalled(1);
      const late = cache.read(FLEET, fetch.fn);
      await lock.whenQueued(FLEET, 2);
      fetch.release();

      expect(await late).toBe("fleet-v1");
      expect(await first).toBe("fleet-v1");
      expect(fetch.calls).toBe(1);
    });

    it("misses on different keys do not wait on each other", async () => {
      const { fetch, cache } = createHarness();
      fetch.hold();

      const fleet = cache.read(FLEET, fetch.fn);
      const other = cache.read(OTHER, fetch.fn);

      // Both fetches are in flight at once: neither key's lock held the other.
      await fetch.whenCalled(2);
      expect(fetch.calls).toBe(2);
      fetch.release();
      await Promise.all([fleet, other]);
    });
  });

  describe("fetch failure", () => {
    it("rethrows the very error fetch threw", async () => {
      const { fetch, cache } = createHarness();
      const boom = new Error("controller 503");
      fetch.failNext(boom);

      await expect(cache.read(FLEET, fetch.fn)).rejects.toBe(boom);
    });

    it("stores nothing after a failed fetch", async () => {
      const { store, fetch, cache } = createHarness();
      fetch.failNext(new Error("controller 503"));

      await cache.read(FLEET, fetch.fn).catch(() => undefined);

      await expect(store.get(FLEET)).resolves.toBeNull();
    });

    it("the next waiter in line retries after the holder failed", async () => {
      const { lock, fetch, cache } = createHarness();
      fetch.hold();
      fetch.failNext(new Error("controller 503"));

      const holder = cache.read(FLEET, fetch.fn);
      await fetch.whenCalled(1);
      const waiter = cache.read(FLEET, fetch.fn);
      await lock.whenQueued(FLEET, 2);
      fetch.release();

      await expect(holder).rejects.toThrow("controller 503");
      expect(await waiter).toBe("fleet-v1");
      expect(fetch.calls).toBe(2);
    });
  });

  describe("redis trouble", () => {
    it("a failing store read counts as a miss: fetch runs and the value is served", async () => {
      const { store, fetch, cache } = createHarness();
      cutConnection(store);

      const value = await cache.read(FLEET, fetch.fn);

      expect(value).toBe("fleet-v1");
      expect(fetch.calls).toBe(1);
    });

    it("a failing store write does not lose the fetched value", async () => {
      const { store, fetch, cache } = createHarness();
      // Reads work, then the store dies right before the write.
      store.failing.add("set");

      const value = await cache.read(FLEET, fetch.fn);

      expect(value).toBe("fleet-v1");
      await expect(store.get(FLEET)).resolves.toBeNull();
    });

    // The lock is lost when Redis is down or when the holder's fetch outlives
    // the wait, which for the fleet LIST is exactly the slow-apiserver moment.
    // Letting every waiter fetch on its own then turns one slow LIST into N,
    // so the read is refused instead and the caller sees an error.
    it("an unavailable lock refuses the read without fetching", async () => {
      const { store, lock, fetch, cache } = createHarness();
      lock.unavailable = true;

      await expect(cache.read(FLEET, fetch.fn)).rejects.toBeInstanceOf(
        SnapshotCacheUnavailableError,
      );
      expect(fetch.calls).toBe(0);
      await expect(store.get(FLEET)).resolves.toBeNull();
    });

    it("a hit is still served while the lock is unavailable", async () => {
      const { lock, fetch, cache } = createHarness();
      await cache.read(FLEET, fetch.fn);
      lock.unavailable = true;

      const value = await cache.read(FLEET, fetch.fn);

      expect(value).toBe("fleet-v1");
      expect(fetch.calls).toBe(1);
    });
  });

  describe("invalidate", () => {
    it("makes the next read fetch again", async () => {
      const { fetch, cache } = createHarness();
      await cache.read(FLEET, fetch.fn);

      await cache.invalidate(FLEET);
      await cache.read(FLEET, fetch.fn);

      expect(fetch.calls).toBe(2);
    });

    it("touches only its own key", async () => {
      const { store, fetch, cache } = createHarness();
      await cache.read(FLEET, fetch.fn);
      await cache.read(OTHER, fetch.fn);

      await cache.invalidate(FLEET);

      await expect(store.get(FLEET)).resolves.toBeNull();
      await expect(store.get(OTHER)).resolves.toBe("fleet-v1");
    });

    it("swallows a failing delete", async () => {
      const { store, cache } = createHarness();
      cutConnection(store);

      await expect(cache.invalidate(FLEET)).resolves.toBeUndefined();
    });
  });
});
