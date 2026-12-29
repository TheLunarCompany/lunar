import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import {
  allCatalogItems,
  allTargetServers,
  buildConfig,
  getTestHarness,
  MCPX_BASE_URL,
  TestHarness,
} from "./utils.js";
import {
  MockOAuthServers,
  readServerStateType,
  startMockOAuthServers,
} from "./mock-oauth-servers.js";

describe.each([
  { providerType: "dcr", authorizationError: "invalid_request" },
  { providerType: "dcr", authorizationError: "access_denied" },
  { providerType: "static", authorizationError: "invalid_request" },
  { providerType: "static", authorizationError: "access_denied" },
] as const)(
  "OAuth prompt compatibility with $providerType and $authorizationError",
  ({ providerType, authorizationError }) => {
    const serverName = "prompt-rejecting-mcp";
    const callbackUrl = `${MCPX_BASE_URL}/auth/callback`;
    let harness: TestHarness | undefined;
    let oauthServers: MockOAuthServers | undefined;

    afterEach(async () => {
      await harness?.shutdown();
      await oauthServers?.stop();
      harness = undefined;
      oauthServers = undefined;
    });

    async function runOAuthFlow(rejectAuthorization: "prompt" | "always") {
      oauthServers = await startMockOAuthServers({
        scopesSupported: ["openid", "offline_access"],
        rotate: false,
        accessTokenTtlMs: 60_000,
        rejectAuthorization,
        authorizationError,
        staticClients: [
          {
            client_id: "prompt-test-client",
            client_secret: "prompt-test-secret",
            redirect_uris: [callbackUrl],
          },
        ],
      });
      harness = getTestHarness({
        config: buildConfig({
          staticOauth:
            providerType === "static"
              ? {
                  mapping: { localhost: "prompt-test" },
                  providers: {
                    "prompt-test": {
                      authMethod: "client_credentials",
                      credentials: {
                        clientId: {
                          type: "literal",
                          value: "prompt-test-client",
                        },
                        clientSecret: {
                          type: "literal",
                          value: "prompt-test-secret",
                        },
                      },
                      scopes: [],
                      tokenAuthMethod: "client_secret_post",
                    },
                  },
                }
              : undefined,
        }),
        targetServers: [
          {
            type: "streamable-http",
            name: serverName,
            url: oauthServers.resourceServerUrl,
          },
        ],
      });
      await harness.initialize();

      const initiation = await fetch(
        `${MCPX_BASE_URL}/auth/initiate/${serverName}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ callbackUrl }),
        },
      );
      expect(initiation.status).toBe(202);
      const { authorizationUrl } = await initiation.json();
      const initialUrl = new URL(authorizationUrl);
      expect(initialUrl.searchParams.get("prompt")).toBeNull();
      expect(initialUrl.searchParams.get("state")).toBeTruthy();
      expect(initialUrl.searchParams.get("code_challenge")).toBeTruthy();
      expect(initialUrl.searchParams.get("code_challenge_method")).toBe("S256");

      const authorization = await fetch(initialUrl, { redirect: "manual" });
      expect(authorization.status).toBe(302);
      const callback = new URL(authorization.headers.get("location")!);
      expect(callback.searchParams.get("state")).toBe(
        initialUrl.searchParams.get("state"),
      );
      const completion = await fetch(callback, { redirect: "manual" });
      expect(completion.status).toBe(302);
      const result = await fetch(
        new URL(completion.headers.get("location")!, MCPX_BASE_URL),
        { redirect: "manual" },
      );
      expect(result.headers.get("location")).toBeNull();
      return { harness, callback, result };
    }

    it("connects without sending an unadvertised prompt", async () => {
      const { harness, callback, result } = await runOAuthFlow("prompt");

      expect(result.status).toBe(200);
      expect(callback.searchParams.get("code")).toBeTruthy();
      expect(await result.text()).toContain("Authorization Complete");
      expect(await readServerStateType(serverName)).toBe("connected");
      const toolResult = await harness.client.callTool({
        name: `${serverName}__whoami`,
        arguments: { n: 1 },
      });
      expect(toolResult.content).toEqual([{ type: "text", text: "call 1" }]);
    }, 30_000);

    it("returns authorization errors without retrying", async () => {
      const { callback, result } = await runOAuthFlow("always");

      expect(result.status).toBe(400);
      expect(callback.searchParams.get("error")).toBe(authorizationError);
      expect(await result.text()).toContain("Authorization Failed");
      expect(await readServerStateType(serverName)).toBe("pending-auth");
    }, 30_000);

    it("shows an inactive-link page when the completed callback is opened again", async () => {
      const { callback, result } = await runOAuthFlow("prompt");
      expect(result.status).toBe(200);

      // Follow /auth/callback -> /oauth/callback, just as a browser does.
      const replay = await fetch(callback);
      expect(replay.status).toBe(404);
      expect(await replay.text()).toContain("no longer active");
    }, 30_000);
  },
);

describe("GET /oauth/callback opened directly", () => {
  let harness: TestHarness;

  beforeAll(async () => {
    harness = getTestHarness({ targetServers: [] });
    await harness.initialize();
  });

  afterAll(async () => {
    await harness.shutdown();
  });

  it("shows an inactive-link page", async () => {
    const response = await fetch(
      `${MCPX_BASE_URL}/oauth/callback?code=x&state=never-started`,
    );

    expect(response.status).toBe(404);
    expect(await response.text()).toContain("no longer active");
  });

  it("does not echo the provider error into the page", async () => {
    const injected = "<script>alert(1)</script>";
    const query = new URLSearchParams({ error: injected, state: "x" });

    const response = await fetch(`${MCPX_BASE_URL}/oauth/callback?${query}`);

    expect(await response.text()).not.toContain(injected);
  });

  it("rejects a callback without state", async () => {
    const response = await fetch(`${MCPX_BASE_URL}/oauth/callback?code=x`);

    expect(response.status).toBe(400);
  });
});

describe("GET /auth/callback", () => {
  let harness: TestHarness | undefined = undefined;

  beforeAll(async () => {
    harness = getTestHarness({ targetServers: [] });
    await harness.initialize();
  });

  afterAll(async () => {
    await harness?.shutdown();
  });

  it("answers 400 to a callback without state", async () => {
    const response = await fetch(`${MCPX_BASE_URL}/auth/callback?code=x`, {
      redirect: "manual",
    });

    expect(response.status).toBe(400);
  });

  it("redirects a valid callback to /oauth/callback with its params", async () => {
    const response = await fetch(
      `${MCPX_BASE_URL}/auth/callback?code=the-code&state=the-state`,
      { redirect: "manual" },
    );

    const location = new URL(
      response.headers.get("location") ?? "",
      MCPX_BASE_URL,
    );
    expect({
      path: location.pathname,
      code: location.searchParams.get("code"),
      state: location.searchParams.get("state"),
    }).toEqual({
      path: "/oauth/callback",
      code: "the-code",
      state: "the-state",
    });
  });
});

const OAUTH_MOCK_SERVER_URL = "http://localhost:9001";

// Helper to control the OAuth mock server
async function authorizeUser(user: string): Promise<void> {
  const response = await fetch(`${OAUTH_MOCK_SERVER_URL}/authorize`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ user }),
  });
  if (!response.ok) {
    throw new Error(
      `Failed to authorize user ${user}: ${await response.text()}`,
    );
  }
}

async function revokeAuthorization(): Promise<void> {
  const response = await fetch(`${OAUTH_MOCK_SERVER_URL}/revoke`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
  });
  if (!response.ok) {
    throw new Error(`Failed to revoke authorization: ${await response.text()}`);
  }
}

async function getServerStatus(): Promise<{
  authorizedUser: string | null;
  availableUsers: string[];
}> {
  const response = await fetch(`${OAUTH_MOCK_SERVER_URL}/status`);
  if (!response.ok) {
    throw new Error(`Failed to get server status: ${await response.text()}`);
  }
  return response.json();
}

// These tests are still not perfect as the OAuth mock MCP server is not really playing
// by-the-book as far as OAuth flows go.
describe("OAuth flow over", () => {
  let testHarness: TestHarness;

  beforeEach(async () => {
    // Ensure no user is authorized at start
    await revokeAuthorization();

    testHarness = getTestHarness({
      config: buildConfig(),
      targetServers: allTargetServers,
      catalogItems: allCatalogItems,
    });
    await testHarness.initialize();

    // Note: OAuth target server is added during test execution to trigger OAuth flow
  });

  afterEach(async () => {
    await testHarness.shutdown();
    await revokeAuthorization(); // Clean up
  });

  describe.skip("when user is not authorized", () => {
    it("should not be able to call tools on OAuth-protected server", async () => {
      // Verify server has no authorized user
      const status = await getServerStatus();
      expect(status.authorizedUser).toBeNull();

      // Try to call tool - should fail because server will reject with 401
      // and OAuth flow won't complete (no authorization)
      await expect(
        testHarness.client.callTool({
          name: "oauth-mock-server__get-user-data",
          arguments: {},
        }),
      ).rejects.toThrow();
    });
  });

  describe("when user alice is authorized", () => {
    it("should successfully connect and return alice's data", async () => {
      // Start the tool call (this will trigger OAuth flow)
      await authorizeUser("user_alice");
      const toolCallPromise = testHarness.client.callTool({
        name: "oauth-mock-server__get-user-data",
        arguments: {},
      });

      // Wait for the tool call to complete
      const result = await toolCallPromise;

      const content = result.content as { type: string; text: string }[];
      expect(content).toHaveLength(1);
      expect(content[0]).toMatchObject({
        type: "text",
        text: expect.stringContaining("user_alice"),
      });
      expect(content[0]?.text).toContain("Alice's secret project");
      expect(content[0]?.text).toContain("Alice's private notes");
      expect(content[0]?.text).toContain("Alice's API keys");
    });
  });

  describe("when user bob is authorized", () => {
    it("should successfully connect and return bob's data", async () => {
      await authorizeUser("user_bob");
      const result = await testHarness.client.callTool({
        name: "oauth-mock-server__get-user-data",
        arguments: {},
      });

      const content = result.content as { type: string; text: string }[];
      expect(content).toHaveLength(1);
      expect(content[0]).toMatchObject({
        type: "text",
        text: expect.stringContaining("user_bob"),
      });
      expect(content[0]?.text).toContain("Bob's confidential files");
      expect(content[0]?.text).toContain("Bob's personal data");
      expect(content[0]?.text).toContain("Bob's passwords");
    });
  });

  describe("when switching between users", () => {
    it("should return different data for different users", async () => {
      // Start with Alice
      await authorizeUser("user_alice");
      const aliceResult = await testHarness.client.callTool({
        name: "oauth-mock-server__get-user-data",
        arguments: {},
      });

      const aliceContent = aliceResult.content as {
        type: string;
        text: string;
      }[];
      expect(aliceContent[0]?.text).toContain("Alice's secret project");

      // Switch to Bob
      await authorizeUser("user_bob");
      const bobResult = await testHarness.client.callTool({
        name: "oauth-mock-server__get-user-data",
        arguments: {},
      });

      const bobContent = bobResult.content as { type: string; text: string }[];
      expect(bobContent[0]?.text).toContain("Bob's confidential files");
      expect(bobContent[0]?.text).not.toContain("Alice's secret project");
    });
  });

  describe.skip("when unknown user tries to authorize", () => {
    it("should fail to authorize and remain unable to call tools", async () => {
      // Try to authorize unknown user
      await expect(authorizeUser("user_unknown")).rejects.toThrow();

      // Verify no user is authorized
      const status = await getServerStatus();
      expect(status.authorizedUser).toBeNull();

      // Tool calls should still fail
      await expect(
        testHarness.client.callTool({
          name: "oauth-mock-server__get-user-data",
          arguments: {},
        }),
      ).rejects.toThrow();
    });
  });

  describe("server status verification", () => {
    it("should show available users and current authorization state", async () => {
      // Initially no user authorized
      let status = await getServerStatus();
      expect(status.authorizedUser).toBeNull();
      expect(status.availableUsers).toEqual(["user_alice", "user_bob"]);

      // After authorizing Alice
      await authorizeUser("user_alice");
      status = await getServerStatus();
      expect(status.authorizedUser).toBe("user_alice");

      // After revoking
      await revokeAuthorization();
      status = await getServerStatus();
      expect(status.authorizedUser).toBeNull();
    });
  });
});
