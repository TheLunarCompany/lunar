import { systemClock } from "@aigw/core/time";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import path from "path";
import { TelemetryLogger, loggableError } from "@aigw/core/logging";
import { ConfigService } from "../config.js";
import { env } from "../env.js";
import { OAuthSessionManager } from "../server/oauth-session-manager.js";
import { ExtendedClientBuilder } from "./client-extension.js";
import { ControlPlaneService } from "./control-plane-service.js";
import { MetricRecorder } from "./metrics.js";
import { OAuthConnectionHandler } from "./oauth-connection-handler.js";
import { PermissionManager } from "./permissions.js";
import {
  FileServerConfigManager,
  InMemoryServerConfigManager,
  ServerConfigManager,
} from "./server-config-manager.js";
import { SessionsManager } from "./sessions.js";
import { SystemStateTracker } from "./system-state.js";
import { UpstreamHandler } from "./upstream-handler.js";
import { TargetServerConnectionFactory } from "./target-server-connection-factory.js";
import { ConfigValidator } from "./config-validator.js";
import { AuditLogService } from "./audit-log/audit-log-service.js";
import {
  AuditLogPersistence,
  FileAuditLogPersistence,
} from "./audit-log/audit-log-persistence.js";
import { HubAuditLogPersistence } from "./audit-log/hub-audit-log-persistence.js";
import { diffConfigForAudit } from "./audit-log/audit-log-diff.js";
import { HubService } from "./hub.js";
import { UIConnections } from "./connections.js";
import { SetupManager } from "./setup-manager.js";
import { CatalogManager } from "./catalog-manager.js";
import { IdentityService } from "./identity-service.js";
import { EnvVarManager } from "./env-var-manager.js";
import { WebappBoundPayloadOf } from "@mcpx/webapp-protocol/messages";
import { buildUsageStatsPayload } from "./usage-stats-sender.js";
import { ToolTokenEstimator } from "./tool-token-estimator.js";
import {
  DynamicCapabilitiesService,
  createLLMService,
} from "../internal-tools/index.js";
import { OAuthToolsService } from "./oauth-tools.js";
import {
  InternalCapabilitiesService,
  wireInternalCapabilityProvider,
} from "./internal-capabilities-service.js";
import { OAuthTokenStoreI } from "./oauth-token-store.js";
import { DiskTokenStore } from "./disk-token-store.js";
import { HubTokenClient } from "./hub-token-client.js";
import { HubDownstreamSessionClient } from "./hub-downstream-session-client.js";
import { CapabilityRegistry } from "./capability-registry.js";
import {
  CapabilityResolver,
  DeferredPermissionCheck,
} from "./capability-resolver.js";
import { buildSkillServices, SkillServices } from "./skills/index.js";
import { BehaviorService } from "./behavior-service.js";
import { InFlightRequests } from "./in-flight-requests.js";
import { shutdownBudget } from "./shutdown-budget.js";
import { runShutdownSequence, ShutdownStep } from "./shutdown-sequence.js";

export interface ServicesOptions {
  hubUrl?: string;
}

export class Services {
  private shutdownStartListeners: Array<() => void> = [];
  private _sessions: SessionsManager;
  private _upstreamHandler: UpstreamHandler;
  private _permissionManager: PermissionManager;
  private _systemStateTracker: SystemStateTracker;
  private _controlPlane: ControlPlaneService;
  private _metricsRecord: MetricRecorder;
  private _hubService: HubService;
  private _config: ConfigService;
  private _auditLogService: AuditLogService;
  private _connections: UIConnections;
  private _setupManager: SetupManager;
  private _catalogManager: CatalogManager;
  private _identityService: IdentityService;
  private _behaviorService: BehaviorService;
  private _envVarManager: EnvVarManager;
  private _dynamicCapabilities: DynamicCapabilitiesService;
  private _oauthTools: OAuthToolsService;
  private _oauthSessionManager: OAuthSessionManager;
  private _capabilityRegistry: CapabilityRegistry;
  private _capabilityResolver: CapabilityResolver;
  private _internalCapabilities: InternalCapabilitiesService;
  private _skills: SkillServices;
  private _toolTokenEstimator: ToolTokenEstimator;
  private _inFlight: InFlightRequests;

  private logger: TelemetryLogger;
  private initialized = false;

  constructor(
    config: ConfigService,
    meterProvider: MeterProvider,
    logger: TelemetryLogger,
    options: ServicesOptions = {},
  ) {
    this._config = config;
    const startupLogger = logger.child({ component: "Services" });

    startupLogger.info("Constructing services...");

    const systemStateTracker = new SystemStateTracker(systemClock, logger, {
      disconnectedRetentionMs: env.AGENT_DISCONNECTED_RETENTION_MIN * 60_000,
    });
    this._systemStateTracker = systemStateTracker;

    this._identityService = new IdentityService(logger, {
      isEnterprise: env.IS_ENTERPRISE,
    });

    this._envVarManager = new EnvVarManager(logger);

    this._catalogManager = new CatalogManager(
      logger,
      this._identityService,
      this._envVarManager,
      env.STRICTNESS_REQUIRED,
    );

    const extendedClientBuilder = new ExtendedClientBuilder(config, logger);

    const hubTokenStore: OAuthTokenStoreI = env.IS_ENTERPRISE
      ? new HubTokenClient(() => this._hubService.getSocketAdapter(), logger)
      : new DiskTokenStore(path.join(process.cwd(), ".mcpx", "tokens"), logger);

    this._oauthSessionManager = new OAuthSessionManager(
      logger.child({ component: "OAuthSessionManager" }),
      hubTokenStore,
      this._envVarManager,
      this._catalogManager,
      config.getConfig().staticOauth,
    );
    const oauthSessionManager = this._oauthSessionManager;

    const serverConfigManager: ServerConfigManager = env.IS_ENTERPRISE
      ? new InMemoryServerConfigManager()
      : new FileServerConfigManager(
          path.resolve(env.SERVERS_CONFIG_PATH),
          logger.child({ component: "ServerConfigManager" }),
        );

    const oauthConnectionHandler = new OAuthConnectionHandler(
      oauthSessionManager,
      extendedClientBuilder,
      logger.child({ component: "OAuthConnectionHandler" }),
    );
    const auditLogPersistence: AuditLogPersistence = env.IS_ENTERPRISE
      ? new HubAuditLogPersistence({
          getSocket: () => this._hubService.getSocketAdapter(),
          waitForSocket: (params) =>
            this._hubService.waitForSocketAdapter(params),
          logger,
        })
      : new FileAuditLogPersistence(
          env.AUDIT_LOG_DIR,
          env.AUDIT_LOG_RETENTION_HOURS,
          systemClock,
          logger.child({ component: "AuditLogPersistence" }),
        );

    this._auditLogService = new AuditLogService(
      systemClock,
      logger.child({ component: "AuditLogService" }),
      auditLogPersistence,
    );

    this._behaviorService = new BehaviorService(
      this._auditLogService,
      {
        featureFlags: {
          strictnessRequired: env.STRICTNESS_REQUIRED,
          enableResourceCapability: env.ENABLE_RESOURCE_CAPABILITY,
          enablePromptCapability: env.ENABLE_PROMPT_CAPABILITY,
          enableSkillScoping: env.ENABLE_SKILL_SCOPING,
        },
        policies: {
          logLevel: env.LOG_LEVEL,
          stdioServersEnabled: env.ENABLE_STDIO_MCP_SERVERS,
          dockerInDockerEnabled: env.DIND_ENABLED,
        },
      },
      logger,
    );

    const connectionFactory = new TargetServerConnectionFactory(
      extendedClientBuilder,
      logger.child({ component: "ConnectionFactory" }),
      this._identityService,
      this._behaviorService,
      this._envVarManager,
    );

    // Real encoder is loaded lazily in initialize() (sandbox-analysis only).
    const toolTokenEstimator = new ToolTokenEstimator();
    this._toolTokenEstimator = toolTokenEstimator;

    const capabilityRegistry = new CapabilityRegistry(logger);
    this._capabilityRegistry = capabilityRegistry;

    // Constructed before the resolver, which injects it.
    this._permissionManager = new PermissionManager(logger);

    // Initialized after the skill services are built below.
    const permissionCheck = new DeferredPermissionCheck();

    const capabilityResolver = new CapabilityResolver(
      capabilityRegistry,
      this._catalogManager,
      permissionCheck,
      logger,
    );
    this._capabilityResolver = capabilityResolver;

    this._catalogManager.subscribe((change) => {
      this._systemStateTracker.updateTargetServerDisplayNames(
        change.displayNameChanges,
      );
    });

    const upstreamHandler = new UpstreamHandler(
      this._systemStateTracker,
      serverConfigManager,
      connectionFactory,
      oauthConnectionHandler,
      this._catalogManager,
      toolTokenEstimator,
      capabilityRegistry,
      capabilityResolver,
      config,
      logger,
      {
        pingIntervalMs: env.UPSTREAM_PING_INTERVAL_MS,
        pingTimeoutMs: env.UPSTREAM_PING_TIMEOUT_MS,
        pingFailureThreshold: env.UPSTREAM_PING_FAILURE_THRESHOLD,
        reconnectBaseDelayMs: env.UPSTREAM_RECONNECT_BASE_DELAY_MS,
      },
    );
    this._upstreamHandler = upstreamHandler;

    this._setupManager = new SetupManager(
      upstreamHandler,
      config,
      this._catalogManager,
      logger,
    );

    function extractUsageStats(): WebappBoundPayloadOf<"usage-stats"> {
      const systemState = systemStateTracker.export();
      return buildUsageStatsPayload(systemState);
    }

    const oauthCallbackUrl = `${env.MCPX_SERVER_URL}/auth/callback`;

    this._hubService = new HubService(
      logger,
      this._setupManager,
      this._catalogManager,
      this._envVarManager,
      config,
      this._identityService,
      this._behaviorService,
      upstreamHandler,
      extractUsageStats,
      {
        hubUrl: options.hubUrl,
        connectionTimeout: env.HUB_CONNECTION_TIMEOUT_MS,
        reconnectionDelayMax: env.HUB_RECONNECT_DELAY_MAX_MS,
        oauthCallbackUrl,
      },
    );

    const downstreamSessionStore = new HubDownstreamSessionClient(
      () => this._hubService.getSocketAdapter(),
      logger,
    );

    const sessionsManager = new SessionsManager(
      {
        pingIntervalMs: env.PING_INTERVAL_MS,
        probeClientsGraceLivenessPeriodMs:
          env.PROBE_CLIENTS_GRACE_LIVENESS_PERIOD_MS,
        sessionTtlMin: env.AGENT_SESSION_TTL_MIN,
        sessionSweepIntervalMin: env.KEEPALIVE_SWEEP_INTERVAL_MIN,
        pingMaxConsecutiveTimeouts: env.PING_MAX_CONSECUTIVE_TIMEOUTS,
        notificationStreamReconnectGraceMs:
          env.NOTIFICATION_STREAM_RECONNECT_GRACE_MS,
      },
      this._behaviorService,
      systemStateTracker,
      logger,
      systemClock,
      downstreamSessionStore,
    );
    this._sessions = sessionsManager;

    this._metricsRecord = new MetricRecorder(meterProvider, () =>
      this._identityService.getDisplayName(),
    );

    this._controlPlane = new ControlPlaneService(
      systemStateTracker,
      upstreamHandler,
      config,
      this._behaviorService,
      this._auditLogService,
      logger,
    );

    this._connections = new UIConnections(logger);

    const llmService = createLLMService({
      isEnterprise: env.IS_ENTERPRISE,
      hubService: this._hubService,
      logger,
    });
    this._dynamicCapabilities = new DynamicCapabilitiesService(
      this._controlPlane.config,
      llmService,
      capabilityResolver,
      logger,
    );

    this._oauthTools = new OAuthToolsService(
      this._upstreamHandler,
      this._permissionManager,
      oauthCallbackUrl,
    );

    this._internalCapabilities = new InternalCapabilitiesService(logger);
    this._skills = buildSkillServices(
      {
        getSocketAdapter: () => this._hubService.getSocketAdapter(),
        getEnabledSkills: () => config.getConfig().skills.enabled,
        getCatalogItemId: (serverName) =>
          this._upstreamHandler.getTargetServer(serverName)?.catalogItemId,
        capabilityRegistry: this._capabilityRegistry,
        internalCapabilities: this._internalCapabilities,
      },
      logger,
    );
    permissionCheck.initialize(
      env.ENABLE_SKILL_SCOPING ? this._skills.scope : this._permissionManager,
    );
    wireInternalCapabilityProvider(
      this._oauthTools,
      this._internalCapabilities,
      capabilityRegistry,
    );
    wireInternalCapabilityProvider(
      this._dynamicCapabilities,
      this._internalCapabilities,
      capabilityRegistry,
    );

    this.logger = logger;
    this._inFlight = new InFlightRequests({ logger });
    startupLogger.info("Services constructed");
  }

  async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }
    const startupLogger = this.logger.child({ component: "Services" });
    startupLogger.info("Initializing services...");

    await this._auditLogService.initialize();

    // A static import would eagerly build js-tiktoken's ~5MB vocab map on every
    // boot, so load it dynamically and only for sandbox-analysis. Must precede
    // upstreamHandler.initialize(), which can trigger the first estimateTokens().
    if (env.IS_SANDBOX_ANALYSIS) {
      startupLogger.info("Loading tokenizer...");
      const { getEncoding } = await import("js-tiktoken");
      this._toolTokenEstimator.setEncoder(getEncoding(env.TOKENIZER_ENCODING));
      startupLogger.info("Tokenizer loaded");
    }

    this._config.registerConsumer(this._permissionManager);
    this._config.registerConsumer(
      new ConfigValidator(
        this._envVarManager,
        this._catalogManager,
        this.logger.child({ component: "ConfigValidator" }),
      ),
    );
    this._config.registerConsumer(this._oauthSessionManager);

    startupLogger.info("Initializing UpstreamHandler...");
    await this._upstreamHandler.initialize();
    startupLogger.info("UpstreamHandler initialized");

    startupLogger.info("Initializing ConfigService...");
    await this._config.initialize();
    startupLogger.info("ConfigService initialized");

    this.setupAuditLogging();

    // Recovery needs an authenticated Hub. Fire on the authenticated transition,
    // and check current status too since addStatusListener does not replay.
    const loadDisconnectedOnHubReady = (): void => {
      void this._sessions.loadDisconnectedSessions().catch((e) => {
        this.logger.warn(
          "Failed to load disconnected sessions on Hub connect",
          {
            error: loggableError(e),
          },
        );
      });
    };
    this._hubService.addStatusListener((status) => {
      this.logger.debug("Hub connection status changed", status);
      if (status.status === "authenticated") {
        loadDisconnectedOnHubReady();
      }
    });
    if (this._hubService.status.status === "authenticated") {
      loadDisconnectedOnHubReady();
    }

    this._hubService.addPersonalSkillsListener((payload) =>
      this._skills.store.applyPersonalSkills(payload),
    );

    this._hubService.addPublishedSkillsListener((payload) =>
      this._skills.store.applyPublishedSkills(payload),
    );

    startupLogger.info("Initializing HubService...");
    await this._hubService.initialize();
    startupLogger.info("HubService initialized");

    startupLogger.info("Initializing DynamicCapabilitiesService...");
    await this._dynamicCapabilities.initialize();
    startupLogger.info("DynamicCapabilitiesService initialized");

    startupLogger.info("Initializing SkillResourceProjector...");
    this._skills.projector.initialize();
    startupLogger.info("SkillResourceProjector initialized");

    startupLogger.info("Initializing SessionsManager...");
    await this._sessions.initialize();
    startupLogger.info("SessionsManager initialized");
    this.bindClientNotificationListeners();

    // Sweep expired offline agents at their deadline (not only on other changes).
    this._systemStateTracker.startRetentionSweep(
      env.KEEPALIVE_SWEEP_INTERVAL_MIN * 60_000,
    );

    this.initialized = true;
    startupLogger.info("All services initialized");
  }

  private setupAuditLogging(): void {
    this._config.subscribe((snapshot, { prevConfig }) => {
      if (prevConfig === undefined) return;
      for (const event of diffConfigForAudit({
        prev: prevConfig,
        next: snapshot.config,
      })) {
        this._auditLogService.log(event);
      }
    });

    this._catalogManager.subscribe((change) => {
      const {
        addedServers,
        removedServers,
        approvedToolsChanges,
        approvedPromptsChanges,
        displayNameChanges,
      } = change;
      if (
        addedServers.length === 0 &&
        removedServers.length === 0 &&
        approvedToolsChanges.length === 0 &&
        approvedPromptsChanges.length === 0 &&
        displayNameChanges.length === 0
      ) {
        return;
      }
      this._auditLogService.log({
        eventType: "catalog_updated",
        payload: {
          addedServers,
          removedServers,
          approvedToolsChanges: approvedToolsChanges.map((c) => ({
            serverName: c.serverName,
            addedTools: c.added,
            removedTools: c.removed,
          })),
          approvedPromptsChanges: approvedPromptsChanges.map((c) => ({
            serverName: c.serverName,
            addedPrompts: c.added,
            removedPrompts: c.removed,
          })),
          displayNameChanges,
        },
      });
    });
  }

  private bindClientNotificationListeners(): void {
    // Two schedulers on purpose: client broadcasts debounce (~200ms) so churn
    // coalesces; system-state sync uses microtasks so the admin UI converges
    // near-instantly.
    this._capabilityResolver.onChanged((kind) => {
      this._upstreamHandler.syncSystemStateWithApprovals();
      this._sessions.scheduleBroadcastListChanged(kind);
    });

    this._config.subscribe(({ config }) => {
      const inactiveNames = new Set(
        Object.entries(config.targetServerAttributes)
          .filter(([, { inactive }]) => inactive)
          .map(([name]) => name),
      );
      this._capabilityResolver.setInactiveServers(inactiveNames);
      this._skills.scope.refresh();
      // Permission/visibility config changes don't move the resolver's active
      // set (permissions are applied per-consumer at read time), so they never
      // reach the onChanged path above. Re-broadcast every exposed kind here so
      // clients re-list.
      this._sessions.scheduleBroadcastAllListChanged();
    });

    // A skill edit can change scope (its capability group) without moving the
    // active tool set, so the projector's registry path never fires "tools".
    // Refresh + full re-broadcast, like config changes above.
    this._skills.store.subscribe(() => {
      this._skills.scope.refresh();
      this._sessions.scheduleBroadcastAllListChanged();
    });
  }

  // Listeners run synchronously as shutdown begins, right after sessions stop accepting.
  onShutdownStart(listener: () => void): void {
    this.shutdownStartListeners.push(listener);
  }

  async shutdown(): Promise<void> {
    this.logger.info("Shutting down services...");
    const { drainMs } = shutdownBudget(env.MCPX_SHUTDOWN_GRACE_SECONDS);

    // First, before upstreams go away: a late request must not restore or
    // create a downstream session on a process that is exiting.
    const begin: ShutdownStep[] = [
      {
        name: "stopAcceptingSessions",
        run: () => this._sessions.stopAcceptingSessions(),
      },
      {
        name: "hubBeginShutdown",
        run: () => this._hubService.beginShutdown(),
      },
      ...this.shutdownStartListeners.map((listener) => ({
        name: "shutdownStartListener",
        run: listener,
      })),
    ];
    // Sends what is buffered while the hub socket is likely still ours, during the drain.
    const earlySend: ShutdownStep = {
      name: "earlySend",
      run: () => this.flushAcked(),
    };
    const drain: ShutdownStep = {
      name: "drain",
      run: async () => {
        await this._inFlight.drain({ timeoutMs: drainMs });
      },
    };
    const finalSend: ShutdownStep = {
      name: "finalSend",
      run: () => this.flushAcked(),
    };
    const teardown: ShutdownStep[] = [
      {
        name: "stopRetentionSweep",
        run: () => this._systemStateTracker.stopRetentionSweep(),
      },
      {
        name: "skillsProjector",
        run: () => this._skills.projector.shutdown(),
      },
      {
        name: "capabilityResolver",
        run: () => this._capabilityResolver.shutdown(),
      },
      {
        name: "capabilityRegistry",
        run: () => this._capabilityRegistry.shutdown(),
      },
      {
        name: "upstreamHandler",
        run: () => this._upstreamHandler.shutdown(),
      },
      { name: "sessions", run: () => this._sessions.shutdown() },
      // Close all connections (including UI socket)
      { name: "connections", run: () => this._connections.shutdown() },
      // Plain flush of rows recorded since the acked send, then disconnect from the hub.
      {
        name: "auditLogService",
        run: () => this._auditLogService.shutdown(),
      },
      { name: "hubService", run: () => this._hubService.shutdown() },
    ];

    await runShutdownSequence({
      logger: this.logger,
      begin,
      earlySend,
      drain,
      finalSend,
      teardown,
    });

    this.logger.info("All services shut down successfully");
  }

  private async flushAcked(): Promise<void> {
    await Promise.all([
      this._auditLogService.flushFinal(),
      this._hubService.flushFinal(),
    ]);
  }

  ensureInitialized(): void {
    if (!this.initialized) {
      throw new Error("Services not initialized");
    }
  }

  get inFlightRequests(): InFlightRequests {
    return this._inFlight;
  }

  get sessions(): SessionsManager {
    this.ensureInitialized();
    return this._sessions;
  }
  get upstreamHandler(): UpstreamHandler {
    this.ensureInitialized();
    return this._upstreamHandler;
  }
  get permissionManager(): PermissionManager {
    this.ensureInitialized();
    return this._permissionManager;
  }

  get systemStateTracker(): SystemStateTracker {
    this.ensureInitialized();
    return this._systemStateTracker;
  }

  get metricRecorder(): MetricRecorder {
    this.ensureInitialized();
    return this._metricsRecord;
  }

  get controlPlane(): ControlPlaneService {
    this.ensureInitialized();
    return this._controlPlane;
  }

  get auditLog(): AuditLogService {
    this.ensureInitialized();
    return this._auditLogService;
  }

  get hubService(): HubService {
    this.ensureInitialized();
    return this._hubService;
  }

  get connections(): UIConnections {
    this.ensureInitialized();
    return this._connections;
  }

  get setupManager(): SetupManager {
    this.ensureInitialized();
    return this._setupManager;
  }

  get catalogManager(): CatalogManager {
    this.ensureInitialized();
    return this._catalogManager;
  }

  get identityService(): IdentityService {
    this.ensureInitialized();
    return this._identityService;
  }

  get behaviorService(): BehaviorService {
    this.ensureInitialized();
    return this._behaviorService;
  }

  get config(): ConfigService {
    this.ensureInitialized();
    return this._config;
  }

  get envVarManager(): EnvVarManager {
    this.ensureInitialized();
    return this._envVarManager;
  }

  get dynamicCapabilities(): DynamicCapabilitiesService {
    this.ensureInitialized();
    return this._dynamicCapabilities;
  }

  get oauthTools(): OAuthToolsService {
    this.ensureInitialized();
    return this._oauthTools;
  }

  get internalCapabilities(): InternalCapabilitiesService {
    this.ensureInitialized();
    return this._internalCapabilities;
  }

  get capabilityRegistry(): CapabilityRegistry {
    this.ensureInitialized();
    return this._capabilityRegistry;
  }

  get capabilityResolver(): CapabilityResolver {
    this.ensureInitialized();
    return this._capabilityResolver;
  }

  get skills(): SkillServices {
    this.ensureInitialized();
    return this._skills;
  }
}
