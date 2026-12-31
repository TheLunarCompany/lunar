import { randomUUID } from "crypto";
import { InternalRedisClient } from "./builder.js";

export interface WithLockOptions {
  /** Max time to wait for lock acquisition (default: 5000ms) */
  waitTimeoutMs?: number;
  /** Safety TTL for the lock - auto-releases if holder crashes (default: 30s) */
  lockTtlS?: number;
  /** Interval between acquisition retries (default: 100ms) */
  retryIntervalMs?: number;
}

export class LockAcquisitionError extends Error {
  constructor(lockKey: string, waitTimeoutMs: number) {
    super(
      `Failed to acquire lock "${lockKey}" within ${waitTimeoutMs}ms - another process is holding it`,
    );
    this.name = "LockAcquisitionError";
  }
}

const DEFAULT_WAIT_TIMEOUT_MS = 5000;
const DEFAULT_LOCK_TTL_S = 30;
const DEFAULT_RETRY_INTERVAL_MS = 100;

// Lua script for safe release: only delete if we still own the lock
// KEYS[1] = lockKey, ARGV[1] = ownerId
const RELEASE_SCRIPT = `
if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('del', KEYS[1])
else
  return 0
end
`;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Executes a function while holding a distributed lock.
 *
 * Pattern:
 * - Acquires lock with SET NX EX (atomic acquire with TTL)
 * - Executes the provided function
 * - Releases lock explicitly (Lua script ensures we only release our own lock)
 * - TTL is a safety net for crashes, not the primary release mechanism
 *
 * @param client - Redis client
 * @param lockKey - Unique key for the lock
 * @param fn - Function to execute while holding the lock
 * @param options - Lock configuration
 * @returns The result of fn()
 * @throws LockAcquisitionError if lock cannot be acquired within timeout
 */
export async function withLock<T>(
  client: InternalRedisClient,
  lockKey: string,
  fn: () => Promise<T>,
  options?: WithLockOptions,
): Promise<T> {
  const {
    waitTimeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
    lockTtlS = DEFAULT_LOCK_TTL_S,
    retryIntervalMs = DEFAULT_RETRY_INTERVAL_MS,
  } = options ?? {};

  const ownerId = randomUUID();
  const deadline = Date.now() + waitTimeoutMs;

  // Try to acquire lock - always attempt at least once
  while (true) {
    const acquired = await client.set(lockKey, ownerId, {
      NX: true,
      EX: lockTtlS,
    });

    if (acquired === "OK") {
      try {
        return await fn();
      } finally {
        // Release lock - only if we still own it
        await client.eval(RELEASE_SCRIPT, {
          keys: [lockKey],
          arguments: [ownerId],
        });
      }
    }

    if (Date.now() >= deadline) {
      throw new LockAcquisitionError(lockKey, waitTimeoutMs);
    }

    await sleep(retryIntervalMs);
  }
}

export type TryLockResult<T> =
  | { acquired: true; result: T }
  | { acquired: false };

/**
 * Interface for LockClient.
 * Useful for dependency injection and testing.
 */
export interface LockClientI {
  withLock<T>(fn: () => Promise<T>): Promise<T>;
  tryWithLock<T>(fn: () => Promise<T>): Promise<TryLockResult<T>>;
}

// The locks of a KeyedLock: one LockClient per key.
export interface KeyedLockClientI<K> {
  forKey(key: K): LockClientI;
}

/**
 * A client for executing functions under a distributed lock.
 * Lock key and options are configured at construction time.
 */
export class LockClient implements LockClientI {
  constructor(
    private client: InternalRedisClient,
    private lockKey: string,
    private options?: WithLockOptions,
  ) {}

  async withLock<T>(fn: () => Promise<T>): Promise<T> {
    return withLock(this.client, this.lockKey, fn, this.options);
  }

  // Reuses withLock with zero timeout - simpler than adding a tryOnce option and more control flow
  tryWithLock<T>(fn: () => Promise<T>): Promise<TryLockResult<T>> {
    return withLock(this.client, this.lockKey, fn, {
      ...this.options,
      waitTimeoutMs: 0,
    })
      .then((result): TryLockResult<T> => ({ acquired: true, result }))
      .catch((e): TryLockResult<T> => {
        if (e instanceof LockAcquisitionError) {
          return { acquired: false };
        }
        throw e;
      });
  }
}
