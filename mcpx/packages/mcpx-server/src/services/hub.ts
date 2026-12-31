import { Watched } from "@aigw/core/app";
import { FlushSend, makeError } from "@aigw/core/data";
import { loggableError } from "@aigw/core/logging";
import {
  Ack,
  DynamicCapabilitiesMatchingAck,
  DynamicCapabilitiesMatchingPayload,
  dynamicCapabilitiesMatchingAckSchema,
  mcpxBoundPayloads,
  safeParseEnvelopedMessage,
  SetPersonalSkillsPayload,
  SetPublishedSkillsPayload,
  ToolCallEventInput,
  WEBAPP_BOUND_EVENTS,
  WebappBoundEventName,
  WebappBoundPayloadOf,
  wrapInEnvelope,
} from "@mcpx/webapp-protocol/messages";
import {
  HubEmitSocketAdapter,
  SavedSetupsClient,
} from "./saved-setups-client.js";
import { io, Socket } from "socket.io-client";
import { Logger } from "winston";
import { env } from "../env.js";
import { Config } from "../model/config/config.js";
import { TargetServer } from "../model/target-servers.js";
import { CatalogManagerI } from "./catalog-manager.js";
import { IdentityServiceI } from "./identity-service.js";
import { SetupManagerI } from "./setup-manager.js";
import { BehaviorServiceI } from "./behavior-service.js";
import { EnvVarManager } from "./env-var-manager.js";
import {
  UpstreamHandlerOAuthHandler,
  TargetServerChangeNotifier,
} from "./upstream-handler.js";
import { ReArmBackoff } from "./hub-backoff.js";
import { ThrottledMessage, ThrottledSender } from "./throttled-sender.js";
import {
  createAckedToolCallSend,
  createToolCallBatcher,
  ToolCallBatcher,
  ToolCallEmitTarget,
} from "./tool-call-batcher.js";
import { UsageStatsSender } from "./usage-stats-sender.js";

// Minimal interfaces for HubService dependencies
export interface ConfigServiceForHub {
  registerPostCommitHook(
    hook: (committedConfig: Config) => Promise<void>,
  ): void;
}

export class HubConnectionError extends Error {
  name = "HubConnectionError";

  toJSON(): { name: string; message: string; causeMessage?: string } {
    return {
      name: this.name,
      message: this.message,
      causeMessage: this.causeMessage,
    };
  }

  private get causeMessage(): string | undefined {
    if (this.cause instanceof Error) {
      return this.cause.message;
    }
    return undefined;
  }
}

export class HubUnavailableError extends HubConnectionError {
  name = "HubUnavailableError";
}

export interface AuthStatus {
  status: "unauthenticated" | "authenticated";
  connectionError?: HubConnectionError;
}

const authStatusEqualFn = (a: AuthStatus, b: AuthStatus): boolean => {
  if (a.status !== b.status) return false;
  return a.connectionError?.name === b.connectionError?.name;
};

const ACK_TIMEOUT_MS = 10_000;
// The Hub drops an event whose handler would run after the disconnect; plain emits need a moment.
const LOGOUT_SEND_GRACE_MS = 100;
// Reconnect backoff base + jitter (the cap is env-tunable via
// HUB_RECONNECT_DELAY_MAX_MS). Jitter, not a big cap, spreads the fleet out.
const HUB_RECONNECT_DELAY_MS = 1_000;
const HUB_RECONNECT_RANDOMIZATION_FACTOR = 0.5;

// Step number per phase. Phases with the same step can arrive in either order
// without violating the sequence — used for the two env-var buckets
// (profile-secrets and oauth-credentials) which travel on independent wire
// events and may land in any order.
const PHASE_STEP: Record<BootPhase, number> = {
  disconnected: 0,
  connected: 1,
  "identity-received": 2,
  "behavior-received": 3,
  "catalog-received": 4,
  "personal-skills-received": 5,
  "published-skills-received": 5,
  "profile-secrets-received": 6,
  "oauth-credentials-received": 6,
  "setup-received": 7,
  "boot-complete": 8,
};

// Phases that must have been touched by the end of boot: each phase maps to
// itself (required) or null (may legitimately be absent). Exhaustive by type,
// so a new phase cannot be forgotten here.
const BOOT_PHASE_REQUIREMENT: { [P in BootPhase]: P | null } = {
  disconnected: null,
  connected: "connected",
  "identity-received": "identity-received",
  "behavior-received": "behavior-received",
  "catalog-received": "catalog-received",
  "personal-skills-received": "personal-skills-received",
  "published-skills-received": "published-skills-received",
  "profile-secrets-received": "profile-secrets-received",
  "oauth-credentials-received": "oauth-credentials-received",
  "setup-received": null, // owner may have no setup
  "boot-complete": "boot-complete",
};

const REQUIRED_BOOT_PHASES = Object.values(BOOT_PHASE_REQUIREMENT).filter(
  (phase): phase is BootPhase => phase !== null,
);

function isSorted(arr: number[]): boolean {
  return arr.every((v, i, a) => {
    if (i === 0) return true;
    const prev = a[i - 1];
    return prev !== undefined && v >= prev;
  });
}

function isValidPhaseSequence(phases: BootPhase[]): boolean {
  return isSorted(phases.map((phase) => PHASE_STEP[phase]));
}

const envelopedApplySetupSafeParse = safeParseEnvelopedMessage(
  mcpxBoundPayloads.applySetup,
);

const envelopedLoadCatalogSafeParse = safeParseEnvelopedMessage(
  mcpxBoundPayloads.setCatalog,
);

const envelopedInitiateOAuthSafeParse = safeParseEnvelopedMessage(
  mcpxBoundPayloads.initiateOAuth,
);

const envelopedSetIdentitySafeParse = safeParseEnvelopedMessage(
  mcpxBoundPayloads.setIdentity,
);

const envelopedSetBehaviorSafeParse = safeParseEnvelopedMessage(
  mcpxBoundPayloads.setMcpxBehavior,
);

const envelopedSetProfileSecretsSafeParse = safeParseEnvelopedMessage(
  mcpxBoundPayloads.setProfileSecrets,
);

const envelopedSetOauthCredentialsSafeParse = safeParseEnvelopedMessage(
  mcpxBoundPayloads.setOauthCredentials,
);

const envelopedSetPersonalSkillsSafeParse = safeParseEnvelopedMessage(
  mcpxBoundPayloads.setPersonalSkills,
);

const envelopedSetPublishedSkillsSafeParse = safeParseEnvelopedMessage(
  mcpxBoundPayloads.setPublishedSkills,
);

export interface HubServiceOptions {
  hubUrl?: string;
  authTokensDir?: string;
  connectionTimeout?: number;
  reconnectionDelayMax?: number;
  handshakeRetryDelayMax?: number;
  toolCallBatchIntervalMs?: number;
  // Where providers send the browser back after sign-in; the MCPX's /auth/callback.
  oauthCallbackUrl?: string;
}

export type BootPhase =
  | "disconnected"
  | "connected"
  | "identity-received"
  | "behavior-received"
  | "catalog-received"
  | "profile-secrets-received"
  | "oauth-credentials-received"
  | "personal-skills-received"
  | "published-skills-received"
  | "setup-received"
  | "boot-complete";

export interface BootPhaseEntry {
  phase: BootPhase;
  timestamp: Date;
}

export class HubService {
  private _status = new Watched<AuthStatus>(
    { status: "unauthenticated" },
    authStatusEqualFn,
  );
  private bootPhaseHistory: BootPhaseEntry[] = [
    { phase: "disconnected", timestamp: new Date() },
  ];
  private logger: Logger;
  private socket: Socket | null = null;
  // Re-arm: socket.io retries transport errors, but gives up on a handshake
  // rejection (socket.active === false). This retries that case, which is
  // usually transient (not yet provisioned, token rotation, Hub restarting).
  private reArmTimeoutId: NodeJS.Timeout | null = null;
  private readonly reArmBackoff = new ReArmBackoff();
  private isShuttingDown = false;
  // Set once the process starts shutting down; a hub kick then stays a disconnect.
  private shutdownBegun = false;
  // True only while disconnect() is mid-teardown; connect() no-ops during it.
  private disconnecting = false;
  private lastConnectProps: { setupOwnerId?: string; label?: string } | null =
    null;
  private readonly hubUrl: string;
  private readonly connectionTimeout: number;
  private readonly reconnectionDelayMax: number;
  private readonly handshakeRetryDelayMax: number;
  private readonly oauthCallbackUrl: string | undefined;
  private readonly setupChangeSender: ThrottledSender;
  private readonly usageStatsSender: UsageStatsSender;
  private readonly toolCallBatcher: ToolCallBatcher;
  private readonly sendToolCallsAcked: FlushSend<ToolCallEventInput>;
  private readonly setupManager: SetupManagerI;
  private readonly catalogManager: CatalogManagerI;
  private readonly envVarManager: EnvVarManager;
  private readonly configService: ConfigServiceForHub;
  private readonly identityService: IdentityServiceI;
  private readonly behaviorService: BehaviorServiceI;
  private readonly upstreamHandler: TargetServerChangeNotifier &
    UpstreamHandlerOAuthHandler;
  private readonly personalSkillsListeners = new Set<
    (payload: SetPersonalSkillsPayload) => void
  >();
  private readonly publishedSkillsListeners = new Set<
    (payload: SetPublishedSkillsPayload) => void
  >();
  readonly savedSetups: SavedSetupsClient;

  constructor(
    logger: Logger,
    setupManager: SetupManagerI,
    catalogManager: CatalogManagerI,
    envVarManager: EnvVarManager,
    configService: ConfigServiceForHub,
    identityService: IdentityServiceI,
    behaviorService: BehaviorServiceI,
    upstreamHandler: TargetServerChangeNotifier & UpstreamHandlerOAuthHandler,
    getUsageStats: () => WebappBoundPayloadOf<"usage-stats">,
    options: HubServiceOptions = {},
  ) {
    this.logger = logger.child({ component: "HubService" });
    this.setupManager = setupManager;
    this.catalogManager = catalogManager;
    this.envVarManager = envVarManager;
    this.configService = configService;
    this.identityService = identityService;
    this.behaviorService = behaviorService;
    this.upstreamHandler = upstreamHandler;
    this.hubUrl = options.hubUrl ?? env.HUB_WS_URL;
    this.connectionTimeout =
      options.connectionTimeout ?? env.HUB_CONNECTION_TIMEOUT_MS;
    this.reconnectionDelayMax =
      options.reconnectionDelayMax ?? env.HUB_RECONNECT_DELAY_MAX_MS;
    this.handshakeRetryDelayMax =
      options.handshakeRetryDelayMax ?? env.HUB_HANDSHAKE_RETRY_DELAY_MAX_MS;
    this.oauthCallbackUrl = options.oauthCallbackUrl;

    const createSender =
      (eventName: WebappBoundEventName) =>
      (message: ThrottledMessage): void => {
        const { payload, correlationId } = message;
        if (!this.socket || this.status.status !== "authenticated") {
          this.logger.debug("Cannot send message, not connected to Hub");
          return;
        }
        const envelopedMessage = wrapInEnvelope({ payload, correlationId });
        this.logger.debug("Sending enveloped message to Hub", {
          eventName,
          messageId: envelopedMessage.metadata.id,
        });
        this.socket.emit(eventName, envelopedMessage);
      };

    this.setupChangeSender = new ThrottledSender(createSender("setup-change"));
    this.usageStatsSender = new UsageStatsSender(
      logger.child({ component: "UsageStatsSender" }),
      getUsageStats,
      env.USAGE_STATS_INTERVAL_MS,
    );
    this.toolCallBatcher = createToolCallBatcher({
      logger: logger.child({ component: "ToolCallBatcher" }),
      intervalMs:
        options.toolCallBatchIntervalMs ?? env.TOOL_CALL_BATCH_INTERVAL_MS,
      getEmitTarget: () => this.toolCallEmitTarget(),
    });
    this.sendToolCallsAcked = createAckedToolCallSend({
      logger: logger.child({ component: "ToolCallBatcher" }),
      waitForAckSocket: (params) => this.waitForSocketAdapter(params),
    });
    this.savedSetups = new SavedSetupsClient(
      () => this.getSocketAdapter(),
      logger,
    );
  }

  getSocketAdapter(): HubEmitSocketAdapter | null {
    if (!this.socket || this.status.status !== "authenticated") {
      return null;
    }
    const socket = this.socket;
    return {
      emit: (event, envelope) => socket.emit(event, envelope),
      emitWithAck: (event, envelope, options) =>
        socket
          .timeout(options?.timeoutMs ?? ACK_TIMEOUT_MS)
          .emitWithAck(event, envelope), // TODO can this be better typed?
    };
  }

  async waitForSocketAdapter(params: {
    timeoutMs: number;
  }): Promise<HubEmitSocketAdapter | null> {
    const ready = this.getSocketAdapter();
    if (ready) return ready;
    if (this.socketWontComeBack()) return null;
    return new Promise((resolve) => {
      const wait = { settled: false, stopListening: (): void => {} };
      const finish = (): void => {
        if (wait.settled) return;
        wait.settled = true;
        clearTimeout(timer);
        wait.stopListening();
        resolve(this.getSocketAdapter());
      };
      const timer = setTimeout(finish, params.timeoutMs);
      wait.stopListening = this._status.addListener((status) => {
        if (status.status === "authenticated" || this.socketWontComeBack()) {
          finish();
        }
      });
    });
  }

  // Shutting down on a socket that won't reconnect: an emit there is discarded unsent.
  private toolCallEmitTarget(): ToolCallEmitTarget {
    if (this.shutdownBegun && this.socket && this.socketWontComeBack()) {
      return "hold";
    }
    return this.socket;
  }

  // Neither reconnecting nor due to re-arm (e.g. kicked or refused while shutting down).
  private socketWontComeBack(): boolean {
    return !this.socket || (!this.socket.active && !this.reArmTimeoutId);
  }

  get status(): AuthStatus {
    return this._status.get();
  }

  addStatusListener(listener: (status: AuthStatus) => void): void {
    this._status.addListener(listener);
  }

  addPersonalSkillsListener(
    listener: (payload: SetPersonalSkillsPayload) => void,
  ): void {
    this.personalSkillsListeners.add(listener);
  }

  addPublishedSkillsListener(
    listener: (payload: SetPublishedSkillsPayload) => void,
  ): void {
    this.publishedSkillsListeners.add(listener);
  }

  get latestBootPhase(): BootPhase {
    const sorted = this.bootPhaseHistorySnapshot;
    return sorted[sorted.length - 1]?.phase ?? "disconnected";
  }

  get bootPhaseHistorySnapshot(): BootPhaseEntry[] {
    return [...this.bootPhaseHistory].sort(
      (a, b) => a.timestamp.getTime() - b.timestamp.getTime(),
    );
  }

  async initialize(): Promise<void> {
    // Wire hooks to send setup changes to Hub
    // These are suppressed during digest operations in SetupManager because we will want to
    // send a single consolidated change after the digest is done, representing the final state and that
    // it was a "digest" operation (source = "hub").
    this.configService.registerPostCommitHook(
      (committedConfig: Config): Promise<void> => {
        if (this.setupManager.isDigesting()) {
          return Promise.resolve();
        }
        const payload =
          this.setupManager.buildUserConfigChangePayload(committedConfig);
        if (payload) {
          this.sendThrottledSetupChange(payload);
        }
        return Promise.resolve();
      },
    );

    this.upstreamHandler.registerPostChangeHook(
      "hub-target-servers-change",
      (servers: TargetServer[]) => {
        // Send usage stats whenever target servers change (connect/disconnect)
        if (this.socket) {
          this.usageStatsSender.sendNow(this.socket);
        }

        if (this.setupManager.isDigesting()) {
          return;
        }
        const payload =
          this.setupManager.buildUserTargetServersChangePayload(servers);
        if (payload) {
          this.sendThrottledSetupChange(payload);
        }
      },
    );

    await this.connect({
      setupOwnerId: env.INSTANCE_KEY,
      label: env.INSTANCE_NAME,
    });
  }

  async connect(props: {
    setupOwnerId?: string;
    label?: string;
  }): Promise<AuthStatus> {
    if (!env.IS_ENTERPRISE) {
      return {
        status: "unauthenticated",
        connectionError: new HubConnectionError(
          "Hub connection requires enterprise mode",
        ),
      };
    }
    const { setupOwnerId, label } = props;
    if (!setupOwnerId) {
      this.logger.error("Cannot connect to Hub: setupOwnerId is not provided");
      return {
        status: "unauthenticated",
        connectionError: new HubConnectionError(
          "setupOwnerId is required to connect to Hub",
        ),
      };
    }
    // Idempotent fire-and-forget: ensure a socket exists, return current status.
    // Callers observe status; reconnection runs in the background (socket.io for
    // transport, re-arm for handshake rejection).
    // A teardown is in flight; don't race it. The next connect() reconnects.
    if (this.disconnecting) {
      return this._status.get();
    }
    this.lastConnectProps = props;
    this.isShuttingDown = false;

    // A socket already exists: no-op, and crucially leave any pending re-arm
    // running — cancelling it here would strand a handshake-rejected instance.
    if (this.socket) {
      return this._status.get();
    }

    // Building a fresh socket, so drop any pending re-arm (this attempt replaces it).
    this.clearReArmTimer();
    this.logger.info("Connecting to Hub with authentication");
    this.socket = io(this.hubUrl, {
      path: "/v1/ws",
      transports: ["websocket"],
      upgrade: true,
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: HUB_RECONNECT_DELAY_MS,
      reconnectionDelayMax: this.reconnectionDelayMax,
      randomizationFactor: HUB_RECONNECT_RANDOMIZATION_FACTOR,
      auth: this.handshakeAuth({ setupOwnerId, label }),
      timeout: this.connectionTimeout,
    });

    this.setupEventHandlers();
    return this._status.get();
  }

  async flushFinal(): Promise<void> {
    // Never connected, or disconnected on purpose: there is no Hub to confirm the send.
    if (this.socket === null) {
      this.logger.debug("Skipping final tool-call flush: no Hub socket");
      return;
    }
    await this.toolCallBatcher.flushNow(this.sendToolCallsAcked);
  }

  async shutdown(): Promise<void> {
    await this.disconnect();
  }

  async disconnect(): Promise<void> {
    // Explicit teardown: stop the re-arm so it doesn't reconnect us.
    this.isShuttingDown = true;
    // Guard the async teardown: a connect() racing the awaits below would
    // otherwise no-op on the still-present socket and then we'd null it,
    // stranding the instance. While disconnecting, connect() is a no-op.
    this.disconnecting = true;
    this.clearReArmTimer();
    this.reArmBackoff.reset();
    this.usageStatsSender.stop();
    try {
      if (this.shutdownBegun) {
        // Shutdown already sent its rows with acks; this last plain flush is best-effort.
        const pending = this.toolCallBatcher.pendingCount;
        // Only a Hub connection has queued emits to lose; without one (personal mode) stay quiet.
        if (
          pending > 0 &&
          this.socket !== null &&
          this.status.status !== "authenticated"
        ) {
          // The disconnect below discards emits socket.io queued while reconnecting.
          this.logger.warn("Discarding tool-call rows: Hub not authenticated", {
            eventCount: pending,
          });
        }
        await this.toolCallBatcher.shutdown();
        this.setupChangeSender.shutdown();
      } else {
        // Logout: confirm the last tool calls, and let the plain setup-change emit land.
        this.toolCallBatcher.stop();
        this.setupChangeSender.shutdown();
        await this.toolCallBatcher.flushNow(this.sendToolCallsAcked);
        await new Promise<void>((resolve) =>
          setTimeout(resolve, LOGOUT_SEND_GRACE_MS),
        );
      }
      if (this.socket) {
        this.logger.info("Disconnecting from Hub");
        this.socket.disconnect();
        this.socket = null;
      }
      this._status.set({ status: "unauthenticated" });
    } finally {
      this.disconnecting = false;
    }
  }

  sendThrottledSetupChange(
    payload: WebappBoundPayloadOf<"setup-change">,
  ): void {
    this.setupChangeSender.send("setup-change", payload);
  }

  recordToolCall(params: {
    serverName: string;
    toolName: string;
    clientName: string | undefined;
    consumerTag: string | undefined;
    durationMs: number;
    isError: boolean;
    isCallFailure: boolean;
  }): void {
    const errorType = errorTypeOf(params);

    this.toolCallBatcher.add([
      {
        timestamp: new Date(),
        serverName: params.serverName,
        toolName: params.toolName,
        clientName: params.clientName,
        consumerTag: params.consumerTag,
        durationMs: params.durationMs,
        errorType,
      },
    ]);
  }

  sendImmediateSetupChange(
    payload: WebappBoundPayloadOf<"setup-change">,
    correlationId?: string,
  ): void {
    this.setupChangeSender.sendNow({
      key: "setup-change",
      payload,
      correlationId,
    });
  }

  async emitDynamicCapabilitiesMatching(
    payload: DynamicCapabilitiesMatchingPayload,
  ): Promise<DynamicCapabilitiesMatchingAck> {
    if (!this.socket || this.status.status !== "authenticated") {
      return { success: false, error: "Not connected to Hub" };
    }
    const envelope = wrapInEnvelope({ payload });
    this.logger.debug("Sending dynamic-capabilities-matching to Hub", {
      messageId: envelope.metadata.id,
    });
    try {
      const ack: unknown = await this.socket
        .timeout(env.LLM_REQUEST_TIMEOUT_MS)
        .emitWithAck(
          WEBAPP_BOUND_EVENTS.DYNAMIC_CAPABILITIES_MATCHING,
          envelope,
        );
      const parsed = dynamicCapabilitiesMatchingAckSchema.safeParse(ack);
      if (!parsed.success) {
        this.logger.error(
          "Invalid dynamic-capabilities-matching ack from Hub",
          {
            error: parsed.error,
            ack,
          },
        );
        return { success: false, error: "Invalid response from Hub" };
      }
      return parsed.data;
    } catch (e) {
      this.logger.error("dynamic-capabilities-matching request failed", {
        ...loggableError(e),
      });
      return { success: false, error: "Request failed" };
    }
  }

  private setupEventHandlers(): void {
    if (!this.socket) return;

    this.socket.on("connect", () => {
      // Connected: stop any pending re-arm. The backoff resets only once the Hub
      // accepts us (behavior received), since a connect the Hub then drops is no success.
      this.clearReArmTimer();
      this.logger.info("Connected to Hub");
      this._status.set({ status: "authenticated" });
      this.bootPhaseHistory = [];
      this.transitionBootPhase("connected");
      if (this.socket) {
        this.usageStatsSender.start(this.socket);
        this.toolCallBatcher.start();
      }
    });

    this.socket.on("connect_error", (e) => {
      const error = makeError(e);
      this.logger.error("Failed to connect to Hub", loggableError(error));
      this._status.set({
        status: "unauthenticated",
        connectionError: new HubUnavailableError("Failed to connect to hub", {
          cause: error,
        }),
      });
      this.handleConnectionDrop({ afterConnect: false });
    });

    this.socket.on("disconnect", (reason, details) => {
      this.logger.info("Disconnected from Hub", { reason, details });
      this.usageStatsSender.stop();
      // Stop the batcher symmetrically; the connect handler restarts it on
      // reconnect. Left running, its flush interval keeps draining the buffer
      // and, once the socket is gone, silently drops tool-call events.
      this.toolCallBatcher.stop();
      this._status.set({
        status: "unauthenticated",
        connectionError: new HubConnectionError(
          `Disconnected from Hub: ${reason}`,
        ),
      });
      // A kick while we are shutting down is the hub's drain; reconnecting would be futile.
      if (this.shutdownBegun && reason === "io server disconnect") return;
      this.handleConnectionDrop({ afterConnect: true });
    });

    this.socket.on("apply-setup", async (envelope: unknown) => {
      try {
        const parseResult = envelopedApplySetupSafeParse(envelope);
        if (!parseResult.success) {
          this.logger.error("Failed to parse apply-setup message", {
            error: parseResult.error,
            envelope,
          });
          return;
        }
        const metadata = parseResult.data.metadata;
        const message = parseResult.data.payload;
        const correlationId = metadata.correlationId;
        this.logger.info("Received apply-setup message from Hub", {
          setupId: message.setupId,
          correlationId,
        });
        // Apply setup and get the resulting payload to send back
        const setupChangePayload = await this.setupManager.applySetup(message);
        this.transitionBootPhase("setup-received");
        this.sendImmediateSetupChange(setupChangePayload, correlationId);
        this.logger.info("Sent setup-change response to Hub", {
          source: setupChangePayload.source,
          correlationId,
        });
      } catch (e) {
        this.logger.error("Failed to handle apply-setup", {
          ...loggableError(e),
          envelope,
        });
      }
    });

    this.socket.on(
      "set-catalog",
      async (envelope: unknown, ack?: (res: { ok: boolean }) => void) => {
        try {
          const parseResult = envelopedLoadCatalogSafeParse(envelope);
          if (!parseResult.success) {
            this.logger.error("Failed to parse set-catalog message", {
              error: parseResult.error,
              envelope,
            });
            ack?.({ ok: false });
            return;
          }
          const metadata = parseResult.data.metadata;
          const message = parseResult.data.payload;
          const id = metadata.id;
          this.logger.info("Received set-catalog message from Hub", {
            serverCount: message.items.length,
            serverNames: message.items.map((i) => i.server.name),
            messageId: id,
          });

          // Load the catalog into the catalog manager attribute used for local storage
          this.catalogManager.setCatalog(message);
          this.transitionBootPhase("catalog-received");
          ack?.({ ok: true });
        } catch (e) {
          this.logger.error("Failed to handle set-catalog", {
            ...loggableError(e),
            envelope,
          });
          ack?.({ ok: false });
        }
      },
    );

    this.socket.on(
      "set-identity",
      (envelope: unknown, ack?: (res: { ok: boolean }) => void) => {
        try {
          const parseResult = envelopedSetIdentitySafeParse(envelope);
          if (!parseResult.success) {
            this.logger.error("Failed to parse set-identity message", {
              error: parseResult.error,
              envelope,
            });
            ack?.({ ok: false });
            return;
          }
          const message = parseResult.data.payload;
          this.logger.info("Received set-identity message from Hub", {
            tenantId: message.tenantId,
            entityType: message.entityType,
            role: message.entityType === "user" ? message.role : undefined,
          });

          this.identityService.setIdentity(message);
          this.transitionBootPhase("identity-received");
          ack?.({ ok: true });
        } catch (e) {
          this.logger.error("Failed to handle set-identity", {
            ...loggableError(e),
            envelope,
          });
          ack?.({ ok: false });
        }
      },
    );

    this.socket.on(
      "set-mcpx-behavior",
      (envelope: unknown, ack?: (res: Ack) => void) => {
        try {
          const parseResult = envelopedSetBehaviorSafeParse(envelope);
          if (!parseResult.success) {
            this.logger.error("Failed to parse set-mcpx-behavior message", {
              error: parseResult.error,
              envelope,
            });
            ack?.({
              ok: false,
              failureMessage: `Failed to parse set-mcpx-behavior envelope: ${parseResult.error.message}`,
            } satisfies Ack);
            return;
          }
          const message = parseResult.data.payload;
          this.logger.info("Received set-mcpx-behavior message from Hub", {
            featureFlags: Object.keys(
              message.mcpxBehaviorSettings.featureFlags,
            ),
            policies: Object.keys(message.mcpxBehaviorSettings.policies),
            messageTimestamp: message.timestamp,
          });
          const isLiveUpdate = this.handshakeAccepted;
          const applied = this.behaviorService.applyBehaviorSettings({
            newValues: message.mcpxBehaviorSettings,
            timestamp: message.timestamp,
          });
          if (applied && !isLiveUpdate) {
            this.transitionBootPhase("behavior-received");
            this.reArmBackoff.reset();
          }
          ack?.({ ok: true } satisfies Ack);
        } catch (e) {
          this.logger.error("Failed to handle set-mcpx-behavior", {
            ...loggableError(e),
            envelope,
          });
          ack?.({
            ok: false,
            failureMessage: makeError(e).message,
          } satisfies Ack);
        }
      },
    );

    this.socket.on(
      "set-personal-skills",
      (envelope: unknown, ack?: (res: { ok: boolean }) => void) => {
        try {
          const parseResult = envelopedSetPersonalSkillsSafeParse(envelope);
          if (!parseResult.success) {
            this.logger.error("Failed to parse set-personal-skills message", {
              error: parseResult.error,
              envelope,
            });
            ack?.({ ok: false });
            return;
          }
          const message = parseResult.data.payload;
          this.logger.info("Received set-personal-skills message from Hub", {
            count: message.skills.length,
          });
          this.transitionBootPhase("personal-skills-received");
          this.personalSkillsListeners.forEach((listener) => listener(message));
          ack?.({ ok: true });
        } catch (e) {
          this.logger.error("Failed to handle set-personal-skills", {
            ...loggableError(e),
            envelope,
          });
          ack?.({ ok: false });
        }
      },
    );

    this.socket.on(
      "set-published-skills",
      (envelope: unknown, ack?: (res: { ok: boolean }) => void) => {
        try {
          const parseResult = envelopedSetPublishedSkillsSafeParse(envelope);
          if (!parseResult.success) {
            this.logger.error("Failed to parse set-published-skills message", {
              error: parseResult.error,
              envelope,
            });
            ack?.({ ok: false });
            return;
          }
          const message = parseResult.data.payload;
          this.logger.info("Received set-published-skills message from Hub", {
            count: message.skills.length,
          });
          this.transitionBootPhase("published-skills-received");
          this.publishedSkillsListeners.forEach((listener) =>
            listener(message),
          );
          ack?.({ ok: true });
        } catch (e) {
          this.logger.error("Failed to handle set-published-skills", {
            ...loggableError(e),
            envelope,
          });
          ack?.({ ok: false });
        }
      },
    );

    this.socket.on("boot-complete", () => {
      this.transitionBootPhase("boot-complete");
      const touched = new Set(this.bootPhaseHistory.map((e) => e.phase));
      const missing = REQUIRED_BOOT_PHASES.filter((p) => !touched.has(p));
      if (missing.length) {
        this.logger.warn("Boot completed with missing phases", { missing });
      } else {
        this.logger.info("Hub boot sync complete");
      }
    });

    this.socket.on(
      "set-profile-secrets",
      (envelope: unknown, ack?: (res: Ack) => void) => {
        try {
          const parseResult = envelopedSetProfileSecretsSafeParse(envelope);
          if (!parseResult.success) {
            this.logger.error("Failed to parse set-profile-secrets message", {
              error: parseResult.error,
              envelope,
            });
            ack?.({
              ok: false,
              failureMessage: `Failed to parse set-profile-secrets envelope: ${parseResult.error.message}`,
            } satisfies Ack);
            return;
          }
          const message = parseResult.data.payload;
          this.logger.info("Received set-profile-secrets message from Hub", {
            profileSecretCount: Object.keys(message.profileSecrets).length,
            messageTimestamp: message.timestamp,
          });
          const isLiveUpdate = this.bootPhaseHistory.some(
            (e) => e.phase === "profile-secrets-received",
          );
          const applied = this.envVarManager.applyProfileSecrets({
            entries: message.profileSecrets,
            timestamp: message.timestamp,
          });
          if (applied && !isLiveUpdate) {
            this.transitionBootPhase("profile-secrets-received");
          }
          ack?.({ ok: true } satisfies Ack);
        } catch (e) {
          this.logger.error("Failed to handle set-profile-secrets", {
            ...loggableError(e),
            envelope,
          });
          ack?.({
            ok: false,
            failureMessage: makeError(e).message,
          } satisfies Ack);
        }
      },
    );

    this.socket.on(
      "set-oauth-credentials",
      (envelope: unknown, ack?: (res: Ack) => void) => {
        try {
          const parseResult = envelopedSetOauthCredentialsSafeParse(envelope);
          if (!parseResult.success) {
            this.logger.error("Failed to parse set-oauth-credentials message", {
              error: parseResult.error,
              envelope,
            });
            ack?.({
              ok: false,
              failureMessage: `Failed to parse set-oauth-credentials envelope: ${parseResult.error.message}`,
            } satisfies Ack);
            return;
          }
          const message = parseResult.data.payload;
          this.logger.info("Received set-oauth-credentials message from Hub", {
            oauthCredentialCount: Object.keys(message.oauthCredentials).length,
            messageTimestamp: message.timestamp,
          });
          const isLiveUpdate = this.bootPhaseHistory.some(
            (e) => e.phase === "oauth-credentials-received",
          );
          const applied = this.envVarManager.applyOauthCredentials({
            entries: message.oauthCredentials,
            timestamp: message.timestamp,
          });
          if (applied && !isLiveUpdate) {
            this.transitionBootPhase("oauth-credentials-received");
          }
          ack?.({ ok: true } satisfies Ack);
        } catch (e) {
          this.logger.error("Failed to handle set-oauth-credentials", {
            ...loggableError(e),
            envelope,
          });
          ack?.({
            ok: false,
            failureMessage: makeError(e).message,
          } satisfies Ack);
        }
      },
    );

    this.socket.on("check-pending-sign-ins", () => {
      void this.upstreamHandler.checkPendingSignIns();
    });

    this.socket.on("initiate-oauth", async (envelope: unknown) => {
      try {
        const parseResult = envelopedInitiateOAuthSafeParse(envelope);
        if (!parseResult.success) {
          this.logger.error("Failed to parse initiate-oauth message", {
            error: parseResult.error,
            envelope,
          });
          return;
        }
        const metadata = parseResult.data.metadata;
        const message = parseResult.data.payload;
        const correlationId = metadata.correlationId;
        this.logger.info("Received initiate-oauth message from Hub", {
          serverName: message.serverName,
          correlationId,
        });

        const result = await this.upstreamHandler.initiateOAuthForServer({
          targetServerName: message.serverName,
          callbackUrl: this.oauthCallbackUrl,
        });

        // Send oauth-authorization-required response back to Hub
        const responsePayload = {
          serverName: message.serverName,
          authorizationUrl: result.authorizationUrl,
          userCode: result.userCode,
        };
        const envelopedResponse = wrapInEnvelope({
          payload: responsePayload,
          correlationId,
        });
        this.socket?.emit("oauth-authorization-required", envelopedResponse);
        this.logger.debug("Sent oauth-authorization-required response to Hub", {
          serverName: message.serverName,
          correlationId,
        });
      } catch (e) {
        this.logger.error("Failed to handle initiate-oauth", {
          ...loggableError(e),
          envelope,
        });
      }
    });
  }

  private transitionBootPhase(newPhase: BootPhase): void {
    const previousPhase = this.latestBootPhase;
    // Boot is over; steady-state pushes reuse the same events and carry no
    // ordering guarantees, so they don't feed the tracker.
    if (previousPhase === "boot-complete") return;
    this.bootPhaseHistory.push({ phase: newPhase, timestamp: new Date() });

    const phases = this.bootPhaseHistorySnapshot.map((entry) => entry.phase);
    if (!isValidPhaseSequence(phases)) {
      this.logger.warn("Boot phase sequence out of order", {
        previousPhase,
        newPhase,
        history: phases,
      });
    }

    this.logger.info("Boot phase transitioned", {
      from: previousPhase,
      to: newPhase,
    });
  }

  // The Hub sends the behavior first and aborts the handshake if it is not acked,
  // so receiving it is the earliest sign the Hub accepted this connection.
  private get handshakeAccepted(): boolean {
    return this.bootPhaseHistory.some((e) => e.phase === "behavior-received");
  }

  beginShutdown(): void {
    this.shutdownBegun = true;
    // A pending re-arm would never reconnect now; drop it so waits see the socket is gone.
    this.clearReArmTimer();
    // socket.io resends this auth on reconnect: the Hub must not let it take the owner back.
    if (this.socket && this.lastConnectProps?.setupOwnerId) {
      this.socket.auth = this.handshakeAuth({
        setupOwnerId: this.lastConnectProps.setupOwnerId,
        label: this.lastConnectProps.label,
      });
    }
  }

  // draining tells the Hub this pod is shutting down: it may send rows, never take its owner.
  private handshakeAuth(params: {
    setupOwnerId: string;
    label?: string;
  }): Record<string, unknown> {
    return {
      setupOwnerId: params.setupOwnerId,
      label: params.label,
      version: env.VERSION,
      runtimeCredential: env.MCPX_RUNTIME_CREDENTIAL,
      ...(this.shutdownBegun && { draining: true }),
    };
  }

  // socket.io retries while socket.active; we only step in once it gives up.
  // A drop after connect but before the handshake gets the long cap, so a Hub
  // that keeps rejecting us is not hammered; plain connect errors retry fast.
  private handleConnectionDrop(params: { afterConnect: boolean }): void {
    if (this.socket?.active) return;
    const rejectedMidHandshake = params.afterConnect && !this.handshakeAccepted;
    this.scheduleReArm({
      capMs: rejectedMidHandshake
        ? this.handshakeRetryDelayMax
        : this.reconnectionDelayMax,
    });
  }

  private clearReArmTimer(): void {
    if (this.reArmTimeoutId) {
      clearTimeout(this.reArmTimeoutId);
      this.reArmTimeoutId = null;
    }
  }

  private scheduleReArm(params: { capMs: number }): void {
    if (
      this.isShuttingDown ||
      this.shutdownBegun ||
      this.reArmTimeoutId ||
      !this.lastConnectProps
    ) {
      return;
    }
    const delay = this.reArmBackoff.next({ capMs: params.capMs });
    this.logger.info("Scheduling Hub re-arm reconnect", {
      delayMs: delay,
      attempt: this.reArmBackoff.attemptCount,
      capMs: params.capMs,
    });
    this.reArmTimeoutId = setTimeout(() => {
      this.reArmTimeoutId = null;
      // A re-arm follows only a kick or a rejection; once shutting down, stay disconnected.
      if (this.isShuttingDown || this.shutdownBegun || !this.lastConnectProps)
        return;
      if (this.status.status === "authenticated") return;
      // Drop the dead socket so connect() builds a fresh one.
      this.socket?.close();
      this.socket = null;
      void this.connect(this.lastConnectProps);
    }, delay);
  }
}

function errorTypeOf(params: {
  isError: boolean;
  isCallFailure: boolean;
}): "call_failed" | "tool_error" | null {
  if (!params.isError) return null;
  return params.isCallFailure ? "call_failed" : "tool_error";
}
