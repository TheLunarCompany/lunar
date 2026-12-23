// Of the grace period: 5s preStop before SIGTERM, then after the drain 5s for the final
// acked send and about 5s for teardown and exit.
const RESERVED_SECONDS = 15;

// How long each final acked send waits for the Hub, reconnect included.
export const FINAL_ACK_TIMEOUT_MS = 5_000;

// How long the last cleanup waits for logs already written to reach Loki, inside the teardown 5s.
export const LOGGER_FLUSH_TIMEOUT_MS = 2_000;

export function shutdownBudget(graceSeconds: number): { drainMs: number } {
  return { drainMs: Math.max(0, graceSeconds - RESERVED_SECONDS) * 1000 };
}
