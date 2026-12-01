import {
  Prompt,
  PromptMessage,
  Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { TargetServer } from "../model/target-servers.js";
import { extractToolParameters } from "./client-extension.js";
import { TargetServerNewWithoutUsage } from "./system-state.js";
import { TargetClient, isBlockedByAdmin } from "./target-client-types.js";

// Single site that pairs approved+enriched `tools` with raw `originalTools`
// so the two can't get inverted.
export function buildSystemStateToolsPayload(props: {
  approvedTools: Tool[];
  rawTools: Tool[];
  estimateTokens: (tool: Tool) => number;
}): {
  tools: TargetServerNewWithoutUsage["tools"];
  originalTools: Tool[];
} {
  const { approvedTools, rawTools, estimateTokens } = props;
  return {
    tools: approvedTools.map((tool) => ({
      ...tool,
      parameters: extractToolParameters(tool),
      estimatedTokens: estimateTokens(tool),
    })),
    originalTools: rawTools,
  };
}

export function buildSystemStatePromptsPayload(props: {
  approvedPrompts: Prompt[];
  rawPrompts: Prompt[];
  promptMessages?: Record<string, PromptMessage[]>;
}): {
  prompts: TargetServerNewWithoutUsage["prompts"];
  originalPrompts: Prompt[];
} {
  const { approvedPrompts, rawPrompts, promptMessages } = props;
  return {
    prompts: approvedPrompts.map((prompt) => ({
      name: prompt.name,
      description: prompt.description,
      arguments: prompt.arguments,
      messages: promptMessages?.[prompt.name],
    })),
    originalPrompts: rawPrompts,
  };
}

export interface PrepareForSystemStateProps {
  targetClient: TargetClient;
  estimateTokens: (tool: Tool) => number;
  approvedTools?: Tool[];
  originalTools?: Tool[];
  approvedPrompts?: Prompt[];
  originalPrompts?: Prompt[];
  promptMessages?: Record<string, PromptMessage[]>;
  displayName?: string;
}

export function prepareForSystemState(
  props: PrepareForSystemStateProps,
): TargetServerNewWithoutUsage {
  const {
    targetClient,
    estimateTokens,
    approvedTools = [],
    originalTools = [],
    approvedPrompts = [],
    originalPrompts = [],
    promptMessages,
    displayName,
  } = props;
  switch (targetClient._state) {
    case "connecting":
      return buildSystemStateEntry(
        targetClient.targetServer,
        { type: "connecting" },
        undefined,
        displayName,
      );
    case "connected":
    case "pending-auth":
      return buildSystemStateEntry(
        targetClient.targetServer,
        { type: targetClient._state },
        {
          ...buildSystemStateToolsPayload({
            approvedTools,
            rawTools: originalTools,
            estimateTokens,
          }),
          ...buildSystemStatePromptsPayload({
            approvedPrompts,
            rawPrompts: originalPrompts,
            promptMessages,
          }),
        },
        displayName,
      );
    case "pending-input":
      return buildSystemStateEntry(
        targetClient.targetServer,
        {
          type: "pending-input",
          missingEnvVars: targetClient.missingEnvVars,
        },
        undefined,
        displayName,
      );
    case "connection-failed":
      return buildSystemStateEntry(
        targetClient.targetServer,
        {
          type: "connection-failed",
          error: prepareError(targetClient.error),
          ...(isBlockedByAdmin(targetClient) && {
            reason: "blocked-by-admin" as const,
          }),
        },
        undefined,
        displayName,
      );
  }
}

function buildSystemStateEntry(
  targetServer: TargetServer,
  state: TargetServerNewWithoutUsage["state"],
  overrides?: {
    tools: TargetServerNewWithoutUsage["tools"];
    originalTools: TargetServerNewWithoutUsage["originalTools"];
    prompts: TargetServerNewWithoutUsage["prompts"];
    originalPrompts: TargetServerNewWithoutUsage["originalPrompts"];
  },
  displayName?: string,
): TargetServerNewWithoutUsage {
  const common = {
    state,
    tools: overrides?.tools ?? [],
    originalTools: overrides?.originalTools ?? [],
    prompts: overrides?.prompts ?? [],
    originalPrompts: overrides?.originalPrompts ?? [],
    ...(displayName === undefined ? {} : { displayName }),
  };
  // Per-branch construction (not a cast) so each server type is checked against
  // its own member: a new required field fails to compile until it's set here.
  switch (targetServer.type) {
    case "stdio":
      return { _type: "stdio", ...targetServer, ...common };
    case "sse":
      return { _type: "sse", ...targetServer, ...common };
    case "streamable-http":
      return { _type: "streamable-http", ...targetServer, ...common };
  }
}

export function prepareError(error: Error): {
  name: string;
  message: string;
} {
  return {
    name: error.name,
    message: error.message,
  };
}
