import { z } from "zod/v4";

export const auditLogEventTypeSchema = z.enum([
  "tool_used",
  "prompt_used",
  "resource_read",
  "target_server_added",
  "target_server_removed",
  "agent_permission_updated",
  "catalog_updated",
  "behavior_updated",
]);

const auditLogLevelSchema = z.enum([
  "error",
  "warn",
  "info",
  "http",
  "verbose",
  "debug",
  "silly",
]);

export type AuditLogEventType = z.infer<typeof auditLogEventTypeSchema>;

// What MCPX records; a stored entry adds createdAt, which the store sets.
const recordedBaseSchema = z.object({ timestamp: z.coerce.date() });
const storedBaseSchema = recordedBaseSchema.extend({
  createdAt: z.coerce.date().optional(),
});

const approvedToolsChangeSchema = z.object({
  serverName: z.string(),
  addedTools: z.array(z.string()),
  removedTools: z.array(z.string()),
});

const approvedPromptsChangeSchema = z.object({
  serverName: z.string(),
  addedPrompts: z.array(z.string()),
  removedPrompts: z.array(z.string()),
});

const displayChangesSchema = z.object({
  catalogItemId: z.string(),
  serverName: z.string(),
  displayName: z.string(),
});

const toolUsedEvent = z.object({
  eventType: z.literal("tool_used"),
  payload: z.object({
    toolName: z.string(),
    targetServerName: z.string(),
    // Declared argument names only, never values; rows stored before argNames read as none.
    argNames: z.array(z.string()).default([]),
    consumerTag: z.string().optional(),
  }),
});

const promptUsedEvent = z.object({
  eventType: z.literal("prompt_used"),
  payload: z.object({
    promptName: z.string(),
    targetServerName: z.string(),
    // Declared argument names only, never values; rows stored before argNames read as none.
    argNames: z.array(z.string()).default([]),
    consumerTag: z.string().optional(),
  }),
});

const resourceReadEvent = z.object({
  eventType: z.literal("resource_read"),
  payload: z.object({
    resourceUri: z.string(),
    targetServerName: z.string(),
    consumerTag: z.string().optional(),
  }),
});

const targetServerAddedEvent = z.object({
  eventType: z.literal("target_server_added"),
  payload: z.object({ name: z.string() }),
});

const targetServerRemovedEvent = z.object({
  eventType: z.literal("target_server_removed"),
  payload: z.object({ name: z.string() }),
});

const agentPermissionUpdatedEvent = z.object({
  eventType: z.literal("agent_permission_updated"),
  payload: z.object({
    name: z.string(),
    identityType: z.enum(["consumers", "clientNames"]),
    addedServers: z.array(z.string()),
    removedServers: z.array(z.string()),
  }),
});

const catalogUpdatedEvent = z.object({
  eventType: z.literal("catalog_updated"),
  payload: z.object({
    addedServers: z.array(z.string()),
    removedServers: z.array(z.string()),
    approvedToolsChanges: z.array(approvedToolsChangeSchema),
    // Optional with a default so audit logs persisted before prompt support
    // (which lack this field) still parse on read.
    approvedPromptsChanges: z.array(approvedPromptsChangeSchema).default([]),
    displayNameChanges: z.array(displayChangesSchema).default([]),
  }),
});

const behaviorUpdatedEvent = z.object({
  eventType: z.literal("behavior_updated"),
  payload: z.object({
    featureFlags: z.object({
      strictnessRequired: z.boolean(),
      enableResourceCapability: z.boolean(),
      enablePromptCapability: z.boolean(),
      enableSkillScoping: z.boolean(),
    }),
    policies: z.object({
      logLevel: auditLogLevelSchema,
      stdioServersEnabled: z.boolean(),
      dockerInDockerEnabled: z.boolean(),
    }),
  }),
});

export const recordedAuditLogEventSchema = z.discriminatedUnion("eventType", [
  toolUsedEvent.extend(recordedBaseSchema.shape),
  promptUsedEvent.extend(recordedBaseSchema.shape),
  resourceReadEvent.extend(recordedBaseSchema.shape),
  targetServerAddedEvent.extend(recordedBaseSchema.shape),
  targetServerRemovedEvent.extend(recordedBaseSchema.shape),
  agentPermissionUpdatedEvent.extend(recordedBaseSchema.shape),
  catalogUpdatedEvent.extend(recordedBaseSchema.shape),
  behaviorUpdatedEvent.extend(recordedBaseSchema.shape),
]);
export const auditLogEntrySchema = z.discriminatedUnion("eventType", [
  toolUsedEvent.extend(storedBaseSchema.shape),
  promptUsedEvent.extend(storedBaseSchema.shape),
  resourceReadEvent.extend(storedBaseSchema.shape),
  targetServerAddedEvent.extend(storedBaseSchema.shape),
  targetServerRemovedEvent.extend(storedBaseSchema.shape),
  agentPermissionUpdatedEvent.extend(storedBaseSchema.shape),
  catalogUpdatedEvent.extend(storedBaseSchema.shape),
  behaviorUpdatedEvent.extend(storedBaseSchema.shape),
]);

export type RecordedAuditLogEvent = z.infer<typeof recordedAuditLogEventSchema>;
export type AuditLogEntry = z.infer<typeof auditLogEntrySchema>;

export const auditLogsQuerySchema = z.object({
  eventType: z
    .union([auditLogEventTypeSchema, z.array(auditLogEventTypeSchema)])
    .optional()
    .transform((v) => {
      if (v === undefined) return undefined;
      return Array.isArray(v) ? v : [v];
    }),
  limit: z.coerce.number().int().min(1).max(500).optional().default(100),
});

export type AuditLogsQuery = z.infer<typeof auditLogsQuerySchema>;

export const auditLogsResponseSchema = z.object({
  events: z.array(auditLogEntrySchema),
});

export type AuditLogsResponse = z.infer<typeof auditLogsResponseSchema>;
