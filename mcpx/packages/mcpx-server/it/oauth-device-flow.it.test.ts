// Device sign-in with no background poller: only requests move it forward.
// - The agent starts it with the auth tool, the user enters the code on the
//   vendor's page (enterCode), and the next request finds out.
// - Agent-only tests never call /auth/check.

import { withAsyncPolling, withTimeout } from "@aigw/core/time";
import {
  MCPX_BOUND_EVENTS,
  wrapInEnvelope,
} from "@mcpx/webapp-protocol/messages";
import { AUTH_TOOL_NAME } from "../src/services/oauth-tools.js";
import {
  MockOAuthServers,
  readServerStateType,
  startMockOAuthServers,
} from "./mock-oauth-servers.js";
import {
  buildConfig,
  echoTargetServer,
  getTestHarness,
  MCPX_BASE_URL,
  TestHarness,
} from "./utils.js";

const SERVER_NAME = "device-mcp";
const AUTH_TOOL = `${SERVER_NAME}__${AUTH_TOOL_NAME}`;
const REAL_TOOL = `${SERVER_NAME}__whoami`;
const INTERVAL_SECONDS = 1;

describe("device sign-in checked on request", () => {
  const holder: { harness?: TestHarness; servers?: MockOAuthServers } = {};

  afterEach(async () => {
    await holder.harness?.shutdown();
    await holder.servers?.stop();
  });

  async function start(): Promise<{
    harness: TestHarness;
    servers: MockOAuthServers;
  }> {
    const servers = await startMockOAuthServers({
      rotate: false,
      accessTokenTtlMs: 60_000,
      deviceIntervalSeconds: INTERVAL_SECONDS,
    });
    holder.servers = servers;
    const harness = getTestHarness({
      config: buildConfig({
        staticOauth: {
          mapping: { localhost: "device-vendor" },
          providers: {
            "device-vendor": {
              authMethod: "device_flow",
              credentials: {
                clientId: { type: "literal", value: "device-client" },
              },
              scopes: [],
              endpoints: servers.deviceSignIn.endpoints,
            },
          },
        },
      }),
      targetServers: [
        {
          type: "streamable-http",
          name: SERVER_NAME,
          url: servers.resourceServerUrl,
        },
        echoTargetServer,
      ],
    });
    holder.harness = harness;
    await harness.initialize();
    return { harness, servers };
  }

  async function callAuthTool(harness: TestHarness): Promise<string> {
    const result = await harness.client.callTool({
      name: AUTH_TOOL,
      arguments: {},
    });
    return JSON.stringify(result.content);
  }

  async function startSignIn(harness: TestHarness): Promise<string> {
    const text = await callAuthTool(harness);
    const userCode = text.match(/User code: ([0-9A-F]+)/)?.[1];
    if (!userCode) throw new Error(`No user code in ${text}`);
    return userCode;
  }

  const callRealTool = (harness: TestHarness, n: number) =>
    harness.client.callTool({ name: REAL_TOOL, arguments: { n } });

  // What the UI sends on each poll for a server in pending-auth.
  async function checkFromUi(serverName: string): Promise<number> {
    const response = await fetch(
      `${MCPX_BASE_URL}/auth/check/${encodeURIComponent(serverName)}`,
      { method: "POST" },
    );
    return response.status;
  }

  const waitUntilConnected = (harness: TestHarness): Promise<"connected"> =>
    withAsyncPolling({
      maxAttempts: 30,
      sleepTimeMs: 100,
      getValue: async () =>
        harness.services.controlPlane
          .getSystemState()
          .targetServers.find((server) => server.name === SERVER_NAME)?.state
          .type,
      found: (state): state is "connected" => state === "connected",
    });

  async function listToolNames(harness: TestHarness): Promise<string[]> {
    const { tools } = await harness.client.listTools();
    return tools
      .map((tool) => tool.name)
      .filter((name) => name.startsWith(`${SERVER_NAME}__`));
  }

  describe("agent only, no UI open", () => {
    it("succeeds on the next tool call after the user enters the code", async () => {
      const { harness, servers } = await start();
      servers.deviceSignIn.enterCode(await startSignIn(harness));

      const result = await callRealTool(harness, 1);

      expect(result.content).toEqual([{ type: "text", text: "call 1" }]);
    }, 30_000);

    it("succeeds when an earlier call used up the vendor's interval", async () => {
      const { harness, servers } = await start();
      const userCode = await startSignIn(harness);
      await expect(callRealTool(harness, 1)).rejects.toThrow("not available");
      servers.deviceSignIn.enterCode(userCode);

      const result = await callRealTool(harness, 2);

      expect(result.content).toEqual([{ type: "text", text: "call 2" }]);
      const [first, second] = servers.deviceSignIn.tokenRequestTimesMs;
      expect(second! - first!).toBeGreaterThanOrEqual(INTERVAL_SECONDS * 1000);
    }, 30_000);

    it("reports the sign-in when the agent calls the auth tool again", async () => {
      const { harness, servers } = await start();
      const userCode = await startSignIn(harness);
      expect(await startSignIn(harness)).toBe(userCode);
      servers.deviceSignIn.enterCode(userCode);

      expect(await callAuthTool(harness)).toContain("signed in");
      expect(await listToolNames(harness)).toContain(REAL_TOOL);
    }, 30_000);

    it("lists the server's tools after the user enters the code", async () => {
      const { harness, servers } = await start();
      const userCode = await startSignIn(harness);
      expect(await listToolNames(harness)).toEqual([AUTH_TOOL]);
      servers.deviceSignIn.enterCode(userCode);
      await new Promise((resolve) =>
        setTimeout(resolve, INTERVAL_SECONDS * 1000),
      );

      expect(await listToolNames(harness)).toEqual([REAL_TOOL]);
    }, 30_000);
  });

  it("answers tools/list while an approved server is slow to connect", async () => {
    const { harness, servers } = await start();
    const userCode = await startSignIn(harness);
    servers.deviceSignIn.enterCode(userCode);
    const connect = servers.holdNextMcpRequest("initialize");

    const listed = await withTimeout(listToolNames(harness), 8000);
    connect.release();

    expect(listed).toEqual([AUTH_TOOL]);
    expect((await callRealTool(harness, 1)).content).toEqual([
      { type: "text", text: "call 1" },
    ]);
  }, 30_000);

  it("completes from a single UI check of that server", async () => {
    const { harness, servers } = await start();
    servers.deviceSignIn.enterCode(await startSignIn(harness));

    expect(await checkFromUi(SERVER_NAME)).toBe(204);

    expect(await waitUntilConnected(harness)).toBe("connected");
  }, 30_000);

  it("checks only for requests about the pending server", async () => {
    const { harness, servers } = await start();
    servers.deviceSignIn.enterCode(await startSignIn(harness));

    expect(await readServerStateType(SERVER_NAME)).toBe("pending-auth");
    expect(await checkFromUi(echoTargetServer.name)).toBe(204);
    expect(await checkFromUi("no-such-server")).toBe(204);
    await harness.client.callTool({
      name: `${echoTargetServer.name}__echo`,
      arguments: { message: "hi" },
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(servers.deviceSignIn.tokenRequestTimesMs).toHaveLength(0);

    await checkFromUi(SERVER_NAME);
    await waitUntilConnected(harness);
    expect(servers.deviceSignIn.tokenRequestTimesMs).toHaveLength(1);
  }, 30_000);

  it("completes when the Hub asks, as during a catalog scan", async () => {
    const { harness, servers } = await start();
    const hub = harness.mockHubServer;
    const emit = (event: string, payload: unknown): void =>
      hub.emitToClient(
        hub.getConnectedClients()[0]!,
        event,
        wrapInEnvelope({ payload }),
      );
    emit(MCPX_BOUND_EVENTS.INITIATE_OAUTH, { serverName: SERVER_NAME });
    // Joins the sign-in the Hub started, to learn its code.
    servers.deviceSignIn.enterCode(await startSignIn(harness));
    await new Promise((resolve) =>
      setTimeout(resolve, INTERVAL_SECONDS * 1000),
    );

    emit(MCPX_BOUND_EVENTS.CHECK_PENDING_SIGN_INS, {});

    expect(await waitUntilConnected(harness)).toBe("connected");
  }, 30_000);

  it("retries with the saved tokens when connecting failed after approval", async () => {
    const { harness, servers } = await start();
    servers.deviceSignIn.enterCode(await startSignIn(harness));
    servers.setMcpFault({ status: 500 });

    const failed = await callAuthTool(harness);
    servers.clearMcpFault();
    const retried = await callAuthTool(harness);

    expect(failed).toContain("Call this tool again");
    expect(failed).not.toContain("User code");
    expect(retried).toContain("signed in");
    expect(await listToolNames(harness)).toContain(REAL_TOOL);
  }, 30_000);

  it("keeps the saved tokens when the retry is slow to connect", async () => {
    const { harness, servers } = await start();
    servers.deviceSignIn.enterCode(await startSignIn(harness));
    servers.setMcpFault({ status: 500 });
    await callAuthTool(harness);
    servers.clearMcpFault();
    const connect = servers.holdNextMcpRequest("initialize");

    const retried = JSON.stringify(
      await harness.services.oauthTools.handleAuthToolCall({
        serverName: SERVER_NAME,
        savedTokensWaitMs: 500,
      }),
    );
    // A second attempt would fail at once, so only joining the first connects.
    servers.setMcpFault({ status: 500 });
    const joined = callAuthTool(harness);
    await new Promise((resolve) => setTimeout(resolve, 500));
    servers.clearMcpFault();
    connect.release();

    expect(retried).toContain("Call this tool again");
    expect(retried).not.toContain("User code");
    expect(await joined).toContain("signed in");
    expect(await waitUntilConnected(harness)).toBe("connected");
  }, 30_000);

  it("starts a new sign-in when the server rejects the saved tokens", async () => {
    const { harness, servers } = await start();
    const firstCode = await startSignIn(harness);
    servers.deviceSignIn.enterCode(firstCode);
    servers.setMcpFault({ status: 500 });
    await callAuthTool(harness);
    servers.setMcpFault({ status: 401 });

    const newCode = await startSignIn(harness);

    expect(newCode).not.toBe(firstCode);
  }, 30_000);

  it("stops waiting for a server that is slow to connect", async () => {
    const { harness, servers } = await start();
    servers.deviceSignIn.enterCode(await startSignIn(harness));
    const connect = servers.holdNextMcpRequest("initialize");

    const outcome = await withTimeout(
      harness.services.upstreamHandler.completePendingSignIn({
        serverName: SERVER_NAME,
        maxWaitMs: 500,
      }),
      5000,
    );
    connect.release();

    expect(outcome).toBe("failed");
    expect(await waitUntilConnected(harness)).toBe("connected");
  }, 30_000);

  it("keeps the vendor's interval under many concurrent requests", async () => {
    const { harness, servers } = await start();
    const userCode = await startSignIn(harness);
    const burst = (): Promise<unknown> =>
      Promise.allSettled([
        ...Array.from({ length: 5 }, (_, n) => callRealTool(harness, n)),
        ...Array.from({ length: 5 }, () => checkFromUi(SERVER_NAME)),
        ...Array.from({ length: 5 }, () => harness.client.listTools()),
      ]);
    await burst();
    await burst();
    servers.deviceSignIn.enterCode(userCode);

    const results = await Promise.all(
      Array.from({ length: 5 }, (_, n) => callRealTool(harness, n)),
    );

    expect(results.map((result) => result.content)).toEqual(
      Array.from({ length: 5 }, (_, n) => [
        { type: "text", text: `call ${n}` },
      ]),
    );
    const times = servers.deviceSignIn.tokenRequestTimesMs;
    expect(times.length).toBeGreaterThanOrEqual(2);
    const gaps = times.slice(1).map((time, i) => time - times[i]!);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(INTERVAL_SECONDS * 1000);
  }, 30_000);
});
