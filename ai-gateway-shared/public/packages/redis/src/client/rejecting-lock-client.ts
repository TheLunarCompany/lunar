import { LockClientI, TryLockResult } from "./lock.js";

// Stands in for the lock of a key that cannot be encoded: every attempt
// rejects, since { acquired: false } would mean another process holds it.
export class RejectingLockClient implements LockClientI {
  constructor(private readonly error: Error) {}

  withLock<T>(_fn: () => Promise<T>): Promise<T> {
    return Promise.reject(this.error);
  }

  tryWithLock<T>(_fn: () => Promise<T>): Promise<TryLockResult<T>> {
    return Promise.reject(this.error);
  }
}
