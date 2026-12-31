import { loggableError } from "@aigw/core/logging";
import { type Logger } from "winston";

// A snapshot some single writer materializes into Redis, stamped with a
// monotonically increasing, lexicographically comparable version (e.g. an
// ISO-8601 timestamp — string, not number, to keep sub-millisecond precision).
export interface VersionedSnapshot<T> {
  version: string;
  value: T;
}

export type SnapshotChangedCallback = (version: string) => void;

export interface VersionedSnapshotClientProps<T> {
  // Fetch the current snapshot (e.g. ResourceRedisClient.get). Null = not
  // materialized yet.
  fetch: () => Promise<VersionedSnapshot<T> | null>;
  // Subscribe to pokes: content-free notifications carrying only the new
  // version. A poke says "go pull" — it is never applied as data, so a stale
  // or reordered poke can't corrupt anything; a newer version only triggers
  // a refresh.
  subscribeToPokes: (
    onPoke: (version: string) => Promise<void>,
  ) => Promise<void>;
  unsubscribe: () => Promise<void>;
  // Backstop for missed pokes (pub/sub is at-most-once): periodic refresh
  // guarantees eventual consistency regardless of missed messages.
  pollIntervalMs: number;
  logger: Logger;
}

// Keeps an in-memory copy of a versioned Redis snapshot fresh: fetch on start,
// refresh on poke (version-guarded), periodic refresh as backstop. Swaps
// happen only on a strictly newer version, so out-of-order pokes can't move
// the snapshot backwards.
export class VersionedSnapshotClient<T> {
  private snapshot: VersionedSnapshot<T> | undefined;
  private pollTimer: NodeJS.Timeout | undefined;
  private subscribers: Set<SnapshotChangedCallback> = new Set();

  constructor(private readonly props: VersionedSnapshotClientProps<T>) {}

  // Subscribe first, then fetch: a write landing during the initial fetch
  // produces a poke that triggers a refresh, so nothing is missed. The
  // version guard dedups if the fetch already returned the newer snapshot.
  async start(): Promise<void> {
    // A failed poke-triggered refresh is recoverable (the poll backstop will
    // retry), so it's caught here — not left to the subscriber's error
    // handling, which the wiring may not provide.
    await this.props.subscribeToPokes(async (version) => {
      if (this.snapshot && version <= this.snapshot.version) return;
      await this.safeRefresh("poke");
    });
    await this.refresh();
    this.pollTimer = setInterval(
      () => void this.safeRefresh("poll"),
      this.props.pollIntervalMs,
    );
  }

  async stop(): Promise<void> {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = undefined;
    await this.props.unsubscribe();
  }

  current(): T | undefined {
    return this.snapshot?.value;
  }

  version(): string | undefined {
    return this.snapshot?.version;
  }

  // Throws on fetch failure: start() must fail loud when the snapshot can't
  // be read. The poll path wraps it via safeRefresh.
  async refresh(): Promise<void> {
    const fetched = await this.props.fetch();
    if (!fetched) return;
    if (this.snapshot && fetched.version <= this.snapshot.version) return;
    this.snapshot = fetched;
    this.props.logger.info("VersionedSnapshotClient: snapshot swapped", {
      version: fetched.version,
    });
    for (const callback of this.subscribers) {
      callback(fetched.version);
    }
  }

  subscribeToChanges(callback: SnapshotChangedCallback): void {
    this.subscribers.add(callback);
  }

  private async safeRefresh(trigger: "poke" | "poll"): Promise<void> {
    try {
      await this.refresh();
    } catch (e) {
      this.props.logger.warn(
        `VersionedSnapshotClient: ${trigger} refresh failed`,
        loggableError(e),
      );
    }
  }
}
