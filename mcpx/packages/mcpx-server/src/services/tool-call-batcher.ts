import { Logger } from "winston";
import { BatchBuffer, FlushSend } from "@aigw/core/data";
import {
  WebappBoundPayloadOf,
  wrapInEnvelope,
  ToolCallEventInput,
  toolCallBatchAckSchema,
} from "@mcpx/webapp-protocol/messages";
import { WaitForHubSocket } from "./saved-setups-client.js";
import { sendFinalAcked } from "./final-acked-send.js";

const MAX_BUFFER_SIZE = 100;

export type ToolCallBatcher = BatchBuffer<ToolCallEventInput>;

// "hold": a socket that won't reconnect, where an emit would be discarded unsent.
export type ToolCallEmitTarget =
  | { emit(event: string, envelope: unknown): void }
  | null
  | "hold";

function toolCallEnvelope(events: ToolCallEventInput[]): unknown {
  return wrapInEnvelope({
    payload: { events } satisfies WebappBoundPayloadOf<"tool-call-batch">,
  });
}

// Periodic and size flushes: plain emits, which socket.io queues while reconnecting.
export function createToolCallBatcher(params: {
  logger: Logger;
  intervalMs: number;
  getEmitTarget: () => ToolCallEmitTarget;
}): ToolCallBatcher {
  const { logger, intervalMs, getEmitTarget } = params;
  return new BatchBuffer<ToolCallEventInput>({
    name: "tool-call-batch",
    flushIntervalMs: intervalMs,
    maxBufferSize: MAX_BUFFER_SIZE,
    logger,
    onFlush: async (events): Promise<"requeue" | void> => {
      const target = getEmitTarget();
      // Kept, so the final send or the discard warning still accounts for them.
      if (target === "hold") return "requeue";
      target?.emit("tool-call-batch", toolCallEnvelope(events));
    },
  });
}

// The final send, for flushNow: waits for an authenticated Hub and its ack, within the budget.
export function createAckedToolCallSend(params: {
  logger: Logger;
  waitForAckSocket: WaitForHubSocket;
}): FlushSend<ToolCallEventInput> {
  const { logger, waitForAckSocket } = params;
  return (events) =>
    sendFinalAcked({
      what: "tool-call batch",
      eventCount: events.length,
      logger,
      waitForSocket: waitForAckSocket,
      send: async ({ socket, timeoutMs }) => {
        const ack = await socket.emitWithAck(
          "tool-call-batch",
          toolCallEnvelope(events),
          { timeoutMs },
        );
        const parsed = toolCallBatchAckSchema.safeParse(ack);
        return parsed.success && parsed.data.success ? 0 : events.length;
      },
    });
}
