import fs from "fs";
import path from "path";
import { env } from "../src/env.js";
import { CatalogMCPServerItem } from "@mcpx/shared-model";
import {
  accessLogFor,
  buildLogger,
  loggableError,
  TelemetryLogger,
} from "@aigw/core/logging";
import {
  Client,
  StreamableHTTPClientTransport,
  Transport,
} from "@modelcontextprotocol/client";
import { MeterProvider } from "@opentelemetry/sdk-metrics";
import express from "express";
import { createServer, Server } from "http";
import { v7 as uuidv7 } from "uuid";
import {
  ConfigService,
  DEFAULT_CONFIG,
  InMemoryConfigStore,
} from "../src/config.js";
import { Config } from "../src/model/config/config.js";
import { TargetServer } from "../src/model/target-servers.js";
import { AuthGuard, noOpAuthGuard } from "../src/server/auth.js";
import { buildDownstreamTransportsRouter } from "../src/server/downstream-transports.js";
import { buildControlPlaneAppConfigRouter } from "../src/server/control-plane-app-config.js";
import {
  buildConnectionCloseMiddleware,
  buildHealthcheckHandler,
} from "../src/server/shutdown-http.js";
import { buildControlPlaneRouter } from "../src/server/control-plane.js";
import { Services } from "../src/services/services.js";
import { buildPersonalResources } from "../src/services/personal-resources.js";
import {
  TESTKIT_SERVER_CALCULATOR,
  TESTKIT_SERVER_ECHO,
} from "../src/testkit/root.js";
import {
  MOCK_TENANT_ID,
  MockHubServer,
  SetCatalogPayload,
  SetMcpxBehaviorPayload,
} from "./mock-hub-server.js";
import {
  wrapInEnvelope,
  SetIdentityPayload,
} from "@mcpx/webapp-protocol/messages";
import { buildCatalogRouter } from "../src/server/catalog.js";
import { buildAdminRouter } from "../src/server/admin.js";
import { buildIdentityRouter } from "../src/server/identity.js";
import { buildSkillsRouter } from "../src/server/skills.js";
import { buildOAuthRouter } from "../src/server/oauth-router.js";

const MCPX_PORT = 9523;
export const MCPX_BASE_URL = `http://localhost:${MCPX_PORT}`;
let nextHubPort = 3030; // Start from 3030 and increment for each harness

// Track all created loggers for cleanup
const allLoggers = new Set<TelemetryLogger>();

const getTestLogger: () => TelemetryLogger = () => {
  const logger = buildLogger({ logLevel: "debug", label: "test" });
  allLoggers.add(logger);
  return logger;
};

export const getMcpxLogger: () => TelemetryLogger = () => {
  const logger = buildLogger({ logLevel: "debug", label: "mcpx" });
  allLoggers.add(logger);
  return logger;
};

// Cleanup function to close all logger instances (for global teardown)
export const closeAllLoggers = (): void => {
  allLoggers.forEach((logger) => {
    try {
      logger.close();
    } catch (_e) {
      // Ignore errors when closing loggers
    }
  });
  allLoggers.clear();
};

export function buildConfig(props: Partial<Config> = {}): ConfigService {
  return new ConfigService(
    { ...structuredClone(DEFAULT_CONFIG), ...props },
    new InMemoryConfigStore(),
    getMcpxLogger(),
  );
}

// Runtime server configs (for actually running servers)
export const echoTargetServer: TargetServer = {
  type: "stdio",
  name: "echo-service",
  command: "node",
  args: [TESTKIT_SERVER_ECHO],
  env: {},
};

export const calculatorTargetServer: TargetServer = {
  type: "stdio",
  name: "calculator-service",
  command: "node",
  args: [TESTKIT_SERVER_CALCULATOR],
  env: {},
};

export const stdioTargetServers: TargetServer[] = [
  echoTargetServer,
  calculatorTargetServer,
];

export const oauthTargetServer: TargetServer = {
  type: "streamable-http",
  name: "oauth-mock-server",
  url: "http://localhost:9001/mcp",
};

export const allTargetServers: TargetServer[] = [
  ...stdioTargetServers,
  oauthTargetServer,
];

// Catalog items (templates for catalog testing)
export const echoCatalogItem: CatalogMCPServerItem = {
  id: uuidv7(),
  name: "echo-service",
  displayName: "Echo Service",
  config: {
    type: "stdio",
    command: "node",
    args: [TESTKIT_SERVER_ECHO],
  },
};

export const calculatorCatalogItem: CatalogMCPServerItem = {
  id: uuidv7(),
  name: "calculator-service",
  displayName: "Calculator Service",
  config: {
    type: "stdio",
    command: "node",
    args: [TESTKIT_SERVER_CALCULATOR],
  },
};

export const oauthCatalogItem: CatalogMCPServerItem = {
  id: uuidv7(),
  name: "oauth-mock-server",
  displayName: "OAuth Mock Server",
  config: {
    type: "streamable-http",
    url: "http://localhost:9001/mcp",
  },
};

export const stdioCatalogItems: CatalogMCPServerItem[] = [
  echoCatalogItem,
  calculatorCatalogItem,
];

export const allCatalogItems: CatalogMCPServerItem[] = [
  echoCatalogItem,
  calculatorCatalogItem,
  oauthCatalogItem,
];

export function catalogItemsToPayload(
  items: CatalogMCPServerItem[],
): SetCatalogPayload {
  return {
    items: items.map((item) => ({ server: item })),
  };
}

// Distributes over the user/space union, which a plain Omit would flatten.
type WithoutTenantId<T> = T extends unknown ? Omit<T, "tenantId"> : never;

export class TestHarness {
  public clientConnectError?: Error | undefined;
  private loggers: TelemetryLogger[] = [];
  public readonly mockHubServer: MockHubServer;

  constructor(
    public client: Client,
    public server: Server,
    public services: Services,
    public testLogger: TelemetryLogger,
    mockHubServer: MockHubServer,
    private clientConnectExtraHeaders: Record<string, string> = {},
    private targetServers: TargetServer[] = stdioTargetServers,
    private mcpxPort: number = MCPX_PORT,
  ) {
    // Track loggers for this harness instance
    this.loggers.push(testLogger);
    this.mockHubServer = mockHubServer;
  }

  addLogger(logger: TelemetryLogger): void {
    this.loggers.push(logger);
  }

  /** Emit identity to connected mcpx-server (strictness is derived from identity) */
  emitIdentity(identity: WithoutTenantId<SetIdentityPayload>): void {
    const envelope = wrapInEnvelope({
      payload: { ...identity, tenantId: MOCK_TENANT_ID },
    });
    const socketId = this.mockHubServer.getConnectedClients()[0];
    this.mockHubServer.emitToClient(socketId!, "set-identity", envelope);
  }

  /** Emit catalog update to connected mcpx-server */
  emitCatalog(payload: SetCatalogPayload): void {
    const envelope = wrapInEnvelope({ payload });
    const socketId = this.mockHubServer.getConnectedClients()[0];
    this.mockHubServer.emitToClient(socketId!, "set-catalog", envelope);
  }

  async initialize(): Promise<void> {
    // Start mock Hub server first
    await this.mockHubServer.waitForListening();

    // Setup MCPX (Hub connection happens here)
    await this.services.initialize();

    // Wait for catalog from Hub before adding clients (enterprise mode)
    // Check if catalog already received, otherwise subscribe and trigger re-emit
    const catalogLength = this.services.catalogManager.getCatalog().length;
    this.testLogger.info("Catalog check after initialize", { catalogLength });
    if (catalogLength === 0) {
      this.testLogger.info("Catalog empty, waiting for Hub to send it");
      const catalogReceived = new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          reject(new Error("Timeout waiting for catalog from Hub"));
        }, 3000);
        const unsubscribe = this.services.catalogManager.subscribe(() => {
          clearTimeout(timeout);
          unsubscribe();
          resolve();
        });
      });
      this.mockHubServer.emitCatalogToAll();
      await catalogReceived;
      this.testLogger.info("Catalog received from Hub");
    }

    await Promise.all(
      this.targetServers.map((target) =>
        this.services.upstreamHandler.addClient(target),
      ),
    );
    // server.listen is event-based; wait for the actual listening/error result.
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        this.server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        this.server.off("error", onError);
        this.testLogger.info(
          `Test MCPX server listening on port ${this.mcpxPort}`,
        );
        resolve();
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(this.mcpxPort);
    });

    const transport = this.buildTransport();

    await this.client
      .connect(transport)
      .then(() => this.testLogger.info("End-client connected"))
      .catch((e) => {
        const error = loggableError(e);
        this.testLogger.error("Failed to connect end-client", error);
        this.clientConnectError = e;
      });
  }

  async shutdown(): Promise<void> {
    await this.client.transport?.close();
    await this.client.close();
    await this.services.shutdown();
    await new Promise<void>((resolve) => {
      // Force close all connections to speed up shutdown
      this.server.closeAllConnections();
      this.server.close(() => {
        this.testLogger.info("Test MCPX server closed");
        resolve();
      });
    });
    // Close mock Hub server before closing loggers (disconnect events need to log)
    await this.mockHubServer.close();
    // Close loggers after all servers/sockets are fully closed
    this.loggers.forEach((logger) => {
      try {
        logger.close();
      } catch (_e) {
        // Ignore errors when closing loggers
      }
    });
    this.loggers = [];
  }

  private buildTransport(): Transport {
    return new StreamableHTTPClientTransport(
      new URL(`http://localhost:${this.mcpxPort}/mcp`),
      {
        requestInit: {
          headers: this.clientConnectExtraHeaders,
        },
      },
    );
  }
}

interface TestHarnessProps {
  config?: ConfigService;
  authGuard?: AuthGuard;
  mcpxLogger?: TelemetryLogger;
  clientConnectExtraHeaders?: Record<string, string>;
  targetServers?: TargetServer[];
  catalogItems?: CatalogMCPServerItem[];
  mcpxPort?: number;
  hubPort?: number;
  behaviorPayload?: SetMcpxBehaviorPayload;
}
function defaultTestHarnessProps(): Required<TestHarnessProps> {
  return {
    config: buildConfig(),
    authGuard: noOpAuthGuard,
    mcpxLogger: getMcpxLogger(),
    clientConnectExtraHeaders: {},
    targetServers: stdioTargetServers,
    catalogItems: stdioCatalogItems,
    mcpxPort: MCPX_PORT,
    hubPort: 0,
    behaviorPayload: {
      mcpxBehaviorSettings: {
        featureFlags: { enableResourceCapability: false },
        policies: { stdioServersEnabled: true, dockerInDockerEnabled: false },
      },
      timestamp: 0,
    },
  };
}
export function getTestHarness(props: TestHarnessProps = {}): TestHarness {
  // the effective values are the defaults, unless overridden by props
  const {
    config,
    authGuard,
    mcpxLogger,
    clientConnectExtraHeaders,
    targetServers,
    catalogItems,
    mcpxPort,
    hubPort: requestedHubPort,
    behaviorPayload,
  } = {
    ...defaultTestHarnessProps(),
    ...props,
  };
  const testLogger = getTestLogger();

  // Assign unique Hub port for this test harness
  const hubPort = requestedHubPort || nextHubPort++;

  const meterProvider = new MeterProvider();
  const services = new Services(config, meterProvider, testLogger, {
    hubUrl: `http://localhost:${hubPort}`,
    personalResources: buildPersonalResources(testLogger),
  });

  const client = new Client({ name: "end-client", version: "1.0.0" });

  // Wire router on server
  const downstreamTransportsRouter = buildDownstreamTransportsRouter(
    authGuard,
    services,
    mcpxLogger,
  );
  const controlPlaneRouter = buildControlPlaneRouter(
    authGuard,
    services,
    mcpxLogger,
  );
  const controlPlaneAppConfigRouter = buildControlPlaneAppConfigRouter(
    authGuard,
    services,
    mcpxLogger,
  );

  const catalogRouter = buildCatalogRouter(authGuard, services, mcpxLogger);
  const adminRouter = buildAdminRouter(authGuard, services, mcpxLogger);
  const identityRouter = buildIdentityRouter(authGuard, services);
  const skillsRouter = buildSkillsRouter(authGuard, services, mcpxLogger);
  const oauthRouter = buildOAuthRouter(
    {
      completeOAuthByState: (props) =>
        services.upstreamHandler.completeOAuthByState(props),
    },
    mcpxLogger,
  );

  const app = express();
  const httpServer = createServer(app);
  // Reduce keep-alive timeout to speed up test shutdown
  httpServer.keepAliveTimeout = 100;
  app.use(express.json());
  app.use(accessLogFor(mcpxLogger));
  app.use(buildConnectionCloseMiddleware(services));
  app.get("/healthcheck", buildHealthcheckHandler(services));
  app.use(oauthRouter);
  app.use(downstreamTransportsRouter);
  app.use(controlPlaneRouter);
  app.use("/config", controlPlaneAppConfigRouter);
  app.use("/catalog", catalogRouter);
  app.use("/admin", adminRouter);
  app.use("/identity", identityRouter);
  app.use("/skills", skillsRouter);

  // Create mock Hub server for this test (port already assigned above)
  // Emit catalog with test servers (strictness is determined by identity)
  const mockHubServer = new MockHubServer({
    port: hubPort,
    logger: testLogger,
    catalogPayload: catalogItemsToPayload(catalogItems),
    behaviorPayload,
  });
  // Accept the test instance ID from .it.env
  mockHubServer.setValidTokens(["it-run"]);

  const harness = new TestHarness(
    client,
    httpServer,
    services,
    testLogger,
    mockHubServer,
    clientConnectExtraHeaders,
    targetServers,
    mcpxPort,
  );

  // Track the mcpxLogger in this harness instance
  harness.addLogger(mcpxLogger);

  return harness;
}

export async function deleteAllAuditLogFiles(): Promise<void> {
  try {
    const files = await fs.promises.readdir(env.AUDIT_LOG_DIR);
    await Promise.all(
      files.map((file) =>
        fs.promises.unlink(path.join(env.AUDIT_LOG_DIR, file)),
      ),
    );
    console.log("All files deleted successfully", { count: files.length });
  } catch (err) {
    console.error("Error deleting files:", err);
  }
}
