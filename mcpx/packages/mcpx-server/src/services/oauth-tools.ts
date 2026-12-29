import { CallToolResult, Tool } from "@modelcontextprotocol/server";
import { TimeoutError, withTimeout } from "@aigw/core/time";
import { normalizeServerName } from "@mcpx/toolkit-core/data";
import { NotAllowedError, NotFoundError } from "../errors.js";
import {
  DeviceSignInOutcome,
  InitiateOAuthResult,
} from "./oauth-connection-handler.js";
import {
  InternalCapabilityProvider,
  InternalToolHandler,
} from "./internal-capabilities-service.js";
import { PermissionCheck } from "./capability-resolver.js";

export const SERVICE_DELIMITER = "__";
export const AUTH_TOOL_NAME = "request_authentication_link";

// Leaves room to start a new sign-in within the MCP client's 60s timeout.
const SAVED_TOKENS_WAIT_MS = 20_000;

interface OAuthUpstreamHandler {
  initiateOAuthForServer(props: {
    targetServerName: string;
    callbackUrl?: string;
  }): Promise<InitiateOAuthResult>;
  completePendingSignIn(props: {
    serverName: string;
  }): Promise<DeviceSignInOutcome>;
  reuseOAuthByName(serverName: string): Promise<unknown>;
}

function buildAuthToolDescription(serviceName: string): string {
  return [
    `Initiates OAuth authentication for the **${serviceName}** server and returns a sign-in URL.`,
    "",
    "**When to call:**",
    `- ${serviceName} tools are unavailable because authentication is required`,
    `- A ${serviceName} tool call fails with an authentication/authorization error`,
    `- The user asks to re-authenticate or reconnect to ${serviceName}`,
    "",
    "**After calling:**",
    `1. Present the returned URL as a clickable markdown link: [Sign in to ${serviceName}](<url>)`,
    "2. Ask the user to complete sign-in in their browser",
    "3. For device-flow: also show the returned **user_code** — the user must enter it on the sign-in page",
    "4. For device-flow: once the user says they entered the code, call this tool again to finish the sign-in",
    "5. Then retry the original request — the real tools will be available",
    "",
    "**Returns:** authorization URL, and optionally a user_code for device-flow servers (e.g. GitHub).",
  ].join("\n");
}

// The registered tool name is unprefixed; the registry prefixes it with the
// owning serverName (e.g. "github__request_authentication_link"). Description
// still references the serviceName so the agent knows which server it targets.
export function buildAuthToolDefinition(serviceName: string): Tool {
  return {
    name: AUTH_TOOL_NAME,
    description: buildAuthToolDescription(serviceName),
    inputSchema: { type: "object" as const, properties: {} },
  };
}

export class OAuthToolsService implements InternalCapabilityProvider {
  constructor(
    private readonly upstreamHandler: OAuthUpstreamHandler,
    private readonly permissions: PermissionCheck,
    private readonly callbackUrl?: string,
  ) {}

  // Auth tool honors per-server permissions even though origin="internal"
  // usually bypasses permission gating.
  getInternalCapabilityRegistrations(): ReturnType<
    InternalCapabilityProvider["getInternalCapabilityRegistrations"]
  > {
    const handler: InternalToolHandler = {
      kind: "tools",
      name: AUTH_TOOL_NAME,
      isVisible: (consumer, cap) =>
        this.permissions.hasPermission({
          capabilityKind: "tools",
          serviceName: cap.serverName,
          capabilityName: AUTH_TOOL_NAME,
          clientName: consumer.clientName,
          consumerTag: consumer.consumerTag,
        }),
      handle: ({ serverName }) => this.handleAuthToolCall({ serverName }),
    };
    return { handlers: [handler], eagerRegistrations: [] };
  }

  async handleAuthToolCall(props: {
    serverName: string;
    savedTokensWaitMs?: number;
  }): Promise<CallToolResult> {
    const { serverName, savedTokensWaitMs = SAVED_TOKENS_WAIT_MS } = props;
    const targetServerName = normalizeServerName(serverName);
    // The agent may call this again after the user entered the code, as it is
    // the only tool it knows until the server connects.
    const pending = await this.upstreamHandler.completePendingSignIn({
      serverName: targetServerName,
    });
    const outcome =
      pending === "none"
        ? await this.connectWithSavedTokens({
            serverName: targetServerName,
            waitMs: savedTokensWaitMs,
          })
        : pending;
    if (outcome === "failed") {
      const text = `Could not connect to ${targetServerName} yet. Call this tool again to retry.`;
      return { content: [{ type: "text" as const, text }], isError: true };
    }
    if (outcome === "connected") {
      const text = `${targetServerName} is signed in and its tools are now available.`;
      return { content: [{ type: "text" as const, text }] };
    }
    return this.upstreamHandler
      .initiateOAuthForServer({
        targetServerName,
        callbackUrl: this.callbackUrl,
      })
      .then((result) => {
        const lines = [result.authorizationUrl];
        if (result.userCode) {
          lines.push(
            `User code: ${result.userCode}`,
            "Once the user has entered the code, call this tool again to finish the sign-in.",
          );
        }
        return { content: [{ type: "text" as const, text: lines.join("\n") }] };
      })
      .catch((error: unknown) => {
        if (
          error instanceof NotFoundError ||
          error instanceof NotAllowedError
        ) {
          return {
            content: [{ type: "text" as const, text: error.message }],
            isError: true,
          };
        }
        throw error;
      });
  }

  // A sign-in whose connect failed leaves valid tokens behind. A slow attempt
  // keeps running, so a new sign-in would race it: "failed" asks for a retry.
  private async connectWithSavedTokens(props: {
    serverName: string;
    waitMs: number;
  }): Promise<DeviceSignInOutcome> {
    return withTimeout(
      this.upstreamHandler.reuseOAuthByName(props.serverName),
      props.waitMs,
    ).then(
      () => "connected",
      (error: unknown) => (error instanceof TimeoutError ? "failed" : "none"),
    );
  }
}
