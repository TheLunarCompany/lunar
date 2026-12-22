import { Logger } from "winston";
import { FINAL_ACK_TIMEOUT_MS } from "./shutdown-budget.js";

// The last send before exit: waits for an authenticated Hub, then sends with an ack, all
// within FINAL_ACK_TIMEOUT_MS. No Hub hands the rows back; a missing ack only warns.
export async function sendFinalAcked<S>(params: {
  what: string;
  eventCount: number;
  logger: Logger;
  waitForSocket: (params: { timeoutMs: number }) => Promise<S | null>;
  // Resolves to the number of events the Hub did not ack.
  send: (params: { socket: S; timeoutMs: number }) => Promise<number>;
}): Promise<"requeue" | void> {
  const { what, eventCount, logger, waitForSocket, send } = params;
  const deadline = Date.now() + FINAL_ACK_TIMEOUT_MS;
  const socket = await waitForSocket({ timeoutMs: FINAL_ACK_TIMEOUT_MS });
  // No plain fallback: an unsent emit is discarded at the disconnect that follows.
  if (!socket) {
    logger.warn(
      `Final ${what} not sent yet: Hub not authenticated, kept for the next flush`,
      { eventCount },
    );
    return "requeue";
  }
  const unacked = await send({
    socket,
    timeoutMs: Math.max(0, deadline - Date.now()),
  }).catch(() => eventCount);
  if (unacked > 0) {
    logger.warn(`Final ${what} not acked by Hub`, { eventCount: unacked });
  }
}
