import { InternalRedisClient } from "./builder.js";

export interface IntervalGateI {
  tryAcquire(): Promise<boolean>;
}

/**
 * Fleet-wide "run roughly once per intervalS" gate. Unlike LockClient (a mutex
 * released when work finishes), the gate is never released: `SET NX EX` makes the
 * TTL itself the schedule. tryAcquire() is atomic and yields exactly one winner
 * per window; run the work only when it returns true, and poll faster than
 * intervalS. It does NOT exclude during the work, so keep intervalS above the
 * work's runtime and keep the work idempotent (for strict exclusion use a lock).
 */
export class IntervalGate implements IntervalGateI {
  constructor(
    private client: InternalRedisClient,
    private gateKey: string,
    private intervalS: number,
  ) {}

  async tryAcquire(): Promise<boolean> {
    const acquired = await this.client.set(this.gateKey, "1", {
      NX: true,
      EX: this.intervalS,
    });
    return acquired === "OK";
  }
}
