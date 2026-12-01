import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { randomUUID } from "crypto";
import express, { Router } from "express";
import { Logger } from "winston";
import { McpxSession } from "../model/sessions.js";
import { Services } from "../services/services.js";
import { env } from "../env.js";
import { getServer } from "./mcp-gateway.js";
import { extractMetadata } from "./metadata.js";
import { CloseSessionReason, TouchSource } from "../services/sessions.js";
import { loggableError } from "@aigw/core/logging";
import { InMemoryEventStore } from "./streamable-event-store.js";
import { markSessionInitialized } from "./streamable-session-init.js";
import { BehaviorSetting } from "../services/behavior-service.js";

type DownstreamTransportType = McpxSession["transport"]["type"];
type DownstreamTransport = StreamableHTTPServerTransport | SSEServerTransport;
interface StreamableTransportParams {
  metadata: McpxSession["metadata"];
  /** Optional session ID to reuse (e.g. when reinitializing after hibernation). */
  sessionIdHint?: string;
}

interface SseTransportParams {
  metadata: McpxSession["metadata"];
  res: express.Response;
}

type RestoreOutcome = "restored" | "not-found" | "shutting-down";

type RestoredTransport =
  | { _type: "restored"; transport: StreamableHTTPServerTransport }
  | { _type: "refused-shutting-down" };

interface BindTransportLifecycleParams {
  transport: DownstreamTransport;
  transportType: DownstreamTransportType;
  metadata: McpxSession["metadata"];
  transportSessionId: string;
}

export function buildDownstreamTransportsRouter(
  authGuard: express.RequestHandler,
  services: Services,
  logger: Logger,
): Router {
  const router = Router();
  registerTransportRoutes(router, "/mcp", authGuard, services, logger);
  registerTransportRoutes(router, "/sse", authGuard, services, logger);
  registerLegacySseMessagesRoute(router, authGuard, services, logger);

  return router;
}

function registerLegacySseMessagesRoute(
  router: Router,
  authGuard: express.RequestHandler,
  services: Services,
  logger: Logger,
): void {
  const routeLogger = logger.child({
    route: "/messages",
    transportType: "sse",
  });

  // Backward compatibility for legacy SSE clients posting to /messages?sessionId=...
  router.post("/messages", authGuard, async (req, res) => {
    const sessionId = getSessionIdFromQuery(req.query);
    const metadata = extractMetadata(req.headers, req.body);

    if (!sessionId) {
      respondMissingSessionId(res);
      return;
    }

    const session = services.sessions.getSession(sessionId);
    if (!session) {
      routeLogger.warn("No session found for legacy SSE message route", {
        sessionId,
      });
      respondSessionNotFound(res);
      return;
    }
    if (session.transport.type !== "sse") {
      routeLogger.warn("Transport type mismatch on legacy SSE message route", {
        sessionId,
        expected: "sse",
        actual: session.transport.type,
      });
      respondTransportMismatch(res);
      return;
    }

    if (
      metadata.authorization !== session.metadata.authorization ||
      hasClientInfo(metadata.clientInfo)
    ) {
      services.sessions.updateSessionMetadata(
        sessionId,
        mergeMetadata({ current: session.metadata, incoming: metadata }),
      );
    }
    services.sessions.touchSession(sessionId, TouchSource.TransportPostMcp);
    await session.transport.transport.handlePostMessage(req, res, req.body);
  });
}

function registerTransportRoutes(
  router: Router,
  basePath: string,
  authGuard: express.RequestHandler,
  services: Services,
  logger: Logger,
): void {
  const baseLogger = logger.child({ route: basePath });
  const transportFactory = new DownstreamTransportFactory(
    services,
    baseLogger,
    basePath,
  );
  const transportType = transportFactory.transportType;
  const routeLogger = baseLogger.child({ transportType });

  async function handleStreamableGet(props: {
    sessionId: string;
    transport: StreamableHTTPServerTransport;
    req: express.Request;
    res: express.Response;
  }): Promise<void> {
    const { sessionId, transport, req, res } = props;
    const { liveness } = services.sessions;
    services.sessions.touchSession(sessionId, TouchSource.TransportGetMcp);
    const generation = liveness.beginNotificationStream(sessionId);
    res.on("close", () => {
      if (res.writableEnded) {
        return;
      }
      liveness.markNotificationStreamClosed({ sessionId, generation });
    });
    try {
      transport.closeStandaloneSSEStream();
    } catch (error) {
      routeLogger.debug("Failed to close standalone SSE stream", {
        sessionId,
        error,
      });
    }
    const handling = transport.handleRequest(req, res);
    try {
      await Promise.race([handling, waitForHeadersSent(res)]);
    } catch (error) {
      liveness.markNotificationStreamClosed({ sessionId, generation });
      throw error;
    }
    const contentType = res.getHeader("content-type");
    if (
      res.statusCode >= 200 &&
      res.statusCode < 300 &&
      typeof contentType === "string" &&
      contentType.startsWith("text/event-stream")
    ) {
      liveness.markNotificationStreamOpen({ sessionId, generation });
    } else {
      // A rejected GET (406/409/…) is not an open stream.
      liveness.markNotificationStreamClosed({ sessionId, generation });
    }
    await handling;
  }

  async function tryRestoreStreamableSession({
    sessionId,
    req,
    res,
    incomingMetadata,
    body,
  }: {
    sessionId: string;
    req: express.Request;
    res: express.Response;
    incomingMetadata?: McpxSession["metadata"];
    body?: unknown;
  }): Promise<RestoreOutcome> {
    const persisted = await services.sessions
      .loadPersistedDownstreamSession(sessionId)
      .catch((error) => {
        routeLogger.warn("Failed to load persisted session from Hub", {
          sessionId,
          error: loggableError(error),
        });
        return undefined;
      });
    if (!persisted) {
      return "not-found";
    }
    const resolvedMetadata = incomingMetadata
      ? mergeMetadata({
          current: persisted.metadata,
          incoming: incomingMetadata,
        })
      : persisted.metadata;
    routeLogger.info("Transparently restoring session", {
      sessionId,
      restoredFromHub: true,
      metadata: resolvedMetadata,
    });
    try {
      const restored = await transportFactory.getStreamableTransportRestored({
        metadata: resolvedMetadata,
        sessionIdHint: sessionId,
      });
      if (restored._type === "refused-shutting-down") {
        return "shutting-down";
      }
      const { transport } = restored;
      if (req.method === "GET") {
        await handleStreamableGet({ sessionId, transport, req, res });
      } else {
        await transport.handleRequest(req, res, body);
      }
      return "restored";
    } catch (error) {
      routeLogger.error("Transparent session restoration failed", {
        sessionId,
        error: loggableError(error),
      });
      return "not-found";
    }
  }

  router.post(basePath, authGuard, async (req, res) => {
    const sessionId = getSessionIdFromRequest(req, transportType);
    const metadata = extractMetadata(req.headers, req.body);

    // Initial session creation
    if (!sessionId) {
      if (transportType === "sse") {
        respondMissingSessionId(res);
        return;
      }
      if (!services.sessions.isAcceptingSessions()) {
        respondShuttingDown(res);
        return;
      }
      const transport = await transportFactory.getStreamableTransport({
        metadata,
      });
      await transport.handleRequest(req, res, req.body);
      return;
    }

    // Existing session
    const session = services.sessions.getSession(sessionId);
    if (!session) {
      // Recovery path after hibernation/session expiry:
      // Non-initialize requests return 404, prompting the client to reinitialize
      // with the same session ID per the MCP spec. That reinitialize hits this
      // branch and recreates (or restores from Hub) the session seamlessly.
      if (
        transportType === "streamableHttp" &&
        !services.sessions.isAcceptingSessions()
      ) {
        respondShuttingDown(res);
        return;
      }
      if (transportType === "streamableHttp" && isInitializeRequest(req.body)) {
        const persisted =
          await services.sessions.loadPersistedDownstreamSession(sessionId);
        // Shutdown may have started during the hub load; refusing later would reach the client as 404.
        if (!services.sessions.isAcceptingSessions()) {
          respondShuttingDown(res);
          return;
        }
        const resolvedMetadata = persisted
          ? mergeMetadata({ current: persisted.metadata, incoming: metadata })
          : metadata;
        routeLogger.info(
          "Reinitializing expired session on initialize request",
          {
            sessionId,
            restoredFromHub: !!persisted,
            metadata: resolvedMetadata,
          },
        );
        const transport = await transportFactory.getStreamableTransport({
          metadata: resolvedMetadata,
          sessionIdHint: sessionId,
        });
        await transport.handleRequest(req, res, req.body);
        return;
      }

      if (transportType === "streamableHttp") {
        const outcome = await tryRestoreStreamableSession({
          sessionId,
          req,
          res,
          incomingMetadata: metadata,
          body: req.body,
        });
        if (outcome === "restored") {
          return;
        }
        if (outcome === "shutting-down") {
          respondShuttingDown(res);
          return;
        }
        routeLogger.info(
          "Streamable HTTP session not found, returning 404 to prompt reinitialize",
          { sessionId, metadata },
        );
        respondSessionNotFound(res);
        return;
      }

      routeLogger.warn("Session not found", { sessionId, metadata });
      respondSessionNotFound(res);
      return;
    }
    if (session.transport.type !== transportType) {
      routeLogger.warn("Transport type mismatch", {
        sessionId,
        expected: transportType,
        actual: session.transport.type,
      });
      respondTransportMismatch(res);
      return;
    }
    // clientInfo comes from the body — only SSE re-sends it after initialize.
    // authorization comes from headers — always fresh, any transport.
    const shouldUpdateMetadata =
      metadata.authorization !== session.metadata.authorization ||
      (transportType === "sse" && hasClientInfo(metadata.clientInfo));
    if (shouldUpdateMetadata) {
      services.sessions.updateSessionMetadata(
        sessionId,
        mergeMetadata({ current: session.metadata, incoming: metadata }),
      );
    }
    services.sessions.touchSession(sessionId, TouchSource.TransportPostMcp);
    if (session.transport.type === "streamableHttp") {
      await session.transport.transport.handleRequest(req, res, req.body);
      return;
    }
    await session.transport.transport.handlePostMessage(req, res, req.body);
  });

  // Handle GET requests for streamable notifications or SSE connects
  router.get(basePath, authGuard, async (req, res) => {
    const sessionId = getSessionIdFromRequest(req, transportType);
    if (transportType === "sse") {
      if (sessionId) {
        res.status(400).send("Session ID must not be provided for SSE connect");
        return;
      }
      if (!services.sessions.isAcceptingSessions()) {
        respondShuttingDown(res);
        return;
      }
      const metadata = extractMetadata(req.headers, req.body);
      // SSE GET only establishes the long-lived transport/session; MCP messages are sent later via POST.
      await transportFactory.getSseTransport({
        metadata,
        res,
      });
      return;
    }
    if (!sessionId) {
      respondMissingSessionForStreamableGet(res);
      return;
    }
    const session = services.sessions.getSession(sessionId);

    if (!session) {
      if (!services.sessions.isAcceptingSessions()) {
        respondShuttingDown(res);
        return;
      }
      const outcome = await tryRestoreStreamableSession({
        sessionId,
        req,
        res,
      });
      if (outcome === "restored") {
        return;
      }
      if (outcome === "shutting-down") {
        respondShuttingDown(res);
        return;
      }
      respondSessionNotFound(res);
      return;
    }
    if (session.transport.type !== transportType) {
      routeLogger.warn("Transport type mismatch", {
        sessionId,
        expected: transportType,
        actual: session.transport.type,
      });
      respondTransportMismatch(res);
      return;
    }

    await handleStreamableGet({
      sessionId,
      transport: session.transport.transport,
      req,
      res,
    });
  });

  // Handle DELETE requests for session termination
  router.delete(basePath, authGuard, async (req, res) => {
    // Legacy SSE transport does not define session termination via DELETE.
    if (transportType === "sse") {
      res.status(405).send();
      return;
    }
    const sessionId = getSessionIdFromRequest(req, transportType);
    if (!sessionId) {
      respondMissingSessionId(res);
      return;
    }
    const session = services.sessions.getSession(sessionId);
    if (!session) {
      respondSessionNotFound(res);
      return;
    }
    if (session.transport.type !== transportType) {
      routeLogger.warn("Transport type mismatch", {
        sessionId,
        expected: transportType,
        actual: session.transport.type,
      });
      respondTransportMismatch(res);
      return;
    }
    routeLogger.debug("Closing session transport", { sessionId });
    await services.sessions.closeSession(
      sessionId,
      CloseSessionReason.TransportDelete,
    );
    res.status(200).send();
  });
}

function waitForHeadersSent(res: express.Response): Promise<void> {
  if (res.headersSent) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const poll = (): void => {
      if (res.headersSent || res.writableEnded || res.destroyed) {
        resolve();
        return;
      }
      setImmediate(poll);
    };
    poll();
  });
}

function getSessionIdFromHeaders(
  headers: express.Request["headers"],
): string | undefined {
  const rawSessionId = headers["mcp-session-id"];
  return Array.isArray(rawSessionId) ? rawSessionId[0] : rawSessionId;
}

function getSessionIdFromQuery(
  query: express.Request["query"],
): string | undefined {
  const rawSessionId = query["sessionId"];
  if (Array.isArray(rawSessionId)) {
    const firstValue = rawSessionId[0];
    return typeof firstValue === "string" ? firstValue : undefined;
  }
  return typeof rawSessionId === "string" ? rawSessionId : undefined;
}

function getSessionIdFromRequest(
  req: express.Request,
  transportType: DownstreamTransportType,
): string | undefined {
  if (transportType === "sse") {
    return (
      getSessionIdFromQuery(req.query) ?? getSessionIdFromHeaders(req.headers)
    );
  }
  return getSessionIdFromHeaders(req.headers);
}

function createMcpErrorMessage(message: string, code: number = -32000): object {
  return {
    jsonrpc: "2.0",
    error: {
      code,
      message,
    },
    id: null,
  };
}

function hasClientInfo(
  clientInfo: McpxSession["metadata"]["clientInfo"],
): boolean {
  return Boolean(
    clientInfo.protocolVersion ||
      clientInfo.name ||
      clientInfo.version ||
      clientInfo.title ||
      clientInfo.websiteUrl ||
      (clientInfo.icons && clientInfo.icons.length > 0) ||
      clientInfo.adapter,
  );
}

function mergeMetadata(props: {
  current: McpxSession["metadata"];
  incoming: McpxSession["metadata"];
}): McpxSession["metadata"] {
  const { current, incoming } = props;
  const mergedLlm =
    incoming.llm && current.llm
      ? {
          provider: incoming.llm.provider ?? current.llm.provider,
          modelId: incoming.llm.modelId ?? current.llm.modelId,
        }
      : (incoming.llm ?? current.llm);
  const incomingAdapter = incoming.clientInfo.adapter;
  const currentAdapter = current.clientInfo.adapter;
  const mergedPingSupport =
    incomingAdapter?.support?.ping ?? currentAdapter?.support?.ping;
  const mergedAdapter =
    incomingAdapter && currentAdapter
      ? {
          name: incomingAdapter.name,
          version: incomingAdapter.version ?? currentAdapter.version,
          support:
            mergedPingSupport === undefined
              ? undefined
              : { ping: mergedPingSupport },
        }
      : (incomingAdapter ?? currentAdapter);
  return {
    consumerTag: incoming.consumerTag ?? current.consumerTag,
    clientId: current.clientId,
    llm: mergedLlm,
    isProbe: current.isProbe || incoming.isProbe,
    clientInfo: {
      protocolVersion:
        incoming.clientInfo.protocolVersion ??
        current.clientInfo.protocolVersion,
      name: incoming.clientInfo.name ?? current.clientInfo.name,
      version: incoming.clientInfo.version ?? current.clientInfo.version,
      title: incoming.clientInfo.title ?? current.clientInfo.title,
      websiteUrl:
        incoming.clientInfo.websiteUrl ?? current.clientInfo.websiteUrl,
      icons: incoming.clientInfo.icons ?? current.clientInfo.icons,
      adapter: mergedAdapter,
    },
    authorization: incoming.authorization ?? current.authorization,
  };
}

function respondTransportMismatch(res: express.Response): void {
  res
    .status(400)
    .json(createMcpErrorMessage("Bad Request: Transport type mismatch"));
}

function respondMissingSessionId(res: express.Response): void {
  res
    .status(400)
    .json(
      createMcpErrorMessage("Bad Request: Mcp-Session-Id header is required"),
    );
}

function respondSessionNotFound(res: express.Response): void {
  res.status(404).json(createMcpErrorMessage("Session not found", -32001));
}

// The pod is going away: the client's retry reaches the next pod, which
// restores the session from the hub record shutdown keeps.
function respondShuttingDown(res: express.Response): void {
  res
    .status(503)
    .set("Retry-After", "5")
    .json(
      createMcpErrorMessage(
        "Service temporarily unavailable: this instance is shutting down. Please retry in a few seconds.",
      ),
    );
}

function respondMissingSessionForStreamableGet(res: express.Response): void {
  // The standalone GET SSE stream is optional for Streamable HTTP clients.
  // Returning 405 here avoids surfacing a hard transport error and lets clients continue via POST.
  res.status(405).send();
}

class DownstreamTransportFactory {
  private services: Services;
  private logger: Logger;
  private endpointPath: string;
  transportType: DownstreamTransportType;

  constructor(services: Services, logger: Logger, endpointPath: string) {
    this.services = services;
    this.endpointPath = endpointPath;
    this.transportType =
      DownstreamTransportFactory.getTransportTypeForPath(endpointPath);
    this.logger = logger.child({ transportType: this.transportType });
  }

  async getStreamableTransport({
    metadata,
    sessionIdHint,
  }: StreamableTransportParams): Promise<StreamableHTTPServerTransport> {
    if (this.transportType !== "streamableHttp") {
      throw new Error(
        `Expected streamable HTTP transport for ${this.endpointPath}`,
      );
    }
    const server = await getServer(
      this.services,
      this.logger,
      metadata.isProbe,
    );
    const streamableSessionId = sessionIdHint ?? randomUUID();
    const eventStore = this.buildEventStore();
    const streamableTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: (): string => streamableSessionId,
      onsessioninitialized: (initializedSessionId): void => {
        // Defense in depth: the routes refuse first. A refusal here reaches the client as 404, not 503.
        void this.services.sessions
          .addSession(initializedSessionId, {
            transport: {
              type: "streamableHttp",
              transport: streamableTransport,
            },
            consumerConfig: undefined,
            metadata,
            server,
          })
          .then(async (result) => {
            if (result === "refused-shutting-down") {
              await this.closeRefused({
                sessionId: initializedSessionId,
                server,
                transport: streamableTransport,
              });
            }
          })
          .catch((error) => {
            this.logger.warn("Failed to register streamable session", {
              sessionId: initializedSessionId,
              error: loggableError(error),
            });
          });
      },
      eventStore,
    });

    await server.connect(streamableTransport);
    this.bindTransportLifecycle({
      transport: streamableTransport,
      transportType: "streamableHttp",
      metadata,
      transportSessionId: streamableSessionId,
    });
    return streamableTransport;
  }

  // On "refused-shutting-down", what was built for the session is already closed.
  async getStreamableTransportRestored({
    metadata,
    sessionIdHint,
  }: Required<StreamableTransportParams>): Promise<RestoredTransport> {
    if (this.transportType !== "streamableHttp") {
      throw new Error(
        `Expected streamable HTTP transport for ${this.endpointPath}`,
      );
    }
    const server = await getServer(
      this.services,
      this.logger,
      metadata.isProbe,
    );
    const eventStore = this.buildEventStore();
    // onsessioninitialized is intentionally omitted. We register the session
    // manually below after pre-seeding the initialized state.
    const streamableTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: (): string => sessionIdHint,
      eventStore,
    });

    markSessionInitialized(streamableTransport, sessionIdHint);

    await server.connect(streamableTransport);

    const result = await this.services.sessions.addSession(sessionIdHint, {
      transport: {
        type: "streamableHttp",
        transport: streamableTransport,
      },
      consumerConfig: undefined,
      metadata,
      server,
    });
    if (result === "refused-shutting-down") {
      await this.closeRefused({
        sessionId: sessionIdHint,
        server,
        transport: streamableTransport,
      });
      return { _type: "refused-shutting-down" };
    }

    this.bindTransportLifecycle({
      transport: streamableTransport,
      transportType: "streamableHttp",
      metadata,
      transportSessionId: sessionIdHint,
    });
    return { _type: "restored", transport: streamableTransport };
  }

  async getSseTransport({
    metadata,
    res,
  }: SseTransportParams): Promise<SSEServerTransport> {
    if (this.transportType !== "sse") {
      throw new Error(`Expected SSE transport for ${this.endpointPath}`);
    }
    const server = await getServer(
      this.services,
      this.logger,
      metadata.isProbe,
    );
    const sseTransport = new SSEServerTransport(this.endpointPath, res);
    await server.connect(sseTransport);
    // Defense in depth: the route refuses first. A refusal here closes an already-open stream, not a 503.
    void this.services.sessions
      .addSession(sseTransport.sessionId, {
        transport: { type: "sse", transport: sseTransport },
        consumerConfig: undefined,
        metadata,
        server,
      })
      .then(async (result) => {
        if (result === "refused-shutting-down") {
          await this.closeRefused({
            sessionId: sseTransport.sessionId,
            server,
            transport: sseTransport,
          });
        }
      })
      .catch((error) => {
        this.logger.warn("Failed to register SSE session", {
          sessionId: sseTransport.sessionId,
          error: loggableError(error),
        });
      });
    this.bindTransportLifecycle({
      transport: sseTransport,
      transportType: "sse",
      metadata,
      transportSessionId: sseTransport.sessionId,
    });
    return sseTransport;
  }

  // A refused session was never registered, so nothing else will close what
  // was built for it.
  private async closeRefused({
    sessionId,
    server,
    transport,
  }: {
    sessionId: string;
    server: McpxSession["server"];
    transport: DownstreamTransport;
  }): Promise<void> {
    await server.close().catch((error) => {
      this.logger.debug("Failed to close refused session server", {
        sessionId,
        error: loggableError(error),
      });
    });
    await transport.close().catch((error) => {
      this.logger.debug("Failed to close refused session transport", {
        sessionId,
        error: loggableError(error),
      });
    });
  }

  // Replay buffer so a reopened stream recovers messages missed while
  // disconnected. It retains every outbound message, tool results included,
  // in the process heap, so it is opt-in via behavior settings.
  private buildEventStore(): InMemoryEventStore | undefined {
    if (
      !this.services.behaviorService.get(
        BehaviorSetting.ENABLE_STREAMABLE_EVENT_STORE,
      )
    ) {
      return undefined;
    }
    return new InMemoryEventStore(this.logger, {
      maxEventAgeMs: env.STREAMABLE_EVENT_STORE_MAX_EVENT_AGE_MS,
    });
  }

  private bindTransportLifecycle({
    transport,
    transportType,
    metadata,
    transportSessionId,
  }: BindTransportLifecycleParams): void {
    transport.onclose = (): void => {
      const activeSessionId = transport.sessionId ?? transportSessionId;
      if (activeSessionId) {
        this.services.sessions
          .closeSession(activeSessionId, CloseSessionReason.TransportClosed)
          .catch((e) => {
            this.logger.error("Error closing session", {
              sessionId: activeSessionId,
              error: loggableError(e),
            });
          });
        this.logger.debug("Session transport closed", {
          sessionId: activeSessionId,
          metadata,
        });
      }
    };

    transport.onerror = (error: Error): void => {
      const activeSessionId = transport.sessionId ?? transportSessionId;
      this.logger.error("Session transport error", {
        sessionId: activeSessionId,
        error,
        metadata,
      });
      if (activeSessionId) {
        this.services.sessions
          .closeSession(activeSessionId, CloseSessionReason.TransportError)
          .catch(() => {});
      }
    };

    this.logger.debug("New session transport created", {
      sessionId: transport.sessionId ?? transportSessionId,
      transportType,
      metadata,
    });
  }

  private static getTransportTypeForPath(
    endpointPath: string,
  ): DownstreamTransportType {
    if (endpointPath === "/sse") {
      return "sse";
    }
    return "streamableHttp";
  }
}
