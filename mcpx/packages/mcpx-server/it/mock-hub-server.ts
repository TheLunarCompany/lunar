import { Server, Socket } from "socket.io";
import { createServer, Server as HttpServer } from "http";
import { Logger } from "winston";
import {
  mcpxBoundPayloads,
  SetIdentityPayload,
  savedSetupItemSchema,
  MCPX_BOUND_EVENTS,
  WEBAPP_BOUND_EVENTS,
  DynamicCapabilitiesMatchingPayload,
  DynamicCapabilitiesMatchingAck,
  PersistedDownstreamSessionDataWire,
  saveSkillPayloadSchema,
  updateSkillPayloadSchema,
  deleteSkillPayloadSchema,
  publishSkillPayloadSchema,
  unpublishSkillPayloadSchema,
  saveSkillDraftPayloadSchema,
  discardSkillDraftPayloadSchema,
  SkillWriteAck,
  DeleteSkillAck,
  HUB_SOCKET_MAX_MESSAGE_BYTES,
} from "@mcpx/webapp-protocol/messages";

import { Skill, SkillWithDraft } from "@mcpx/shared-model";
import z from "zod/v4";
import { v7 as uuidv7 } from "uuid";
import { createRequestHold, RequestHold } from "./request-hold.js";

// The real Hub stamps the connecting owner as the author; mirror that.
function skillAuthorOf(socket: Socket): {
  setupOwnerId: string;
  displayName: string;
} {
  const setupOwnerId = socket.handshake.auth["setupOwnerId"];
  return {
    setupOwnerId,
    displayName: `Mock Author (${setupOwnerId})`,
  };
}

export type SetCatalogPayload = z.input<typeof mcpxBoundPayloads.setCatalog>;
export type SavedSetupItem = z.infer<typeof savedSetupItemSchema>;
export type SetMcpxBehaviorPayload = z.input<
  typeof mcpxBoundPayloads.setMcpxBehavior
>;

export const MOCK_TENANT_ID = "019a3f00-0000-7000-8000-000000000001";

export interface MockHubServerOptions {
  port: number;
  logger: Logger;
  catalogPayload?: SetCatalogPayload;
  identityPayload?: SetIdentityPayload;
  behaviorPayload?: SetMcpxBehaviorPayload;
}

export class MockHubServer {
  private io: Server;
  private httpServer: HttpServer;
  private validTokens = new Set<string>();
  private connectedSockets = new Map<string, Socket>();
  private logger: Logger;
  private connectListeners: ((socketId: string) => void)[] = [];
  private disconnectListeners: ((socketId: string) => void)[] = [];
  private listeningPromise: Promise<void>;
  private clientChangeResolvers: (() => void)[] = [];
  private setupChangeMessages: unknown[] = [];
  private setupChangeResolvers: ((message: unknown) => void)[] = [];
  private toolCallBatchMessages: unknown[] = [];
  private toolCallBatchResolvers: ((message: unknown) => void)[] = [];
  private auditLogBatches: unknown[] = [];
  private listAuditLogsFailure: string | null = null;
  private batchAckMode: "ack" | "never" = "ack";
  private ackRequestedBatches: string[] = [];
  private handshakeAuths: Record<string, unknown>[] = [];
  private handshakeRejection: { on: boolean; count: number } = {
    on: false,
    count: 0,
  };
  private usageStatsMessages: unknown[] = [];
  private usageStatsResolvers: ((message: unknown) => void)[] = [];
  private catalogPayload: SetCatalogPayload | undefined;
  private identityPayload: SetIdentityPayload;
  private behaviorPayload: SetMcpxBehaviorPayload | undefined;
  private savedSetups: Map<string, SavedSetupItem> = new Map();
  private listSavedSetupsFailure: string | null = null;
  private skills: Map<string, SkillWithDraft> = new Map();
  private downstreamSessions: Map<string, PersistedDownstreamSessionDataWire> =
    new Map();
  private downstreamSessionStoreCounts: Map<string, number> = new Map();
  private downstreamSessionLoadHolds: (() => Promise<void>)[] = [];
  // OAuth tokens, verifiers and client info, keyed by "<serverName>:<tokenType>".
  private oauthTokens: Map<string, unknown> = new Map();
  private tokenLoadHolds: (() => Promise<void>)[] = [];
  private dynamicCapabilitiesResponse: DynamicCapabilitiesMatchingAck = {
    success: true,
    result: { tools: [] },
  };

  constructor(options: MockHubServerOptions) {
    const { port, logger, catalogPayload, identityPayload, behaviorPayload } =
      options;
    this.catalogPayload = catalogPayload;
    this.behaviorPayload = behaviorPayload;
    // Default to member user if not specified
    this.identityPayload = identityPayload ?? {
      entityType: "user",
      tenantId: MOCK_TENANT_ID,
      role: "member",
    };
    this.logger = logger.child({ component: "MockHubServer" });

    this.httpServer = createServer();
    this.io = new Server(this.httpServer, {
      path: "/v1/ws",
      maxHttpBufferSize: HUB_SOCKET_MAX_MESSAGE_BYTES,
      cors: {
        origin: "*",
        methods: ["GET", "POST"],
      },
    });

    this.setupHandlers();

    this.listeningPromise = new Promise((resolve) => {
      this.httpServer.listen(port, () => {
        this.logger.info(`Mock Hub server listening on port ${port}`);
        resolve();
      });
    });
  }

  setValidTokens(tokens: string[]): void {
    this.validTokens.clear();
    tokens.forEach((token) => this.validTokens.add(token));
    this.logger.info(`Updated valid tokens`, { count: tokens.length });
  }

  /** Replace the catalog sent on connect, e.g. to include adminConfig the harness's catalogItems can't carry. */
  setCatalogPayload(payload: SetCatalogPayload): void {
    this.catalogPayload = payload;
  }

  getOAuthTokens(): Map<string, unknown> {
    return new Map(this.oauthTokens);
  }

  /** Pre-load tokens a previous MCPX instance saved, to simulate a pod restart. */
  seedOAuthTokens(tokens: Map<string, unknown>): void {
    tokens.forEach((data, key) => this.oauthTokens.set(key, data));
  }

  /** Hold the next token load; on release it answers with the tokens stored then. */
  holdNextTokenLoad(): RequestHold {
    const { hold, wait } = createRequestHold();
    this.tokenLoadHolds.push(wait);
    return hold;
  }

  /** Hold the next downstream session load; on release it answers with the session stored then. */
  holdNextDownstreamSessionLoad(): RequestHold {
    const { hold, wait } = createRequestHold();
    this.downstreamSessionLoadHolds.push(wait);
    return hold;
  }

  /** How many times MCPX stored this downstream session. */
  getDownstreamSessionStoreCount(sessionId: string): number {
    return this.downstreamSessionStoreCounts.get(sessionId) ?? 0;
  }

  /** Emit catalog to all connected clients. Useful after subscribing to ensure catalog is received. */
  emitCatalogToAll(): void {
    if (!this.catalogPayload) {
      this.logger.warn("No catalog payload configured, skipping emit");
      return;
    }
    this.connectedSockets.forEach((socket, socketId) => {
      socket.emit("set-catalog", {
        metadata: { id: "mock-catalog-manual" },
        payload: this.catalogPayload,
      });
      this.logger.info("Emitted set-catalog manually", { socketId });
    });
  }

  /**
   * Emit catalog with an ack callback to test the acknowledgment mechanism.
   * Returns a promise that resolves with the ack result.
   */
  emitCatalogWithAck(
    socketId: string,
    payload?: SetCatalogPayload,
  ): Promise<{ ok: boolean }> {
    const socket = this.connectedSockets.get(socketId);
    if (!socket) {
      return Promise.reject(new Error(`No client ${socketId} was found`));
    }
    const catalogToSend = payload ?? this.catalogPayload;
    if (!catalogToSend) {
      return Promise.reject(new Error("No catalog payload configured"));
    }
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error("Timeout waiting for catalog ack"));
      }, 5000);

      socket.emit(
        "set-catalog",
        {
          metadata: { id: "mock-catalog-with-ack" },
          payload: catalogToSend,
        },
        (ackResult: { ok: boolean }) => {
          clearTimeout(timeout);
          this.logger.info("Received catalog ack", { socketId, ackResult });
          resolve(ackResult);
        },
      );
      this.logger.info("Emitted set-catalog with ack", { socketId });
    });
  }

  getConnectedClients(): string[] {
    return Array.from(this.connectedSockets.keys());
  }

  /** Push the org-wide published stream to all connected clients. */
  emitPublishedSkillsToAll(skills: Skill[]): void {
    this.connectedSockets.forEach((socket, socketId) => {
      socket.emit("set-published-skills", {
        metadata: { id: "mock-published-skills" },
        payload: { skills },
      });
      this.logger.info("Emitted set-published-skills", {
        socketId,
        count: skills.length,
      });
    });
  }

  emitBehaviorWithAck(
    socketId: string,
    payload: SetMcpxBehaviorPayload,
  ): Promise<{ ok: boolean }> {
    const socket = this.connectedSockets.get(socketId);
    if (!socket) {
      return Promise.reject(new Error(`No client ${socketId} was found`));
    }
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error("Timeout waiting for behavior ack"));
      }, 5000);
      socket.emit(
        MCPX_BOUND_EVENTS.SET_MCPX_BEHAVIOR,
        { metadata: { id: "mock-behavior-with-ack" }, payload },
        (ackResult: { ok: boolean }) => {
          clearTimeout(timeout);
          this.logger.info("Received behavior ack", { socketId, ackResult });
          resolve(ackResult);
        },
      );
      this.logger.info("Emitted set-mcpx-behavior with ack", { socketId });
    });
  }

  emitToClient(socketId: string, event: string, data: unknown): void {
    const socket = this.connectedSockets.get(socketId);
    if (!socket) {
      this.logger.warn(
        `Couldn't emit event '${event}': no client ${socketId} was found`,
      );
      return;
    }
    socket.emit(event, data);
    this.logger.info(`Emitted event '${event}' to client`, { socketId });
  }

  /** Emits to every connected client and resolves with their acks. */
  async emitWithAck(event: string, data: unknown): Promise<unknown[]> {
    return this.io.timeout(3000).emitWithAck(event, data);
  }

  onConnect(listener: (socketId: string) => void): void {
    this.connectListeners.push(listener);
  }

  onDisconnect(listener: (socketId: string) => void): void {
    this.disconnectListeners.push(listener);
  }

  disconnectClient(socketId: string): void {
    const socket = this.connectedSockets.get(socketId);
    if (socket) {
      socket.disconnect(true);
      this.logger.info(`Forcefully disconnected client`, { socketId });
    }
  }

  // The handshake auth of every accepted connection, oldest first.
  getHandshakeAuths(): Record<string, unknown>[] {
    return [...this.handshakeAuths];
  }

  // Closes the underlying transport, which the client sees as `transport close`.
  dropClientTransport(socketId: string): void {
    this.connectedSockets.get(socketId)?.conn.close();
  }

  getSetupChangeMessages(): unknown[] {
    return this.setupChangeMessages;
  }

  clearSetupChangeMessages(): void {
    this.setupChangeMessages = [];
  }

  waitForSetupChange(timeoutMs: number = 5000): Promise<unknown> {
    // If we already have a message, return it immediately
    if (this.setupChangeMessages.length > 0) {
      return Promise.resolve(
        this.setupChangeMessages[this.setupChangeMessages.length - 1],
      );
    }

    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        const index = this.setupChangeResolvers.indexOf(resolve);
        if (index > -1) {
          this.setupChangeResolvers.splice(index, 1);
        }
        reject(new Error("Timeout waiting for setup-change message"));
      }, timeoutMs);

      const wrappedResolve = (message: unknown) => {
        clearTimeout(timeoutId);
        resolve(message);
      };
      this.setupChangeResolvers.push(wrappedResolve);
    });
  }

  getToolCallBatchMessages(): unknown[] {
    return this.toolCallBatchMessages;
  }

  clearToolCallBatchMessages(): void {
    this.toolCallBatchMessages = [];
  }

  waitForToolCallBatch(timeoutMs: number = 5000): Promise<unknown> {
    if (this.toolCallBatchMessages.length > 0) {
      return Promise.resolve(
        this.toolCallBatchMessages[this.toolCallBatchMessages.length - 1],
      );
    }

    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        const index = this.toolCallBatchResolvers.indexOf(resolve);
        if (index > -1) {
          this.toolCallBatchResolvers.splice(index, 1);
        }
        reject(new Error("Timeout waiting for tool-call-batch message"));
      }, timeoutMs);

      const wrappedResolve = (message: unknown) => {
        clearTimeout(timeoutId);
        resolve(message);
      };
      this.toolCallBatchResolvers.push(wrappedResolve);
    });
  }

  getUsageStatsMessages(): unknown[] {
    return this.usageStatsMessages;
  }

  waitForUsageStats(timeoutMs: number = 5000): Promise<unknown> {
    if (this.usageStatsMessages.length > 0) {
      return Promise.resolve(
        this.usageStatsMessages[this.usageStatsMessages.length - 1],
      );
    }

    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        const index = this.usageStatsResolvers.indexOf(resolve);
        if (index > -1) {
          this.usageStatsResolvers.splice(index, 1);
        }
        reject(new Error("Timeout waiting for usage-stats message"));
      }, timeoutMs);

      const wrappedResolve = (message: unknown) => {
        clearTimeout(timeoutId);
        resolve(message);
      };
      this.usageStatsResolvers.push(wrappedResolve);
    });
  }

  async waitForListening(): Promise<void> {
    return this.listeningPromise;
  }

  waitForClientChange(): Promise<void> {
    return new Promise((resolve) => {
      this.clientChangeResolvers.push(resolve);
    });
  }

  waitForSpecificClientDisconnect(
    socketId: string,
    timeoutMs: number = 5000,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.connectedSockets.has(socketId)) {
        // Already disconnected
        resolve();
        return;
      }

      const cleanup = () => {
        clearTimeout(timeoutId);
        const index = this.disconnectListeners.indexOf(checkDisconnect);
        if (index > -1) {
          this.disconnectListeners.splice(index, 1);
        }
      };

      const checkDisconnect = (disconnectedId: string) => {
        if (disconnectedId === socketId) {
          cleanup();
          resolve();
        }
      };

      // Set timeout to prevent indefinite waiting
      const timeoutId = setTimeout(() => {
        cleanup();
        reject(
          new Error(`Timeout waiting for client ${socketId} to disconnect`),
        );
      }, timeoutMs);

      this.disconnectListeners.push(checkDisconnect);
    });
  }

  async close(): Promise<void> {
    return new Promise((resolve) => {
      // Force disconnect all connected clients
      this.connectedSockets.forEach((socket) => {
        socket.disconnect(true);
      });
      this.connectedSockets.clear();
      this.connectListeners = [];
      this.disconnectListeners = [];

      // Resolve any pending promises to prevent hanging
      this.clientChangeResolvers.forEach((resolver) => resolver());
      this.clientChangeResolvers = [];
      this.toolCallBatchResolvers = [];

      void this.io.close(() => {
        this.httpServer.close(() => {
          console.log("Mock Hub server closed");
          resolve();
        });
      });
    });
  }

  private setupHandlers(): void {
    this.io.use((socket: Socket, next: (err?: Error) => void) => {
      const setupOwnerId = socket.handshake.auth?.["setupOwnerId"];

      this.logger.info("Authentication attempt", {
        socketId: socket.id,
        hasSetupOwnerId: !!setupOwnerId,
      });

      if (this.handshakeRejection.on) {
        this.handshakeRejection.count += 1;
        return next(new Error("Hub is not accepting connections"));
      }

      if (!setupOwnerId) {
        this.logger.warn("No setupOwnerId provided", { socketId: socket.id });
        return next(
          new Error("Authentication failed: No setupOwnerId provided"),
        );
      }

      if (!this.validTokens.has(setupOwnerId)) {
        this.logger.warn("Invalid setupOwnerId", { socketId: socket.id });
        return next(new Error("Authentication failed: Invalid setupOwnerId"));
      }

      this.logger.info("Authentication successful", { socketId: socket.id });
      this.handshakeAuths.push({ ...socket.handshake.auth });
      next();
    });

    this.io.on("connection", (socket: Socket) => {
      this.logger.info("Client connected", { socketId: socket.id });
      this.connectedSockets.set(socket.id, socket);

      // Emit identity first, then catalog (like real Hub does)
      socket.emit("set-identity", {
        metadata: { id: "mock-identity-init" },
        payload: this.identityPayload,
      });
      this.logger.info("Emitted set-identity on connection", {
        socketId: socket.id,
        entityType: this.identityPayload.entityType,
      });

      if (this.behaviorPayload) {
        socket.emit(MCPX_BOUND_EVENTS.SET_MCPX_BEHAVIOR, {
          metadata: { id: "mock-behavior-init" },
          payload: this.behaviorPayload,
        });
        this.logger.info("Emitted set-mcpx-behavior on connection", {
          socketId: socket.id,
        });
      }

      if (this.catalogPayload) {
        socket.emit("set-catalog", {
          metadata: { id: "mock-catalog-init" },
          payload: this.catalogPayload,
        });
        this.logger.info("Emitted set-catalog on connection", {
          socketId: socket.id,
          itemCount: this.catalogPayload.items.length,
        });
      }

      socket.emit("boot-complete", {
        metadata: { id: "mock-boot-complete" },
        payload: {},
      });

      // Notify connect listeners
      this.connectListeners.forEach((listener) => listener(socket.id));

      // Resolve any pending client change promises
      this.clientChangeResolvers.forEach((resolve) => resolve());
      this.clientChangeResolvers = [];

      socket.on("disconnect", (reason: string) => {
        this.logger.info("Client disconnected", {
          socketId: socket.id,
          reason,
        });
        this.connectedSockets.delete(socket.id);

        // Notify disconnect listeners
        this.disconnectListeners.forEach((listener) => listener(socket.id));

        // Resolve any pending client change promises
        this.clientChangeResolvers.forEach((resolve) => resolve());
        this.clientChangeResolvers = [];
      });

      socket.on("error", (error: Error) => {
        this.logger.error("Socket error", { socketId: socket.id, error });
      });

      socket.on(
        WEBAPP_BOUND_EVENTS.TOOL_CALL_BATCH,
        (envelope: unknown, ack?: (res: unknown) => void) => {
          this.logger.info("Received tool-call-batch", { socketId: socket.id });
          this.toolCallBatchMessages.push(envelope);
          this.toolCallBatchResolvers.forEach((resolver) => resolver(envelope));
          this.toolCallBatchResolvers = [];
          if (ack) this.ackRequestedBatches.push("tool-call-batch");
          if (this.batchAckMode === "ack") ack?.({ success: true });
        },
      );

      socket.on(
        WEBAPP_BOUND_EVENTS.AUDIT_LOG_BATCH,
        (envelope: unknown, ack?: (res: unknown) => void) => {
          this.logger.info("Received audit-log-batch", { socketId: socket.id });
          this.auditLogBatches.push(envelope);
          if (ack) this.ackRequestedBatches.push("audit-log-batch");
          if (this.batchAckMode === "ack") ack?.({ success: true });
        },
      );

      // Answers from the batches received, newest first, like the hub's table.
      socket.on(
        WEBAPP_BOUND_EVENTS.LIST_AUDIT_LOGS,
        (envelope: unknown, ack: (res: unknown) => void) => {
          if (this.listAuditLogsFailure !== null) {
            ack({
              success: false,
              error: this.listAuditLogsFailure,
              errorCode: "internal_error",
            });
            return;
          }
          const { eventTypes, limit } = (
            envelope as { payload: { eventTypes?: string[]; limit: number } }
          ).payload;
          const events = this.auditLogBatches
            .flatMap(
              (batch) =>
                (batch as { payload: { events: { eventType: string }[] } })
                  .payload.events,
            )
            .reverse()
            .filter((e) => !eventTypes || eventTypes.includes(e.eventType))
            .slice(0, limit);
          ack({ success: true, events });
        },
      );

      socket.on(WEBAPP_BOUND_EVENTS.USAGE_STATS, (envelope: unknown) => {
        this.logger.info("Received usage-stats", { socketId: socket.id });
        this.usageStatsMessages.push(envelope);
        this.usageStatsResolvers.forEach((resolver) => resolver(envelope));
        this.usageStatsResolvers = [];
      });

      socket.on("setup-change", (envelope: unknown) => {
        this.logger.info("Received setup-change", { socketId: socket.id });
        this.setupChangeMessages.push(envelope);
        // Notify any waiters
        this.setupChangeResolvers.forEach((resolver) => resolver(envelope));
        this.setupChangeResolvers = [];
      });

      // Saved setups handlers
      socket.on(
        WEBAPP_BOUND_EVENTS.SAVE_SETUP,
        (
          envelope: { payload: SavedSetupItem },
          ack: (res: unknown) => void,
        ) => {
          const { payload } = envelope;
          const id = uuidv7();
          const savedAt = new Date().toISOString();
          const savedSetup: SavedSetupItem = {
            id,
            description: payload.description,
            savedAt,
            targetServers: payload.targetServers,
            config: payload.config,
          };
          this.savedSetups.set(id, savedSetup);
          this.logger.info("Saved setup", {
            id,
            description: payload.description,
          });
          ack({
            success: true,
            savedSetupId: id,
            description: payload.description,
            savedAt,
          });
        },
      );

      socket.on(
        WEBAPP_BOUND_EVENTS.LIST_SAVED_SETUPS,
        (_envelope: unknown, ack: (res: unknown) => void) => {
          if (this.listSavedSetupsFailure !== null) {
            ack({
              success: false,
              error: this.listSavedSetupsFailure,
              errorCode: "internal_error",
            });
            return;
          }
          const setups = Array.from(this.savedSetups.values());
          this.logger.info("Listing saved setups", { count: setups.length });
          ack({ success: true, setups });
        },
      );

      socket.on(
        WEBAPP_BOUND_EVENTS.DELETE_SAVED_SETUP,
        (
          envelope: { payload: { savedSetupId: string } },
          ack: (res: unknown) => void,
        ) => {
          const { savedSetupId } = envelope.payload;
          if (this.savedSetups.has(savedSetupId)) {
            this.savedSetups.delete(savedSetupId);
            this.logger.info("Deleted saved setup", { savedSetupId });
            ack({ success: true });
          } else {
            this.logger.warn("Saved setup not found for deletion", {
              savedSetupId,
            });
            ack({
              success: false,
              error: "Saved setup not found",
              errorCode: "not_found",
            });
          }
        },
      );

      socket.on(
        WEBAPP_BOUND_EVENTS.UPDATE_SAVED_SETUP,
        (
          envelope: {
            payload: {
              savedSetupId: string;
              targetServers: unknown;
              config: unknown;
            };
          },
          ack: (res: unknown) => void,
        ) => {
          const { savedSetupId, targetServers, config } = envelope.payload;
          const existing = this.savedSetups.get(savedSetupId);
          if (existing) {
            const savedAt = new Date().toISOString();
            const updated: SavedSetupItem = {
              ...existing,
              targetServers: targetServers as SavedSetupItem["targetServers"],
              config: config as SavedSetupItem["config"],
              savedAt,
            };
            this.savedSetups.set(savedSetupId, updated);
            this.logger.info("Updated saved setup", { savedSetupId });
            ack({ success: true, savedAt });
          } else {
            this.logger.warn("Saved setup not found for update", {
              savedSetupId,
            });
            ack({
              success: false,
              error: "Saved setup not found",
              errorCode: "not_found",
            });
          }
        },
      );

      // Skill authoring handlers
      socket.on(
        WEBAPP_BOUND_EVENTS.SAVE_SKILL,
        (envelope: { payload: unknown }, ack: (res: SkillWriteAck) => void) => {
          const parsed = saveSkillPayloadSchema.safeParse(envelope.payload);
          if (!parsed.success) {
            ack({ success: false, error: "Invalid save-skill payload" });
            return;
          }
          const skill: Skill = {
            ...parsed.data,
            id: uuidv7(),
            author: skillAuthorOf(socket),
            updatedAt: new Date(),
            publishedAt: null,
          };
          this.skills.set(skill.id, skill);
          this.logger.info("Saved skill", { id: skill.id, name: skill.name });
          ack({ success: true, skill });
        },
      );

      socket.on(
        WEBAPP_BOUND_EVENTS.UPDATE_SKILL,
        (envelope: { payload: unknown }, ack: (res: SkillWriteAck) => void) => {
          const parsed = updateSkillPayloadSchema.safeParse(envelope.payload);
          if (!parsed.success) {
            ack({ success: false, error: "Invalid update-skill payload" });
            return;
          }
          const existing = this.skills.get(parsed.data.id);
          if (!existing) {
            ack({
              success: false,
              error: "Skill not found",
              errorCode: "not_found",
            });
            return;
          }
          const skill: Skill = {
            ...parsed.data,
            author: existing.author,
            updatedAt: new Date(),
            publishedAt: existing.publishedAt,
          };
          this.skills.set(skill.id, skill);
          this.logger.info("Updated skill", { id: skill.id });
          ack({ success: true, skill });
        },
      );

      socket.on(
        WEBAPP_BOUND_EVENTS.PUBLISH_SKILL,
        (envelope: { payload: unknown }, ack: (res: SkillWriteAck) => void) => {
          const parsed = publishSkillPayloadSchema.safeParse(envelope.payload);
          if (!parsed.success) {
            ack({ success: false, error: "Invalid publish-skill payload" });
            return;
          }
          const existing = this.skills.get(parsed.data.id);
          if (!existing) {
            ack({
              success: false,
              error: "Skill not found",
              errorCode: "not_found",
            });
            return;
          }
          const skill: Skill = {
            ...existing,
            publishedAt: existing.publishedAt ?? new Date(),
          };
          this.skills.set(skill.id, skill);
          this.logger.info("Published skill", { id: skill.id });
          ack({ success: true, skill });
        },
      );

      socket.on(
        WEBAPP_BOUND_EVENTS.UNPUBLISH_SKILL,
        (envelope: { payload: unknown }, ack: (res: SkillWriteAck) => void) => {
          const parsed = unpublishSkillPayloadSchema.safeParse(
            envelope.payload,
          );
          if (!parsed.success) {
            ack({ success: false, error: "Invalid unpublish-skill payload" });
            return;
          }
          const existing = this.skills.get(parsed.data.id);
          if (!existing) {
            ack({
              success: false,
              error: "Skill not found",
              errorCode: "not_found",
            });
            return;
          }
          const skill: Skill = { ...existing, publishedAt: null };
          this.skills.set(skill.id, skill);
          this.logger.info("Unpublished skill", { id: skill.id });
          ack({ success: true, skill });
        },
      );

      socket.on(
        WEBAPP_BOUND_EVENTS.SAVE_SKILL_DRAFT,
        (envelope: { payload: unknown }, ack: (res: SkillWriteAck) => void) => {
          const parsed = saveSkillDraftPayloadSchema.safeParse(
            envelope.payload,
          );
          if (!parsed.success) {
            ack({ success: false, error: "Invalid save-skill-draft payload" });
            return;
          }
          const existing = this.skills.get(parsed.data.skillId);
          if (!existing) {
            ack({
              success: false,
              error: "Skill not found",
              errorCode: "not_found",
            });
            return;
          }
          // Same guard the real hub applies; draft saves never bump updatedAt.
          if (
            existing.updatedAt.getTime() !== parsed.data.baseUpdatedAt.getTime()
          ) {
            ack({
              success: false,
              error: "Skill changed since the draft's base",
              errorCode: "conflict",
            });
            return;
          }
          const skill: SkillWithDraft = {
            ...existing,
            draft: parsed.data.draft,
          };
          this.skills.set(skill.id, skill);
          this.logger.info("Saved skill draft", { id: skill.id });
          ack({ success: true, skill });
        },
      );

      socket.on(
        WEBAPP_BOUND_EVENTS.DISCARD_SKILL_DRAFT,
        (envelope: { payload: unknown }, ack: (res: SkillWriteAck) => void) => {
          const parsed = discardSkillDraftPayloadSchema.safeParse(
            envelope.payload,
          );
          if (!parsed.success) {
            ack({
              success: false,
              error: "Invalid discard-skill-draft payload",
            });
            return;
          }
          const existing = this.skills.get(parsed.data.skillId);
          if (!existing) {
            ack({
              success: false,
              error: "Skill not found",
              errorCode: "not_found",
            });
            return;
          }
          const { draft: _draft, ...skill } = existing;
          this.skills.set(skill.id, skill);
          this.logger.info("Discarded skill draft", { id: skill.id });
          ack({ success: true, skill });
        },
      );

      socket.on(
        WEBAPP_BOUND_EVENTS.DELETE_SKILL,
        (
          envelope: { payload: unknown },
          ack: (res: DeleteSkillAck) => void,
        ) => {
          const parsed = deleteSkillPayloadSchema.safeParse(envelope.payload);
          if (!parsed.success) {
            ack({ success: false, error: "Invalid delete-skill payload" });
            return;
          }
          if (!this.skills.delete(parsed.data.id)) {
            ack({
              success: false,
              error: "Skill not found",
              errorCode: "not_found",
            });
            return;
          }
          this.logger.info("Deleted skill", { id: parsed.data.id });
          ack({ success: true });
        },
      );

      // Dynamic capabilities matching handler
      socket.on(
        WEBAPP_BOUND_EVENTS.DYNAMIC_CAPABILITIES_MATCHING,
        (
          envelope: { payload: DynamicCapabilitiesMatchingPayload },
          ack: (res: DynamicCapabilitiesMatchingAck) => void,
        ) => {
          const { userMessage } = envelope.payload;
          this.logger.info("Received dynamic-capabilities-matching request", {
            socketId: socket.id,
            userMessageLength: userMessage.length,
          });

          this.logger.info("Returning configured response", {
            socketId: socket.id,
            success: this.dynamicCapabilitiesResponse.success,
          });

          ack(this.dynamicCapabilitiesResponse);
        },
      );

      // Downstream session handlers
      socket.on(
        WEBAPP_BOUND_EVENTS.STORE_DOWNSTREAM_SESSION,
        (
          envelope: {
            payload: {
              sessionId: string;
              data: PersistedDownstreamSessionDataWire;
            };
          },
          ack: (res: unknown) => void,
        ) => {
          const { sessionId, data } = envelope.payload;
          this.downstreamSessions.set(sessionId, data);
          this.downstreamSessionStoreCounts.set(
            sessionId,
            this.getDownstreamSessionStoreCount(sessionId) + 1,
          );
          this.logger.info("Stored downstream session", { sessionId });
          ack({ success: true });
        },
      );

      socket.on(
        WEBAPP_BOUND_EVENTS.LOAD_DOWNSTREAM_SESSION,
        async (
          envelope: { payload: { sessionId: string } },
          ack: (res: unknown) => void,
        ) => {
          const { sessionId } = envelope.payload;
          await this.downstreamSessionLoadHolds.shift()?.();
          const data = this.downstreamSessions.get(sessionId);
          this.logger.info("Loaded downstream session", {
            sessionId,
            found: data !== undefined,
          });
          ack({ success: true, data });
        },
      );

      socket.on(
        WEBAPP_BOUND_EVENTS.DELETE_DOWNSTREAM_SESSION,
        (
          envelope: { payload: { sessionId: string } },
          ack: (res: unknown) => void,
        ) => {
          const { sessionId } = envelope.payload;
          this.downstreamSessions.delete(sessionId);
          this.logger.info("Deleted downstream session", { sessionId });
          ack({ success: true });
        },
      );

      socket.on(
        WEBAPP_BOUND_EVENTS.SAVE_OAUTH_TOKEN,
        (
          envelope: {
            payload: { serverName: string; tokenType: string; data: unknown };
          },
          ack: (res: { success: boolean }) => void,
        ) => {
          const { serverName, tokenType, data } = envelope.payload;
          this.oauthTokens.set(`${serverName}:${tokenType}`, data);
          ack({ success: true });
        },
      );

      socket.on(
        WEBAPP_BOUND_EVENTS.LOAD_OAUTH_TOKEN,
        async (
          envelope: { payload: { serverName: string; tokenType: string } },
          ack: (res: { success: boolean; data?: unknown }) => void,
        ) => {
          const { serverName, tokenType } = envelope.payload;
          await this.tokenLoadHolds.shift()?.();
          ack({
            success: true,
            data: this.oauthTokens.get(`${serverName}:${tokenType}`),
          });
        },
      );

      socket.on(
        WEBAPP_BOUND_EVENTS.DELETE_OAUTH_TOKENS,
        (
          envelope: { payload: { serverName: string } },
          ack: (res: { success: boolean }) => void,
        ) => {
          this.logger.info("Received delete-oauth-tokens", {
            socketId: socket.id,
          });
          const prefix = `${envelope.payload.serverName}:`;
          Array.from(this.oauthTokens.keys())
            .filter((key) => key.startsWith(prefix))
            .forEach((key) => this.oauthTokens.delete(key));
          ack({ success: true });
        },
      );
    });
  }

  // "never" leaves both batch events unacked, like a hub that stopped answering.
  setBatchAckMode(mode: "ack" | "never"): void {
    this.batchAckMode = mode;
  }

  // Turns away every handshake, like a hub that is draining.
  rejectHandshakes(on: boolean): void {
    this.handshakeRejection.on = on;
  }

  getRejectedHandshakeCount(): number {
    return this.handshakeRejection.count;
  }

  // Batch events that arrived with an ack callback, in order.
  getAckRequestedBatches(): string[] {
    return this.ackRequestedBatches;
  }

  getAuditLogBatches(): unknown[] {
    return this.auditLogBatches;
  }

  failListAuditLogs(error: string): void {
    this.listAuditLogsFailure = error;
  }

  getSavedSetups(): SavedSetupItem[] {
    return Array.from(this.savedSetups.values());
  }

  clearSavedSetups(): void {
    this.savedSetups.clear();
    this.listSavedSetupsFailure = null;
  }

  failListSavedSetups(error: string): void {
    this.listSavedSetupsFailure = error;
  }

  getDownstreamSession(
    sessionId: string,
  ): PersistedDownstreamSessionDataWire | undefined {
    return this.downstreamSessions.get(sessionId);
  }

  clearDownstreamSessions(): void {
    this.downstreamSessions.clear();
  }

  setDynamicCapabilitiesResponse(
    response: DynamicCapabilitiesMatchingAck,
  ): void {
    this.dynamicCapabilitiesResponse = response;
  }
}
