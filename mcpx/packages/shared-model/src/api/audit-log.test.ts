import { describe, expect, it } from "@jest/globals";
import {
  auditLogEntrySchema,
  recordedAuditLogEventSchema,
} from "./audit-log.js";

const timestamp = "2026-12-09T10:00:00.000Z";
const createdAt = "2026-12-09T10:00:01.000Z";

describe("auditLogEntrySchema argNames", () => {
  it("keeps the argument names a row carries", () => {
    const parsed = auditLogEntrySchema.parse({
      timestamp,
      createdAt,
      eventType: "tool_used",
      payload: {
        toolName: "echo",
        targetServerName: "echo-service",
        argNames: ["message"],
      },
    });

    expect(parsed.payload).toEqual({
      toolName: "echo",
      targetServerName: "echo-service",
      argNames: ["message"],
    });
  });

  it("reads a tool_used row stored without argNames, dropping any old args values", () => {
    const parsed = auditLogEntrySchema.parse({
      timestamp,
      createdAt,
      eventType: "tool_used",
      payload: {
        toolName: "echo",
        targetServerName: "echo-service",
        args: { message: "secret" },
      },
    });

    expect(parsed.payload).toEqual({
      toolName: "echo",
      targetServerName: "echo-service",
      argNames: [],
    });
  });

  it("reads a prompt_used row stored without argNames", () => {
    const parsed = auditLogEntrySchema.parse({
      timestamp,
      createdAt,
      eventType: "prompt_used",
      payload: {
        promptName: "greet",
        targetServerName: "prompts",
        args: { name: "secret" },
      },
    });

    expect(parsed.payload).toEqual({
      promptName: "greet",
      targetServerName: "prompts",
      argNames: [],
    });
  });
});

describe("recordedAuditLogEventSchema argNames", () => {
  it("accepts a tool_used event without argNames as having none", () => {
    const parsed = recordedAuditLogEventSchema.parse({
      timestamp,
      eventType: "tool_used",
      payload: { toolName: "echo", targetServerName: "echo-service" },
    });

    expect(parsed.payload).toEqual({
      toolName: "echo",
      targetServerName: "echo-service",
      argNames: [],
    });
  });
});
