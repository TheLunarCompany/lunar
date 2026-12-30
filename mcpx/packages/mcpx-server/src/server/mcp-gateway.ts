import { loggableError } from "@aigw/core/logging";
import { measureNonFailable, withTimeout } from "@aigw/core/time";
import {
  Server,
  CallToolRequest,
  Prompt,
  Resource,
  ServerCapabilities,
  Tool,
  ServerContext,
  CallToolResult,
} from "@modelcontextprotocol/server";
import { Logger } from "winston";
import { env } from "../env.js";
import { AuditLogEvent } from "../model/audit-log-type.js";
import { declaredArgNames } from "../services/audit-log/declared-arg-names.js";
import { Services } from "../services/services.js";
import { TokenExpiredError } from "../errors.js";
import { enabledCapabilityKinds } from "../services/capability-registry.js";
import {
  ActiveCapability,
  ConsumerContext,
  ResolvedToolCall,
  serverNameFromPrefix,
  UnavailableReason,
} from "../services/capability-resolver.js";
import {
  HiddenInternalCapabilityError,
  UnknownInternalCapabilityError,
} from "../services/internal-capabilities-service.js";
import { BehaviorSetting } from "../services/behavior-service.js";
import { isPingUnsupportedError } from "../services/session-liveness.js";
const MIN_PROTOCOL_VERSION_FOR_KEEPALIVE = "2025-11-25";
const MAX_KEEPALIVE_TIMEOUT_RATIO = 0.8;
// One slow server must not hold back the tools of all the others.
const LIST_TOOLS_SIGN_IN_WAIT_MS = 5_000;
type SendRequest = ServerContext["mcpReq"]["send"];
type SendNotification = ServerContext["mcpReq"]["notify"];

// A function to get the server instance for a given session.
// If `shouldReturnEmptyServer` is true, it returns an empty server instance.
// This is done in order to handle a hack in `mcp-remote`,
// which is currently the recommended way to connect to the MCPX server
// from clients that support STDIO transport only.
export async function getServer(
  services: Services,
  logger: Logger,
  shouldReturnEmptyServer: boolean,
): Promise<Server> {
  const enabledKinds = enabledCapabilityKinds({
    enableSkillScoping: env.ENABLE_SKILL_SCOPING,
    enablePromptCapability: env.ENABLE_PROMPT_CAPABILITY,
    enableResourceCapability: services.behaviorService.get(
      BehaviorSetting.ENABLE_RESOURCE_CAPABILITY,
    ),
  });
  const capabilities: ServerCapabilities = {};
  for (const kind of enabledKinds) {
    capabilities[kind] = { listChanged: true };
  }
  const server = new Server(
    { name: "mcpx", version: "1.0.0" },
    { capabilities },
  );
  if (shouldReturnEmptyServer) {
    return server;
  }

  server.setRequestHandler("tools/list", async (_request, { sessionId }) => {
    logger.info("ListToolsRequest received", { sessionId });
    // On timeout the check keeps running, and list_changed announces its tools.
    await withTimeout(
      services.upstreamHandler.checkPendingSignIns(),
      LIST_TOOLS_SIGN_IN_WAIT_MS,
    ).catch((error) => {
      logger.debug("Listing tools before the sign-in check finished", {
        error: loggableError(error),
      });
    });
    const consumer = services.sessions.getConsumerContext(sessionId);

    const tools: Tool[] = listVisibleDefinitions(
      services.capabilityResolver.getPermittedTools(consumer),
      consumer,
      (cap, consumer) =>
        services.internalCapabilities.visibleToolForListing(cap, consumer),
    );

    if (logger.isSillyEnabled()) {
      logger.debug("ListToolsRequest response", { tools });
    } else {
      logger.debug("ListToolsRequest response", { toolCount: tools.length });
    }
    return { tools };
  });

  if (enabledKinds.includes("prompts")) {
    server.setRequestHandler(
      "prompts/list",
      async (_request, { sessionId }) => {
        logger.info("ListPromptsRequest received", { sessionId });
        const consumer = services.sessions.getConsumerContext(sessionId);
        const prompts: Prompt[] = listVisibleDefinitions(
          services.capabilityResolver.getPermittedPrompts(consumer),
          consumer,
          (cap, consumer) =>
            services.internalCapabilities.visiblePromptForListing(
              cap,
              consumer,
            ),
        );
        logger.debug("ListPromptsRequest response", {
          promptCount: prompts.length,
        });
        return { prompts };
      },
    );

    server.setRequestHandler("prompts/get", async (request, { sessionId }) => {
      logger.info("GetPromptRequest received", {
        sessionId,
        name: request.params.name,
      });
      const consumer = services.sessions.getConsumerContext(sessionId);
      const resolved = services.capabilityResolver.resolvePromptGet(
        request.params.name,
        consumer,
      );
      if (!resolved.ok) {
        throw makeUnavailableError(
          "Prompt",
          request.params.name,
          resolved.reason,
        );
      }
      const { entry } = resolved;
      const session = sessionId
        ? services.sessions.getSession(sessionId)
        : undefined;
      // Internal prompts (skills as /slash) get their messages locally; upstream
      // prompts forward to the owning server, like CallTool.
      const result =
        entry.origin === "internal"
          ? services.internalCapabilities.dispatchPrompt(entry, consumer)
          : await services.upstreamHandler.getPrompt(entry.serverName, {
              ...request.params,
              name: entry.capabilityName,
              _meta: withCallerAuthorization(
                request.params._meta,
                session?.metadata.authorization,
              ),
            });
      if (!result) {
        throw makeUnavailableError("Prompt", request.params.name, "unknown");
      }
      services.systemStateTracker.recordPromptGet({
        targetServerName: entry.serverName,
        promptName: entry.capabilityName,
        sessionId,
      });
      const promptUsedEvent: AuditLogEvent = {
        eventType: "prompt_used",
        payload: {
          promptName: entry.capabilityName,
          targetServerName: entry.serverName,
          argNames: declaredArgNames({
            args: request.params.arguments,
            declared: (entry.definition.arguments ?? []).map((a) => a.name),
          }),
          consumerTag: consumer.consumerTag || undefined,
        },
      };
      services.auditLog.log(promptUsedEvent);
      return result;
    });
  }

  if (enabledKinds.includes("resources")) {
    server.setRequestHandler(
      "resources/list",
      async (_request, { sessionId }) => {
        logger.info("ListResourcesRequest received", { sessionId });
        const consumer = services.sessions.getConsumerContext(sessionId);
        const resources: Resource[] = listVisibleDefinitions(
          services.capabilityResolver.getPermittedResources(consumer),
          consumer,
          (cap, consumer) =>
            services.internalCapabilities.visibleResourceForListing(
              cap,
              consumer,
            ),
        );
        logger.debug("ListResourcesRequest response", {
          resourceCount: resources.length,
        });
        return { resources };
      },
    );

    server.setRequestHandler(
      "resources/read",
      async (request, { sessionId }) => {
        logger.info("ReadResourceRequest received", {
          sessionId,
          uri: request.params.uri,
        });
        const consumer = services.sessions.getConsumerContext(sessionId);
        const resolved = services.capabilityResolver.resolveResourceRead(
          request.params.uri,
          consumer,
        );
        if (!resolved.ok) {
          throw makeUnavailableError(
            "Resource",
            request.params.uri,
            resolved.reason,
          );
        }
        const { entry } = resolved;
        // Only internal-origin resources exist today; an upstream resource
        // would forward to entry.serverName, like GetPrompt.
        const result =
          entry.origin === "internal"
            ? services.internalCapabilities.dispatchResource(entry, consumer)
            : undefined;
        if (!result) {
          throw makeUnavailableError("Resource", request.params.uri, "unknown");
        }
        const resourceReadEvent: AuditLogEvent = {
          eventType: "resource_read",
          payload: {
            resourceUri: entry.capabilityName,
            targetServerName: entry.serverName,
            consumerTag: consumer.consumerTag || undefined,
          },
        };
        services.auditLog.log(resourceReadEvent);
        return result;
      },
    );
  }

  server.setRequestHandler(
    "tools/call",
    async (request, { sessionId, mcpReq }) => {
      const session = sessionId
        ? services.sessions.getSession(sessionId)
        : undefined;
      const keepaliveStopper = setupDownstreamKeepalive({
        request,
        supportsKeepalive: supportsDownstreamKeepalive(services, sessionId),
        supportsPing: supportsDownstreamPing(services, sessionId),
        sendNotification: mcpReq.notify,
        sendRequest: mcpReq.send,
        signal: mcpReq.signal,
        onPingAnswered: sessionId
          ? (): void => services.sessions.liveness.recordPingAnswered(sessionId)
          : undefined,
        onPingUnsupported: sessionId
          ? (): void =>
              services.sessions.liveness.markPingUnsupported(sessionId)
          : undefined,
        logger,
      });
      const consumerTag = session?.metadata.consumerTag;
      const clientName = session?.metadata.clientInfo.name;

      try {
        return await executeToolCall({
          services,
          sessionId,
          request,
          clientName,
          consumerTag,
          authorization: session?.metadata.authorization,
        });
      } finally {
        keepaliveStopper();
      }
    },
  );

  return server;
}

function supportsDownstreamPing(
  services: Services,
  sessionId: string | undefined,
): boolean {
  if (!sessionId) {
    return true;
  }
  return (
    services.sessions.getSession(sessionId)?.liveness?.pingSupport !==
    "unsupported"
  );
}

function supportsDownstreamKeepalive(
  services: Services,
  sessionId: string | undefined,
): boolean {
  if (!sessionId) {
    return false;
  }
  const session = services.sessions.getSession(sessionId);
  const protocolVersion = session?.metadata.clientInfo.protocolVersion;
  return isProtocolVersionAtLeast(
    protocolVersion,
    MIN_PROTOCOL_VERSION_FOR_KEEPALIVE,
  );
}

function getProgressToken(
  request: CallToolRequest,
): string | number | undefined {
  const meta = request.params?._meta ?? undefined;
  const token = meta?.progressToken;
  if (typeof token === "string" || typeof token === "number") {
    return token;
  }
  return undefined;
}

function setupDownstreamKeepalive(options: {
  request: CallToolRequest;
  supportsKeepalive: boolean;
  supportsPing: boolean;
  sendNotification?: SendNotification;
  sendRequest?: SendRequest;
  signal?: AbortSignal;
  onPingAnswered?: () => void;
  onPingUnsupported?: () => void;
  logger?: Logger;
}): () => void {
  const {
    request,
    supportsKeepalive,
    supportsPing,
    sendNotification,
    sendRequest,
    signal,
    onPingAnswered,
    onPingUnsupported,
    logger,
  } = options;

  if (!supportsKeepalive || env.DOWNSTREAM_KEEPALIVE_INTERVAL_MS <= 0) {
    return () => {};
  }

  const progressToken = getProgressToken(request);
  const shouldUseProgress = progressToken !== undefined && !!sendNotification;
  const shouldUsePing = !shouldUseProgress && supportsPing && !!sendRequest;
  if (!shouldUseProgress && !shouldUsePing) {
    return () => {};
  }

  let keepaliveInFlight = false;
  let progressCounter = 0;
  let interval: ReturnType<typeof setInterval> | undefined;

  const stop = (): void => {
    if (!interval) {
      return;
    }
    clearInterval(interval);
    interval = undefined;
  };

  const sendKeepalive = async (): Promise<void> => {
    if (keepaliveInFlight) {
      return;
    }
    keepaliveInFlight = true;
    try {
      if (
        shouldUseProgress &&
        progressToken !== undefined &&
        sendNotification
      ) {
        progressCounter += 1;
        await sendNotification({
          method: "notifications/progress",
          params: {
            progressToken,
            progress: progressCounter,
          },
        });
        return;
      }
      const timeout = Math.floor(
        env.DOWNSTREAM_KEEPALIVE_INTERVAL_MS * MAX_KEEPALIVE_TIMEOUT_RATIO,
      );
      await sendRequest?.(
        { method: "ping" },
        {
          timeout,
        },
      )
        .then(() => onPingAnswered?.())
        .catch((error) => {
          if (isPingUnsupportedError(error)) {
            onPingUnsupported?.();
            stop();
          }
        });
    } catch (error) {
      logger?.debug("Downstream keepalive failed", {
        error: loggableError(error),
      });
    } finally {
      keepaliveInFlight = false;
    }
  };

  interval = setInterval(() => {
    void sendKeepalive();
  }, env.DOWNSTREAM_KEEPALIVE_INTERVAL_MS);

  if (signal) {
    signal.addEventListener("abort", stop, { once: true });
  }

  return stop;
}

// A server waiting for a device sign-in has no tools yet, so an unknown tool may
// become available once its sign-in is checked.
async function resolveToolCall(props: {
  services: Services;
  toolName: string;
  consumer: ConsumerContext;
}): Promise<ResolvedToolCall> {
  const { services, toolName, consumer } = props;
  const resolved = services.capabilityResolver.resolveToolCall(
    toolName,
    consumer,
  );
  if (resolved.ok || resolved.reason !== "unknown") return resolved;
  const outcome = await services.upstreamHandler.completePendingSignIn({
    serverName: serverNameFromPrefix(toolName),
  });
  return outcome === "connected"
    ? services.capabilityResolver.resolveToolCall(toolName, consumer)
    : resolved;
}

async function executeToolCall(options: {
  services: Services;
  sessionId: string | undefined;
  request: CallToolRequest;
  clientName: string | undefined;
  consumerTag: string | undefined;
  authorization: string | undefined;
}): Promise<CallToolResult> {
  const {
    services,
    sessionId,
    request,
    consumerTag,
    clientName,
    authorization,
  } = options;

  const resolved = await resolveToolCall({
    services,
    toolName: request.params.name,
    consumer: { consumerTag, clientName },
  });
  if (!resolved.ok) {
    throw makeUnavailableError("Tool", request.params.name, resolved.reason);
  }
  const { entry } = resolved;

  return services.systemStateTracker.trackActiveCall(() => {
    if (entry.origin === "internal") {
      return services.internalCapabilities
        .dispatchTool(entry, request.params.arguments ?? {}, {
          consumerTag,
          clientName,
        })
        .catch((e: unknown) => {
          if (
            e instanceof HiddenInternalCapabilityError ||
            e instanceof UnknownInternalCapabilityError
          ) {
            throw makeUnavailableError("Tool", request.params.name, "unknown");
          }
          throw e;
        });
    }

    return executeUpstreamToolCall({
      services,
      sessionId,
      request,
      serverName: entry.serverName,
      capabilityName: entry.capabilityName,
      argNames: declaredArgNames({
        args: request.params.arguments,
        declared: Object.keys(entry.definition.inputSchema.properties ?? {}),
      }),
      clientName,
      consumerTag,
      authorization,
    });
  });
}

function executeUpstreamToolCall(options: {
  services: Services;
  sessionId: string | undefined;
  request: CallToolRequest;
  serverName: string;
  capabilityName: string;
  argNames: string[];
  clientName: string | undefined;
  consumerTag: string | undefined;
  authorization: string | undefined;
}): Promise<CallToolResult> {
  const {
    services,
    sessionId,
    request,
    serverName,
    capabilityName,
    argNames,
    clientName,
    consumerTag,
    authorization,
  } = options;

  return measureNonFailable(async () => {
    const result = await services.upstreamHandler
      .callTool(serverName, {
        ...request.params,
        name: capabilityName,
        _meta: withCallerAuthorization(request.params._meta, authorization),
      })
      .catch((e: unknown) => {
        if (e instanceof TokenExpiredError) {
          return {
            content: [{ type: "text" as const, text: e.message }],
            isError: true,
          };
        }
        throw e;
      });

    services.systemStateTracker.recordToolCall({
      targetServerName: serverName,
      toolName: capabilityName,
      sessionId,
    });
    const toolUsedEvent: AuditLogEvent = {
      eventType: "tool_used",
      payload: {
        toolName: capabilityName,
        targetServerName: serverName,
        argNames,
        consumerTag: consumerTag || undefined,
      },
    };
    services.auditLog.log(toolUsedEvent);

    return result;
  }).then((measureToolCallResult) => {
    const sessionMeta = sessionId
      ? services.sessions.getSession(sessionId)?.metadata
      : undefined;

    const isError =
      !measureToolCallResult.success ||
      // Type inference for `.isError` fails, but it is indeed a boolean
      Boolean(measureToolCallResult.result.isError);

    const agentLabel = consumerTag ?? clientName ?? "unidentified_agent";

    const labels: Record<string, string> = {
      tool_name: capabilityName,
      error: isError.toString(),
      agent: agentLabel,
      llm: sessionMeta?.llm?.provider ?? "unknown",
      model: sessionMeta?.llm?.modelId ?? "unknown",
    };

    services.metricRecorder.recordToolCallDuration(
      measureToolCallResult.duration,
      labels,
    );

    services.hubService.recordToolCall({
      serverName,
      toolName: capabilityName,
      clientName,
      consumerTag,
      durationMs: measureToolCallResult.duration,
      isError,
      isCallFailure: !measureToolCallResult.success,
    });

    if (measureToolCallResult.success) {
      return measureToolCallResult.result;
    }
    return Promise.reject(measureToolCallResult.error);
  });
}

// One list-response shape for all kinds: upstream entries arrive already
// permission-filtered by the resolver; internal entries defer to their
// handler's per-consumer visibility (which may also enrich the definition).
function listVisibleDefinitions<T>(
  caps: ActiveCapability<T>[],
  consumer: ConsumerContext,
  visibleForListing: (
    cap: ActiveCapability<T>,
    consumer: ConsumerContext,
  ) => T | undefined,
): T[] {
  return caps.flatMap((cap) => {
    if (cap.origin !== "internal") return [cap.definition];
    const visible = visibleForListing(cap, consumer);
    return visible ? [visible] : [];
  });
}

// Single mapping site for wire-level error strings. IT test asserts on
// `/not available/i`.
function makeUnavailableError(
  kind: "Tool" | "Prompt" | "Resource",
  name: string,
  reason: UnavailableReason,
): Error {
  switch (reason) {
    case "permission-denied":
      return new Error("Permission denied");
    case "server-inactive":
      return new Error(`${kind} ${name} is not available (server inactive)`);
    case "unknown":
      return new Error(`${kind} ${name} is not available`);
    default: {
      // Exhaustiveness check — new UnavailableReason variants force a compile
      // error here.
      const _exhaustive: never = reason;
      throw new Error(`Unhandled reason: ${String(_exhaustive)}`);
    }
  }
}

function isProtocolVersionAtLeast(
  version: string | undefined,
  minimumVersion: string,
): boolean {
  if (!version) {
    return false;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(version)) {
    return false;
  }
  return version >= minimumVersion;
}

type RequestMeta = CallToolRequest["params"]["_meta"];

function withCallerAuthorization(
  meta: RequestMeta,
  authorization: string | undefined,
): RequestMeta {
  return authorization ? { ...meta, authorization } : meta;
}
