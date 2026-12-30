import { noOpLogger } from "@aigw/core/logging";
import { Clock, ManualClock, systemClock } from "@aigw/core/time";
import {
  createDeviceFlowProvider,
  DeviceFlowVendor,
  startDeviceFlowVendor,
} from "../oauth-providers/device-flow.stub.js";
import { McpxOAuthProviderI } from "../oauth-providers/model.js";
import {
  OAuthFlowState,
  OAuthSessionManagerI,
} from "../server/oauth-session-manager.js";
import { ExtendedClientI } from "./client-extension.js";
import { OAuthConnectionHandler } from "./oauth-connection-handler.js";

const SERVER_NAME = "github";
const FIFTEEN_MINUTES_MS = 15 * 60 * 1000;
const targetServer = {
  name: SERVER_NAME,
  type: "streamable-http" as const,
  url: "https://mcp.example.com/mcp",
};

// Connecting to the MCP server is covered by the integration test, so the
// connection is replaced and only the sign-in runs for real.
class NoConnectHandler extends OAuthConnectionHandler {
  override async completeOAuth(props: {
    serverName: string;
  }): Promise<ExtendedClientI> {
    this.cancelPendingOAuth(props.serverName);
    return { close: async () => {} } as unknown as ExtendedClientI;
  }
}

function buildSessionManager(
  createProvider: () => McpxOAuthProviderI,
): OAuthSessionManagerI {
  const providers = new Map<string, McpxOAuthProviderI>();
  const flows = new Map<string, OAuthFlowState>();
  return {
    getOrCreateOAuthProvider: ({ serverName }) => {
      const provider = providers.get(serverName) ?? createProvider();
      providers.set(serverName, provider);
      return provider;
    },
    startOAuthFlow: (flow) => {
      flows.set(flow.state, { ...flow, createdAt: new Date() });
    },
    getOAuthFlow: (state) => flows.get(state),
    completeOAuthFlow: (state) => flows.get(state),
    deleteOAuthTokensForServer: async (serverName) => {
      providers.delete(serverName);
    },
    hasOAuthProvider: (serverName) => providers.has(serverName),
    hasStaticOAuthForUrl: () => true,
    hasCatalogItemOAuth: () => false,
    getExistingOAuthProvider: (serverName) => providers.get(serverName),
    hasPersistedOAuthTokens: async () => false,
  };
}

describe("device sign-in checked on request", () => {
  const vendors: DeviceFlowVendor[] = [];

  afterEach(async () => {
    await Promise.all(vendors.splice(0).map((vendor) => vendor.stop()));
  });

  async function setup(props: {
    clock: Clock;
    intervalSeconds?: number;
    expiresInSeconds?: number;
  }): Promise<{
    vendor: DeviceFlowVendor;
    handler: OAuthConnectionHandler;
    connected: ExtendedClientI[];
    startSignIn: () => Promise<string | undefined>;
  }> {
    const { clock } = props;
    const vendor = await startDeviceFlowVendor(props);
    vendors.push(vendor);
    const handler = new NoConnectHandler(
      buildSessionManager(() =>
        createDeviceFlowProvider({ serverName: SERVER_NAME, vendor, clock }),
      ),
      { build: async ({ originalClient: _ }) => ({}) as ExtendedClientI },
      noOpLogger,
      {
        discoverOAuthProtectedResourceMetadata: async () => {
          throw new Error("404 Not Found");
        },
        discoverAuthorizationServerMetadata: async () => undefined,
        auth: async (provider) => {
          await provider.redirectToAuthorization(new URL(targetServer.url));
          return "REDIRECT";
        },
      },
      clock,
    );
    const connected: ExtendedClientI[] = [];
    const startSignIn = async (): Promise<string | undefined> => {
      const { userCode } = await handler.initiateOAuth(targetServer, {
        resetStaleTokens: true,
        onComplete: (client) => {
          connected.push(client);
        },
      });
      return userCode;
    };
    return { vendor, handler, connected, startSignIn };
  }

  const check = (waitForInterval: boolean) => ({
    serverName: SERVER_NAME,
    waitForInterval,
  });

  it("asks the vendor only when a check is requested", async () => {
    const { vendor, handler, startSignIn } = await setup({
      clock: systemClock,
      intervalSeconds: 0.05,
    });
    await startSignIn();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(vendor.tokenRequests).toHaveLength(0);

    await handler.checkDeviceSignIn(check(false));
    expect(vendor.tokenRequests).toHaveLength(1);
    expect(handler.pendingDeviceSignIns()).toEqual([SERVER_NAME]);
  });

  it("connects once when concurrent checks find the sign-in approved", async () => {
    const { vendor, handler, connected, startSignIn } = await setup({
      clock: new ManualClock(),
    });
    await startSignIn();
    vendor.answerWith("approved");

    await Promise.all([
      handler.checkDeviceSignIn(check(false)),
      handler.checkDeviceSignIn(check(true)),
      handler.checkDeviceSignIn(check(false)),
    ]);

    expect(connected).toHaveLength(1);
    expect(vendor.tokenRequests).toHaveLength(1);
    expect(handler.pendingDeviceSignIns()).toEqual([]);
  });

  it("stays pending until the approved server has finished connecting", async () => {
    const { vendor, handler } = await setup({ clock: new ManualClock() });
    const pendingWhileConnecting: string[][] = [];
    await handler.initiateOAuth(targetServer, {
      onComplete: () => {
        pendingWhileConnecting.push(handler.pendingDeviceSignIns());
      },
    });
    vendor.answerWith("approved");

    await handler.checkDeviceSignIn(check(false));

    expect(pendingWhileConnecting).toEqual([[SERVER_NAME]]);
    expect(handler.pendingDeviceSignIns()).toEqual([]);
  });

  it("no longer counts as pending for the first of several overlapping checks", async () => {
    const { vendor, handler, startSignIn } = await setup({
      clock: new ManualClock(),
    });
    await startSignIn();
    vendor.answerWith("approved");
    const checkThenReadPending = async (): Promise<string[]> => {
      await handler.checkDeviceSignIn(check(true));
      return handler.pendingDeviceSignIns();
    };

    const release = vendor.holdReplies();
    const first = checkThenReadPending();
    while (vendor.tokenRequests.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const second = checkThenReadPending();
    release();

    expect(await Promise.all([first, second])).toEqual([[], []]);
  });

  it("waits out the vendor's interval when asked to", async () => {
    const { vendor, handler, connected, startSignIn } = await setup({
      clock: systemClock,
      intervalSeconds: 0.3,
    });
    await startSignIn();
    await handler.checkDeviceSignIn(check(false));
    vendor.answerWith("approved");

    await handler.checkDeviceSignIn(check(false));
    expect(connected).toHaveLength(0);

    await handler.checkDeviceSignIn(check(true));
    expect(connected).toHaveLength(1);
  });

  it("asks again when the code was entered while another check was in flight", async () => {
    const { vendor, handler, connected, startSignIn } = await setup({
      clock: systemClock,
      intervalSeconds: 0.3,
    });
    await startSignIn();
    const release = vendor.holdReplies();
    const earlier = handler.checkDeviceSignIn(check(false));
    while (vendor.tokenRequests.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    vendor.answerWith("approved");

    const later = handler.checkDeviceSignIn(check(true));
    release();
    await earlier;
    expect(connected).toHaveLength(0);
    await later;

    expect(connected).toHaveLength(1);
    expect(vendor.tokenRequests).toHaveLength(2);
  });

  it("does not wait for an interval longer than 20 seconds", async () => {
    const { vendor, handler, startSignIn } = await setup({
      clock: new ManualClock(),
      intervalSeconds: 21,
    });
    await startSignIn();
    await handler.checkDeviceSignIn(check(false));

    await handler.checkDeviceSignIn(check(true));

    expect(vendor.tokenRequests).toHaveLength(1);
    expect(handler.pendingDeviceSignIns()).toEqual([SERVER_NAME]);
  });

  it("does not connect a sign-in cancelled while the vendor was answering", async () => {
    const { vendor, handler, connected, startSignIn } = await setup({
      clock: new ManualClock(),
    });
    await startSignIn();
    vendor.answerWith("approved");
    const release = vendor.holdReplies();
    const running = handler.checkDeviceSignIn(check(false));
    while (vendor.tokenRequests.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    expect(handler.cancelPendingOAuth(SERVER_NAME)).toBe(true);
    release();
    await running;

    expect(connected).toHaveLength(0);
  });

  it.each([
    { limit: "the sign-in timeout", expiresInSeconds: 3600 },
    { limit: "the vendor's code expiry", expiresInSeconds: 60 },
  ])("cancels a sign-in past $limit", async ({ expiresInSeconds }) => {
    const clock = new ManualClock();
    const { vendor, handler, connected, startSignIn } = await setup({
      clock,
      expiresInSeconds,
    });
    await startSignIn();
    expect(handler.pendingDeviceSignIns()).toEqual([SERVER_NAME]);
    vendor.answerWith("approved");
    clock.advanceBy(Math.min(FIFTEEN_MINUTES_MS, expiresInSeconds * 1000) + 1);

    await handler.checkDeviceSignIn(check(false));

    expect(handler.pendingDeviceSignIns()).toEqual([]);
    expect(connected).toHaveLength(0);
    expect(vendor.tokenRequests).toHaveLength(0);
  });

  it("reuses a live sign-in but starts a new one after the timeout", async () => {
    const clock = new ManualClock();
    const { startSignIn } = await setup({ clock });
    expect(await startSignIn()).toBe("USER-1");
    expect(await startSignIn()).toBe("USER-1");

    clock.advanceBy(FIFTEEN_MINUTES_MS + 1);

    expect(await startSignIn()).toBe("USER-2");
  });

  it("gives simultaneous callers the same new code after the timeout", async () => {
    const clock = new ManualClock();
    const { startSignIn } = await setup({ clock });
    await startSignIn();
    clock.advanceBy(FIFTEEN_MINUTES_MS + 1);

    expect(await Promise.all([startSignIn(), startSignIn()])).toEqual([
      "USER-2",
      "USER-2",
    ]);
  });
});
