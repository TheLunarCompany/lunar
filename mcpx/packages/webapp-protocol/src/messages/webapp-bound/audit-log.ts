import {
  auditLogEventTypeSchema,
  auditLogsResponseSchema,
  recordedAuditLogEventSchema,
} from "@mcpx/shared-model";
import { z } from "zod/v4";
import { webappBoundAckSchema } from "../shared/ack.js";

// Events as MCPX records them; the database sets createdAt on insert.
export const auditLogBatchPayloadSchema = z.object({
  events: z.array(recordedAuditLogEventSchema),
});

// Empty eventTypes would match nothing, so a caller omits it for every type.
export const listAuditLogsPayloadSchema = z.object({
  eventTypes: z.array(auditLogEventTypeSchema).min(1).optional(),
  limit: z.number().int().min(1).max(500),
});

export const listAuditLogsAckSchema = webappBoundAckSchema(
  auditLogsResponseSchema.shape,
);

export const auditLogBatchAckSchema = webappBoundAckSchema({});

export type AuditLogBatchPayload = z.infer<typeof auditLogBatchPayloadSchema>;
export type AuditLogBatchAck = z.infer<typeof auditLogBatchAckSchema>;
export type ListAuditLogsPayload = z.infer<typeof listAuditLogsPayloadSchema>;
export type ListAuditLogsAck = z.input<typeof listAuditLogsAckSchema>;
