// Token expiry is checked when the UI asks for it and when a tool is called.
// Nothing contacts the vendor for a server that needs a sign-in.

import { withAsyncPolling } from "@aigw/core/time";
import { v7 as uuidv7 } from "uuid";
import { resetEnv } from "../src/env.js";
import {
  logIn,
  MockOAuthServers,
  readServerStateType,
  startMockOAuthServers,
} from "./mock-oauth-servers.js";
import { getTestHarness, MCPX_BASE_URL, TestHarness } from "./utils.js";

const SERVER_NAME = "expiring-mcp";
const ACCESS_TOKEN_TTL_MS = 1500;
const PING_INTERVAL_MS = 100;

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitForTokenExpiry(): Promise<void> {
  return wait(ACCESS_TOKEN_TTL_MS + 300);
}

async function askForExpiryCheck(): Promise<void> {
  const response = await fetch(`${MCPX_BASE_URL}/auth/check-expiry`, {
    method: "POST",
  });
  expect(response.status).toBe(204);
}

// The route answers before the check ends, as for a UI that polls the state.
function waitForPendingAuth(): Promise<string | undefined> {
  return withAsyncPolling({
    maxAttempts: 50,
    sleepTimeMs: 20,
    getValue: () => readServerStateType(SERVER_NAME),
    found: (state): state is "pending-auth" => state === "pending-auth",
  });
}

describe("An idle OAuth server whose access token expired", () => {
  const holder: { harness?: TestHarness; oauthServers?: MockOAuthServers } = {};
  const originalPingInterval = process.env["UPSTREAM_PING_INTERVAL_MS"];

  async function signIn(props: {
    issueRefreshTokens: boolean;
    pingIntervalMs: number;
  }): Promise<{ harness: TestHarness; oauthServers: MockOAuthServers }> {
    process.env["UPSTREAM_PING_INTERVAL_MS"] = String(props.pingIntervalMs);
    resetEnv();
    const oauthServers = await startMockOAuthServers({
      rotate: false,
      accessTokenTtlMs: ACCESS_TOKEN_TTL_MS,
      issueRefreshTokens: props.issueRefreshTokens,
    });
    holder.oauthServers = oauthServers;
    const url = oauthServers.resourceServerUrl;
    const harness = getTestHarness({
      targetServers: [{ type: "streamable-http", name: SERVER_NAME, url }],
      catalogItems: [
        {
          id: uuidv7(),
          name: SERVER_NAME,
          displayName: SERVER_NAME,
          config: { type: "streamable-http", url },
        },
      ],
    });
    holder.harness = harness;
    await harness.initialize();
    await logIn({ harness, serverName: SERVER_NAME });
    expect(await readServerStateType(SERVER_NAME)).toBe("connected");
    return { harness, oauthServers };
  }

  function callWhoami(harness: TestHarness) {
    return harness.client.callTool({
      name: `${SERVER_NAME}__whoami`,
      arguments: { n: 1 },
    });
  }

  afterEach(async () => {
    await holder.harness?.shutdown();
    await holder.oauthServers?.stop();
    holder.harness = undefined;
    holder.oauthServers = undefined;
    if (originalPingInterval === undefined) {
      delete process.env["UPSTREAM_PING_INTERVAL_MS"];
    } else {
      process.env["UPSTREAM_PING_INTERVAL_MS"] = originalPingInterval;
    }
    resetEnv();
  });

  it("without a refresh token: a check shows pending-auth with no vendor call, and a new sign-in connects it", async () => {
    const { harness, oauthServers } = await signIn({
      issueRefreshTokens: false,
      pingIntervalMs: 0,
    });
    await waitForTokenExpiry();
    const requestsBefore = oauthServers.httpRequests.count;
    expect(requestsBefore).toBeGreaterThan(0);

    // Reading the state never starts a check.
    expect(await readServerStateType(SERVER_NAME)).toBe("connected");
    await wait(200);
    expect(await readServerStateType(SERVER_NAME)).toBe("connected");

    await askForExpiryCheck();
    expect(await waitForPendingAuth()).toBe("pending-auth");
    expect(oauthServers.httpRequests.count).toBe(requestsBefore);

    await logIn({ harness, serverName: SERVER_NAME });
    expect(await readServerStateType(SERVER_NAME)).toBe("connected");
  }, 30_000);

  it("with a refresh token: a check keeps it connected with no vendor call, and the next call refreshes", async () => {
    const { harness, oauthServers } = await signIn({
      issueRefreshTokens: true,
      pingIntervalMs: 0,
    });
    await waitForTokenExpiry();
    const requestsBefore = oauthServers.httpRequests.count;

    await askForExpiryCheck();
    await wait(200);
    expect(await readServerStateType(SERVER_NAME)).toBe("connected");
    expect(oauthServers.httpRequests.count).toBe(requestsBefore);
    expect(oauthServers.refreshes.ok).toBe(0);

    const result = await callWhoami(harness);
    expect(result.content).toEqual([{ type: "text", text: "call 1" }]);
    expect(oauthServers.refreshes.ok).toBe(1);
    expect(await readServerStateType(SERVER_NAME)).toBe("connected");
  }, 30_000);

  it("without a refresh token: pings leave it alone, and a call asks for a sign-in", async () => {
    const { harness, oauthServers } = await signIn({
      issueRefreshTokens: false,
      pingIntervalMs: PING_INTERVAL_MS,
    });
    const requestsAfterSignIn = oauthServers.httpRequests.count;
    await withAsyncPolling({
      maxAttempts: 50,
      sleepTimeMs: 20,
      getValue: async () => oauthServers.httpRequests.count,
      found: (count): count is number => count > requestsAfterSignIn,
    });
    await waitForTokenExpiry();
    const requestsBefore = oauthServers.httpRequests.count;
    const verifierKey = `${SERVER_NAME}:verifier`;
    const verifier = harness.mockHubServer.getOAuthTokens().get(verifierKey);

    await wait(PING_INTERVAL_MS * 10);

    expect(oauthServers.httpRequests.count).toBe(requestsBefore);
    expect(harness.mockHubServer.getOAuthTokens().get(verifierKey)).toBe(
      verifier,
    );
    const result = await callWhoami(harness);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("authentication");
    expect(oauthServers.httpRequests.count).toBe(requestsBefore);
    expect(await readServerStateType(SERVER_NAME)).toBe("pending-auth");
  }, 30_000);

  it("answers the check request without waiting for a slow Hub", async () => {
    const { harness } = await signIn({
      issueRefreshTokens: false,
      pingIntervalMs: 0,
    });
    await waitForTokenExpiry();
    const tokenRead = harness.mockHubServer.holdNextTokenLoad();
    try {
      await askForExpiryCheck();
      await tokenRead.entered;
      expect(await readServerStateType(SERVER_NAME)).toBe("connected");
    } finally {
      tokenRead.release();
    }
    expect(await waitForPendingAuth()).toBe("pending-auth");
  }, 30_000);
});
