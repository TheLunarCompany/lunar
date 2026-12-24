import z from "zod/v4";
import { webappBoundAckSchema } from "../shared/ack.js";

export const toolCallErrorType = z.enum(["tool_error", "call_failed"]);

export const toolCallEventSchema = z.object({
  timestamp: z.coerce.date(),
  serverName: z.string(),
  toolName: z.string(),
  clientName: z.string().optional(),
  consumerTag: z.string().optional(),
  durationMs: z.number(),
  errorType: toolCallErrorType.nullable(),
  catalogItemId: z.uuid().optional(),
});

export const toolCallBatchPayloadSchema = z.object({
  events: z.array(toolCallEventSchema),
});

export const toolCallBatchAckSchema = webappBoundAckSchema({});

export type ToolCallErrorType = z.infer<typeof toolCallErrorType>;
export type ToolCallEvent = z.infer<typeof toolCallEventSchema>;
export type ToolCallEventInput = z.input<typeof toolCallEventSchema>;
export type ToolCallBatchPayload = z.infer<typeof toolCallBatchPayloadSchema>;
export type ToolCallBatchAck = z.infer<typeof toolCallBatchAckSchema>;
