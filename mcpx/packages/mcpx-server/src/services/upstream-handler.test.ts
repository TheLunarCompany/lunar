import { noOpLogger } from "@aigw/core/logging";
import { ManualClock } from "@aigw/core/time";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import {
  ConfigService,
  DEFAULT_CONFIG,
  InMemoryConfigStore,
} from "../config.js";
import { resetEnv } from "../env.js";
import { FailedToConnectToTargetServer, TokenExpiredError } from "../errors.js";
import { TargetServer } from "../model/target-servers.js";
import { CapabilityRegistry } from "./capability-registry.js";
import { CapabilityResolver } from "./capability-resolver.js";
import { CatalogChange, CatalogManagerI } from "./catalog-manager.js";
import { ExtendedClientI } from "./client-extension.js";
import {
  ExistingAuthVerdict,
  ExistingTokensResult,
  OAuthConnectionHandler,
} from "./oauth-connection-handler.js";
import { InMemoryServerConfigManager } from "./server-config-manager.js";
import { SystemStateTracker } from "./system-state.js";
import { TargetServerConnectionFactory } from "./target-server-connection-factory.js";
import { ToolTokenEstimator } from "./tool-token-estimator.js";
import { isBlockedByAdmin } from "./target-client-types.js";
import { UpstreamHandler } from "./upstream-handler.js";
import { SdkErrorCode, SdkHttpError } from "@modelcontextprotocol/client";

const SERVER_NAME = "gitlab";
const RECONNECT_BASE_DELAY_MS = 30_000;

const remoteServer: TargetServer = {
  type: "streamable-http",
  name: SERVER_NAME,
  url: "https://gitlab.example.com/api/v4/mcp",
};

function rateLimitError(): Error {
  return new SdkHttpError(
    SdkErrorCode.ClientHttpNotImplemented,
    "Streamable HTTP error: Too Many Requests",
    { status: 429 },
  );
}

function unauthorizedError(): Error {
  return Object.assign(new Error("HTTP 401: Unauthorized"), { code: 401 });
}

function connectionRefusedError(): Error {
  return new Error("connect ECONNREFUSED");
}

function clientRateLimitedOnToolsList(): ExtendedClientI {
  return fakeExtendedClient({
    listTools: async () => {
      throw rateLimitError();
    },
  });
}

function fakeExtendedClient(
  overrides: Partial<Record<keyof ExtendedClientI, unknown>> = {},
): ExtendedClientI {
  return {
    listTools: async () => ({ tools: [], toolParentNames: {} }),
    listPrompts: async () => ({ prompts: [] }),
    callTool: async () => ({ content: [] }),
    onToolsListChanged: () => () => {},
    onPromptsListChanged: () => () => {},
    close: async () => {},
    ...overrides,
  } as unknown as ExtendedClientI;
}

interface ScriptedAsync<T> {
  call: () => Promise<T>;
  calls: () => number;
  implement: (behavior: () => Promise<T>) => void;
  resolves: (value: T) => void;
  resolvesOnce: (value: T) => void;
  rejects: (error: Error) => void;
  rejectsOnce: (error: Error) => void;
}

// A dependency the test scripts per case: one-time results first, then the
// default; resolves undefined until a case sets one.
function scriptedAsync<T>(): ScriptedAsync<T> {
  const state: {
    calls: number;
    queued: (() => Promise<T>)[];
    fallback: () => Promise<T>;
  } = {
    calls: 0,
    queued: [],
    fallback: async () => undefined as T,
  };
  const reject = (error: Error) => async (): Promise<T> => {
    throw error;
  };
  return {
    call: async () => {
      state.calls += 1;
      const next = state.queued.shift() ?? state.fallback;
      return next();
    },
    calls: () => state.calls,
    implement: (behavior) => {
      state.fallback = behavior;
    },
    resolves: (value) => {
      state.fallback = async () => value;
    },
    resolvesOnce: (value) => {
      state.queued.push(async () => value);
    },
    rejects: (error) => {
      state.fallback = reject(error);
    },
    rejectsOnce: (error) => {
      state.queued.push(reject(error));
    },
  };
}

function closeCounter(): { close: () => Promise<void>; count: () => number } {
  const state = { count: 0 };
  return {
    close: async () => {
      state.count += 1;
    },
    count: () => state.count,
  };
}

// notify() runs the listeners the handler subscribed, like a set-catalog.
function stubCatalog(): CatalogManagerI & { notify: () => void } {
  const listeners = new Set<(change: CatalogChange) => void>();
  const change: CatalogChange = {
    addedServers: [],
    removedServers: [SERVER_NAME],
    displayNameChanges: [],
    approvedToolsChanges: [],
    approvedPromptsChanges: [],
    staticOauthPerServersChange: [],
    strictnessChanged: false,
  };
  return {
    notify: () => listeners.forEach((listener) => listener(change)),
    isStrict: () => false,
    isServerApproved: () => true,
    isServerAvailable: () => true,
    isToolApproved: () => true,
    isPromptApproved: () => true,
    getById: () => undefined,
    getDisplayNameById: () => undefined,
    getDisplayNameByName: () => undefined,
    getCatalog: () => [],
    subscribe: (listener: (change: CatalogChange) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as CatalogManagerI & { notify: () => void };
}

async function setup(props: {
  isOAuth: boolean;
  stateServerName?: string | null;
  catalog?: CatalogManagerI;
}) {
  const logger = noOpLogger;
  const createConnection = scriptedAsync<ExtendedClientI>();
  const connectionFactory = {
    createConnection: createConnection.call,
  } as unknown as TargetServerConnectionFactory;

  const safeTryWithExistingTokens = scriptedAsync<ExistingTokensResult>();
  const resolveExistingAuth = scriptedAsync<ExistingAuthVerdict>();
  const completeOAuth = scriptedAsync<ExtendedClientI>();
  const isTokenExpired = scriptedAsync<boolean>();
  isTokenExpired.resolves(false);
  const oauthConnectionHandler = {
    isOAuthServer: () => props.isOAuth,
    hasCatalogItemOAuth: () => false,
    hasStaticOAuthForUrl: () => false,
    isTokenExpiredForServer: isTokenExpired.call,
    safeTryWithExistingTokens: safeTryWithExistingTokens.call,
    resolveExistingAuth: resolveExistingAuth.call,
    getServerNameByState: () =>
      props.stateServerName === undefined ? SERVER_NAME : props.stateServerName,
    completeOAuth: completeOAuth.call,
    completeOAuthFlowCleanup: () => {},
    deleteOAuthTokensForServer: async () => {},
  } as unknown as OAuthConnectionHandler;

  const catalog = props.catalog ?? stubCatalog();
  const registry = new CapabilityRegistry(logger);
  const resolver = new CapabilityResolver(
    registry,
    catalog,
    { hasPermission: () => true },
    logger,
  );
  const handler = new UpstreamHandler(
    new SystemStateTracker(new ManualClock(), logger),
    new InMemoryServerConfigManager(),
    connectionFactory,
    oauthConnectionHandler,
    catalog,
    new ToolTokenEstimator(),
    registry,
    resolver,
    new ConfigService(
      structuredClone(DEFAULT_CONFIG),
      new InMemoryConfigStore(),
      logger,
    ),
    logger,
    {
      pingIntervalMs: 0,
      pingTimeoutMs: 1000,
      pingFailureThreshold: 3,
      reconnectBaseDelayMs: RECONNECT_BASE_DELAY_MS,
    },
  );

  await handler.initialize();

  return {
    handler,
    baselineTimers: jest.getTimerCount(),
    createConnection,
    safeTryWithExistingTokens,
    resolveExistingAuth,
    completeOAuth,
    isTokenExpired,
    stateOf: (): string | undefined =>
      handler.clientsByService.get(SERVER_NAME)?._state,
  };
}

describe("UpstreamHandler", () => {
  let handlers: UpstreamHandler[];

  beforeEach(() => {
    process.env["VERSION"] = "test-version";
    process.env["INSTANCE_ID"] = "test-instance";
    resetEnv();
    jest.useFakeTimers({
      doNotFake: ["nextTick", "setImmediate", "queueMicrotask"],
    });
    handlers = [];
  });

  afterEach(async () => {
    await Promise.all(handlers.map((handler) => handler.shutdown()));
    jest.useRealTimers();
    delete process.env["VERSION"];
    delete process.env["INSTANCE_ID"];
  });

  function track<T extends { handler: UpstreamHandler }>(harness: T): T {
    handlers.push(harness.handler);
    return harness;
  }

  it("closes a connection that finishes after catalog removal instead of restoring it", async () => {
    const catalog = stubCatalog();
    const h = track(await setup({ isOAuth: false, catalog }));
    const closed = closeCounter();
    h.createConnection.implement(async () => {
      catalog.isServerAvailable = () => false;
      await h.handler.removeClient(SERVER_NAME);
      return fakeExtendedClient({ close: closed.close });
    });
    await h.handler.addClient(remoteServer);
    expect(closed.count()).toBe(1);
    expect(h.stateOf()).toBeUndefined();
    expect(h.handler.servers).toEqual([]);
  });

  it("keeps a server blocked when the catalog revokes it mid-connect", async () => {
    const catalog = stubCatalog();
    const h = track(await setup({ isOAuth: false, catalog }));
    const closed = closeCounter();
    h.createConnection.implement(async () => {
      catalog.isServerAvailable = () => false;
      catalog.notify();
      return fakeExtendedClient({ close: closed.close });
    });
    await h.handler.addClient(remoteServer);
    expect(closed.count()).toBe(1);
    expect(h.stateOf()).toBe("connection-failed");
    expect(isBlockedByAdmin(h.handler.clientsByService.get(SERVER_NAME)!)).toBe(
      true,
    );
    expect(h.handler.servers.map((s) => s.name)).toEqual([SERVER_NAME]);
    expect(jest.getTimerCount()).toBe(h.baselineTimers);
  });

  it("reconnects a blocked server once the catalog allows it again", async () => {
    const catalog = stubCatalog();
    const h = track(await setup({ isOAuth: false, catalog }));
    h.createConnection.resolves(fakeExtendedClient());
    await h.handler.addClient(remoteServer);
    expect(h.stateOf()).toBe("connected");

    catalog.isServerAvailable = () => false;
    catalog.notify();
    await jest.advanceTimersByTimeAsync(0);
    expect(h.stateOf()).toBe("connection-failed");
    expect(jest.getTimerCount()).toBe(h.baselineTimers);

    catalog.isServerAvailable = () => true;
    catalog.notify();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(h.stateOf()).toBe("connected");
  });

  describe("token expiry", () => {
    it("starts no timer on initialize", async () => {
      const h = track(await setup({ isOAuth: true }));

      expect(h.baselineTimers).toBe(0);
    });

    it("moves a connected server with an expired token to pending-auth", async () => {
      const h = track(await setup({ isOAuth: true }));
      const closed = closeCounter();
      h.createConnection.resolves(fakeExtendedClient({ close: closed.close }));
      await h.handler.addClient(remoteServer);
      h.isTokenExpired.resolves(true);

      await h.handler.markExpiredServersPendingAuth();

      expect(h.stateOf()).toBe("pending-auth");
      expect(closed.count()).toBe(1);
    });

    it("keeps a server whose token is still usable connected", async () => {
      const h = track(await setup({ isOAuth: true }));
      h.createConnection.resolves(fakeExtendedClient());
      await h.handler.addClient(remoteServer);

      await h.handler.markExpiredServersPendingAuth();

      expect(h.isTokenExpired.calls()).toBe(1);
      expect(h.stateOf()).toBe("connected");
    });

    it("does not check a server without OAuth", async () => {
      const h = track(await setup({ isOAuth: false }));
      h.createConnection.resolves(fakeExtendedClient());
      await h.handler.addClient(remoteServer);
      h.isTokenExpired.resolves(true);

      await h.handler.markExpiredServersPendingAuth();

      expect(h.stateOf()).toBe("connected");
    });

    it("keeps a sign-in that finishes while the expired client is closing", async () => {
      const h = track(await setup({ isOAuth: true }));
      h.completeOAuth.resolves(fakeExtendedClient());
      h.createConnection.resolves(
        fakeExtendedClient({
          close: async () => {
            await h.handler.completeOAuthByState({
              state: "state",
              authorizationParams: { code: "code" },
            });
          },
        }),
      );
      await h.handler.addClient(remoteServer);
      h.isTokenExpired.resolves(true);

      await h.handler.markExpiredServersPendingAuth();

      expect(h.completeOAuth.calls()).toBe(1);
      expect(h.stateOf()).toBe("connected");
    });

    it("keeps the state when the check itself fails", async () => {
      const h = track(await setup({ isOAuth: true }));
      h.createConnection.resolves(fakeExtendedClient());
      await h.handler.addClient(remoteServer);
      h.isTokenExpired.rejects(new Error("token check failed"));

      await h.handler.markExpiredServersPendingAuth();

      expect(h.isTokenExpired.calls()).toBe(1);
      expect(h.stateOf()).toBe("connected");
    });
  });

  describe("for an OAuth server", () => {
    it("returns unknown-state when there is no matching OAuth flow", async () => {
      const h = track(await setup({ isOAuth: true, stateServerName: null }));

      await expect(
        h.handler.completeOAuthByState({
          state: "unknown-state",
          authorizationParams: { code: "code" },
        }),
      ).resolves.toBe("unknown-state");
    });

    it("returns completed after completing a known OAuth flow", async () => {
      const h = track(await setup({ isOAuth: true }));
      h.createConnection.resolves(fakeExtendedClient());
      h.completeOAuth.resolves(fakeExtendedClient());
      await h.handler.addClient(remoteServer);

      await expect(
        h.handler.completeOAuthByState({
          state: "state",
          authorizationParams: { code: "code" },
        }),
      ).resolves.toBe("completed");
    });

    it("addClient: a 429 on the first connect records pending-auth and schedules no reconnect", async () => {
      const h = track(await setup({ isOAuth: true }));
      h.createConnection.resolves(clientRateLimitedOnToolsList());

      await h.handler.addClient(remoteServer);

      expect(h.stateOf()).toBe("pending-auth");
      expect(jest.getTimerCount()).toBe(h.baselineTimers);
    });

    it("reloadClients: a 429 on reload records pending-auth and schedules no reconnect", async () => {
      const h = track(await setup({ isOAuth: true }));
      h.createConnection.resolvesOnce(fakeExtendedClient());
      await h.handler.addClient(remoteServer);
      expect(h.stateOf()).toBe("connected");
      h.createConnection.resolves(clientRateLimitedOnToolsList());

      await h.handler.reloadClients();

      expect(h.stateOf()).toBe("pending-auth");
      expect(jest.getTimerCount()).toBe(h.baselineTimers);
    });

    it("attemptReconnect: a 429 on a retry records pending-auth and schedules no further retry", async () => {
      const h = track(await setup({ isOAuth: true }));
      h.createConnection.rejectsOnce(connectionRefusedError());
      await h.handler.addClient(remoteServer);
      expect(h.stateOf()).toBe("connection-failed");
      expect(jest.getTimerCount()).toBe(h.baselineTimers + 1);
      h.createConnection.resolves(clientRateLimitedOnToolsList());

      await jest.advanceTimersByTimeAsync(RECONNECT_BASE_DELAY_MS);

      expect(h.createConnection.calls()).toBe(2);
      expect(h.stateOf()).toBe("pending-auth");
      expect(jest.getTimerCount()).toBe(h.baselineTimers);
    });

    it("attemptReconnect: a retry that needs a login records pending-auth and ends the retry loop", async () => {
      const h = track(await setup({ isOAuth: true }));
      h.createConnection.rejectsOnce(connectionRefusedError());
      await h.handler.addClient(remoteServer);
      expect(h.stateOf()).toBe("connection-failed");
      expect(jest.getTimerCount()).toBe(h.baselineTimers + 1);
      h.createConnection.rejects(unauthorizedError());
      h.resolveExistingAuth.resolves({ kind: "needs-auth" });

      await jest.advanceTimersByTimeAsync(RECONNECT_BASE_DELAY_MS);

      expect(h.stateOf()).toBe("pending-auth");
      expect(jest.getTimerCount()).toBe(h.baselineTimers);

      await jest.advanceTimersByTimeAsync(RECONNECT_BASE_DELAY_MS * 8);

      expect(h.createConnection.calls()).toBe(2);
      expect(h.stateOf()).toBe("pending-auth");
    });

    it("runAuthRecovery: a 429 on silent re-auth records pending-auth and schedules no reconnect", async () => {
      const h = track(await setup({ isOAuth: true }));
      h.createConnection.resolvesOnce(
        fakeExtendedClient({
          callTool: async () => {
            throw unauthorizedError();
          },
        }),
      );
      await h.handler.addClient(remoteServer);
      h.safeTryWithExistingTokens.resolves({ kind: "rate-limited" });

      await expect(
        h.handler.callTool(SERVER_NAME, { name: "whoami", arguments: {} }),
      ).rejects.toBeInstanceOf(TokenExpiredError);

      expect(h.stateOf()).toBe("pending-auth");
      expect(jest.getTimerCount()).toBe(h.baselineTimers);
    });

    it("runAuthRecovery: a 429 on tools/list after a successful silent re-auth records pending-auth and schedules no reconnect", async () => {
      const h = track(await setup({ isOAuth: true }));
      h.createConnection.resolvesOnce(
        fakeExtendedClient({
          callTool: async () => {
            throw unauthorizedError();
          },
        }),
      );
      await h.handler.addClient(remoteServer);
      h.safeTryWithExistingTokens.resolves({
        kind: "connected",
        client: clientRateLimitedOnToolsList(),
      });

      await expect(
        h.handler.callTool(SERVER_NAME, { name: "whoami", arguments: {} }),
      ).rejects.toBeInstanceOf(TokenExpiredError);

      expect(h.stateOf()).toBe("pending-auth");
      expect(jest.getTimerCount()).toBe(h.baselineTimers);
    });

    it("completeOAuth: a 429 on tools/list right after the login records pending-auth and schedules no reconnect", async () => {
      const h = track(await setup({ isOAuth: true }));
      h.createConnection.rejects(unauthorizedError());
      h.resolveExistingAuth.resolves({ kind: "needs-auth" });
      await h.handler.addClient(remoteServer);
      expect(h.stateOf()).toBe("pending-auth");
      h.completeOAuth.resolves(clientRateLimitedOnToolsList());

      await h.handler.completeOAuthByState({
        state: "state",
        authorizationParams: { code: "code" },
      });

      expect(h.stateOf()).toBe("pending-auth");
      expect(jest.getTimerCount()).toBe(h.baselineTimers);
    });

    it("existing-auth verdict: rate-limited records pending-auth and schedules no reconnect", async () => {
      const h = track(await setup({ isOAuth: true }));
      h.createConnection.rejects(unauthorizedError());
      h.resolveExistingAuth.resolves({ kind: "rate-limited" });

      await h.handler.addClient(remoteServer);

      expect(h.stateOf()).toBe("pending-auth");
      expect(jest.getTimerCount()).toBe(h.baselineTimers);
    });

    it("reuseOAuthByName: a 429 rejects and leaves the server pending-auth", async () => {
      const h = track(await setup({ isOAuth: true }));
      h.createConnection.rejects(unauthorizedError());
      h.resolveExistingAuth.resolves({ kind: "needs-auth" });
      await h.handler.addClient(remoteServer);
      expect(h.stateOf()).toBe("pending-auth");
      h.safeTryWithExistingTokens.resolves({ kind: "rate-limited" });

      await expect(
        h.handler.reuseOAuthByName(SERVER_NAME),
      ).rejects.toBeInstanceOf(FailedToConnectToTargetServer);

      expect(h.stateOf()).toBe("pending-auth");
      expect(jest.getTimerCount()).toBe(h.baselineTimers);
    });

    it("keeps the unreachable verdict on the backoff", async () => {
      const h = track(await setup({ isOAuth: true }));
      h.createConnection.rejects(unauthorizedError());
      h.resolveExistingAuth.resolves({ kind: "unreachable" });

      await h.handler.addClient(remoteServer);

      expect(h.stateOf()).toBe("connection-failed");
      expect(jest.getTimerCount()).toBe(h.baselineTimers + 1);
    });
  });

  describe("for a non-OAuth server", () => {
    it("addClient: a 429 stays connection-failed and schedules a reconnect with backoff", async () => {
      const h = track(await setup({ isOAuth: false }));
      h.createConnection.resolves(clientRateLimitedOnToolsList());

      await h.handler.addClient(remoteServer);

      expect(h.stateOf()).toBe("connection-failed");
      expect(jest.getTimerCount()).toBe(h.baselineTimers + 1);
    });

    it("keeps retrying with a doubling delay", async () => {
      const h = track(await setup({ isOAuth: false }));
      h.createConnection.resolves(clientRateLimitedOnToolsList());
      await h.handler.addClient(remoteServer);

      await jest.advanceTimersByTimeAsync(RECONNECT_BASE_DELAY_MS);
      expect(h.createConnection.calls()).toBe(2);
      expect(h.stateOf()).toBe("connection-failed");

      await jest.advanceTimersByTimeAsync(RECONNECT_BASE_DELAY_MS);
      expect(h.createConnection.calls()).toBe(2);

      await jest.advanceTimersByTimeAsync(RECONNECT_BASE_DELAY_MS);
      expect(h.createConnection.calls()).toBe(3);
      expect(jest.getTimerCount()).toBe(h.baselineTimers + 1);
    });
  });
});
