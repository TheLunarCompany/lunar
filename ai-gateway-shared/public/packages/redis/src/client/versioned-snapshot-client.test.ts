import { noOpLogger } from "@aigw/core/logging";
import {
  SnapshotChangedCallback,
  VersionedSnapshot,
  VersionedSnapshotClient,
} from "./versioned-snapshot-client.js";

// Versions are updatedAt timestamps: ISO-8601 strings whose lexicographic
// order matches chronological order, down to the microsecond.
const V1 = "2026-07-10T10:00:00.000001Z";
const V2 = "2026-07-10T10:00:00.000002Z";
const V3 = "2026-07-10T10:00:00.000003Z";
const V4 = "2026-07-10T10:00:00.000004Z";

// Test harness: controllable fetch + captured poke callback, call-order log.
function createHarness(props?: { pollIntervalMs?: number }): {
  client: VersionedSnapshotClient<string>;
  poke: (version: string) => Promise<void>;
  setFetchResult: (snapshot: VersionedSnapshot<string> | null) => void;
  failNextFetch: (error: Error) => void;
  fetchCalls: () => number;
  callOrder: string[];
  unsubscribeCalls: () => number;
} {
  let fetchResult: VersionedSnapshot<string> | null = null;
  let nextFetchError: Error | null = null;
  let fetchCount = 0;
  let unsubscribeCount = 0;
  const callOrder: string[] = [];
  let onPoke: (version: string) => Promise<void> = () => Promise.resolve();

  const client = new VersionedSnapshotClient<string>({
    fetch: () => {
      callOrder.push("fetch");
      fetchCount++;
      if (nextFetchError) {
        const error = nextFetchError;
        nextFetchError = null;
        return Promise.reject(error);
      }
      return Promise.resolve(fetchResult);
    },
    subscribeToPokes: (callback) => {
      callOrder.push("subscribe");
      onPoke = callback;
      return Promise.resolve();
    },
    unsubscribe: () => {
      unsubscribeCount++;
      return Promise.resolve();
    },
    pollIntervalMs: props?.pollIntervalMs ?? 60_000,
    logger: noOpLogger,
  });

  return {
    client,
    poke: (version) => onPoke(version),
    setFetchResult: (snapshot) => {
      fetchResult = snapshot;
    },
    failNextFetch: (error) => {
      nextFetchError = error;
    },
    fetchCalls: () => fetchCount,
    callOrder,
    unsubscribeCalls: () => unsubscribeCount,
  };
}

describe("VersionedSnapshotClient", () => {
  describe("start", () => {
    it("applies the initial snapshot", async () => {
      const harness = createHarness();
      harness.setFetchResult({ version: V1, value: "a" });

      await harness.client.start();

      expect(harness.client.current()).toBe("a");
      expect(harness.client.version()).toBe(V1);
      await harness.client.stop();
    });

    it("subscribes before the initial fetch", async () => {
      const harness = createHarness();
      harness.setFetchResult({ version: V1, value: "a" });

      await harness.client.start();

      expect(harness.callOrder).toEqual(["subscribe", "fetch"]);
      await harness.client.stop();
    });

    it("tolerates a not-yet-materialized snapshot (null fetch)", async () => {
      const harness = createHarness();
      harness.setFetchResult(null);

      await harness.client.start();

      expect(harness.client.current()).toBeUndefined();
      expect(harness.client.version()).toBeUndefined();
      await harness.client.stop();
    });

    it("fails loud when the initial fetch throws", async () => {
      const harness = createHarness();
      harness.failNextFetch(new Error("redis down"));

      await expect(harness.client.start()).rejects.toThrow("redis down");
    });

    it("calls all subscribers with the version on initial snapshot load", async () => {
      const harness = createHarness();
      harness.setFetchResult({ version: V1, value: "a" });
      const sub1 = createSubscriberStub();
      const sub2 = createSubscriberStub();
      harness.client.subscribeToChanges(sub1.callback);
      harness.client.subscribeToChanges(sub2.callback);

      await harness.client.start();

      expect(sub1.wasCalledWith).toEqual([V1]);
      expect(sub2.wasCalledWith).toEqual([V1]);
      await harness.client.stop();
    });

    it("does not call a subscriber registered after start for the initial snapshot retroactive", async () => {
      const harness = createHarness();
      harness.setFetchResult({ version: V1, value: "a" });
      await harness.client.start();

      const sub = createSubscriberStub();
      harness.client.subscribeToChanges(sub.callback);

      expect(sub.wasCalledWith).toEqual([]);
      await harness.client.stop();
    });
  });

  describe("poke handling", () => {
    it("refreshes on a newer version", async () => {
      const harness = createHarness();
      harness.setFetchResult({ version: V1, value: "a" });
      await harness.client.start();

      harness.setFetchResult({ version: V2, value: "b" });
      await harness.poke(V2);

      expect(harness.client.current()).toBe("b");
      expect(harness.client.version()).toBe(V2);
      await harness.client.stop();
    });

    it("ignores a poke with the current version (no fetch)", async () => {
      const harness = createHarness();
      harness.setFetchResult({ version: V1, value: "a" });
      await harness.client.start();
      const fetchesAfterStart = harness.fetchCalls();

      await harness.poke(V1); // poke with the same version

      expect(harness.fetchCalls()).toBe(fetchesAfterStart);
      await harness.client.stop();
    });

    it("ignores a stale out-of-order poke (no fetch)", async () => {
      const harness = createHarness();
      harness.setFetchResult({ version: V2, value: "b" });
      await harness.client.start();
      const fetchesAfterStart = harness.fetchCalls();

      await harness.poke(V1); // poke with an older version

      expect(harness.fetchCalls()).toBe(fetchesAfterStart);
      expect(harness.client.current()).toBe("b");
      await harness.client.stop();
    });

    it("refreshes on poke when no snapshot is held yet", async () => {
      const harness = createHarness();
      harness.setFetchResult(null);
      await harness.client.start();

      harness.setFetchResult({ version: V1, value: "a" });
      await harness.poke(V1);

      expect(harness.client.current()).toBe("a");
      await harness.client.stop();
    });

    it("does not swap when the fetched snapshot is older than held (race guard)", async () => {
      // A poke can arrive for v3 while the fetch races a concurrent v2 write:
      // whatever lands, only strictly newer versions swap.
      const harness = createHarness();
      harness.setFetchResult({ version: V3, value: "c" });
      await harness.client.start();

      harness.setFetchResult({ version: V2, value: "b" });
      await harness.poke(V4); // poke said v4, but de-facto fetch returned v2

      expect(harness.client.current()).toBe("c");
      expect(harness.client.version()).toBe(V3);
      await harness.client.stop();
    });

    it("swallows a poke-triggered refresh failure and recovers on the next poke", async () => {
      const harness = createHarness();
      harness.setFetchResult({ version: V1, value: "a" });
      await harness.client.start();

      harness.failNextFetch(new Error("transient"));
      await expect(harness.poke(V2)).resolves.toBeUndefined();
      expect(harness.client.current()).toBe("a");

      harness.setFetchResult({ version: V2, value: "b" });
      await harness.poke(V2);
      expect(harness.client.current()).toBe("b");
      await harness.client.stop();
    });

    it("calls all subscribers with the new version on poke-triggered refresh", async () => {
      const harness = createHarness();
      harness.setFetchResult({ version: V1, value: "a" });
      const sub1 = createSubscriberStub();
      const sub2 = createSubscriberStub();
      harness.client.subscribeToChanges(sub1.callback);
      harness.client.subscribeToChanges(sub2.callback);
      await harness.client.start();

      harness.setFetchResult({ version: V2, value: "b" });
      await harness.poke(V2);

      expect(sub1.wasCalledWith).toEqual([V1, V2]);
      expect(sub2.wasCalledWith).toEqual([V1, V2]);
      await harness.client.stop();
    });
  });

  describe("poll backstop", () => {
    it("picks up a missed update on the next poll tick", async () => {
      const harness = createHarness({ pollIntervalMs: 10 });
      harness.setFetchResult({ version: V1, value: "a" });
      await harness.client.start();

      // Simulate a missed poke: the snapshot advanced, no poke arrived.
      harness.setFetchResult({ version: V2, value: "b" });
      await waitFor(() => harness.client.version() === V2);

      expect(harness.client.current()).toBe("b");
      await harness.client.stop();
    });

    it("survives a failing poll tick and recovers on the next", async () => {
      const harness = createHarness({ pollIntervalMs: 10 });
      harness.setFetchResult({ version: V1, value: "a" });
      await harness.client.start();

      harness.failNextFetch(new Error("transient"));
      harness.setFetchResult({ version: V2, value: "b" });
      await waitFor(() => harness.client.version() === V2);

      expect(harness.client.current()).toBe("b");
      await harness.client.stop();
    });

    it("calls subscribers when a missed update is picked up by the poll", async () => {
      const harness = createHarness({ pollIntervalMs: 10 });
      harness.setFetchResult({ version: V1, value: "a" });
      const sub = createSubscriberStub();
      harness.client.subscribeToChanges(sub.callback);
      await harness.client.start();

      harness.setFetchResult({ version: V2, value: "b" });
      await waitFor(() => sub.wasCalledWith.includes(V2));

      expect(sub.wasCalledWith).toEqual([V1, V2]);
      await harness.client.stop();
    });
  });

  describe("stop", () => {
    it("unsubscribes and stops polling", async () => {
      const harness = createHarness({ pollIntervalMs: 10 });
      harness.setFetchResult({ version: V1, value: "a" });
      await harness.client.start();

      await harness.client.stop();
      expect(harness.unsubscribeCalls()).toBe(1);

      const fetchesAfterStop = harness.fetchCalls();
      await sleep(50);
      expect(harness.fetchCalls()).toBe(fetchesAfterStop);
    });

    it("keeps serving the last snapshot after stop", async () => {
      const harness = createHarness();
      harness.setFetchResult({ version: V1, value: "a" });
      await harness.client.start();

      await harness.client.stop();

      expect(harness.client.current()).toBe("a");
    });
  });
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Poll-based wait: the poll timer is real, so tests wait for its effect
// instead of sleeping a fixed amount.
async function waitFor(
  condition: () => boolean,
  timeoutMs = 1_000,
): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("waitFor: condition not met within timeout");
    }
    await sleep(5);
  }
}
function createSubscriberStub(): {
  callback: SnapshotChangedCallback;
  wasCalledWith: string[];
} {
  const wasCalledWith: string[] = [];
  return {
    callback: (version: string) => {
      wasCalledWith.push(version);
    },
    wasCalledWith,
  };
}
