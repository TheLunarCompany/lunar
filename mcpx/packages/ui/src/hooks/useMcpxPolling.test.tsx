import {
  focusManager,
  notifyManager,
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  act,
  cleanup,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import type {
  GetIdentityResponse,
  SerializedAppConfig,
  SystemState,
} from "@mcpx/shared-model";
import { createRef, type PropsWithChildren } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OboActorGuard } from "@/components/OboActorGuard";
import { IDENTITY_QUERY_KEY } from "@/data/identity";
import { ApiError } from "@/lib/api";
import { notifyApiWrite } from "@/lib/api-writes";
import { type McpxStore, mcpxStore } from "@/store/mcpx";
import {
  MCPX_SNAPSHOT_QUERY_KEY,
  type PollClient,
  useMcpxPolling,
} from "./useMcpxPolling";

const PERSONAL: GetIdentityResponse = { identity: { mode: "personal" } };
const UNDER_OBO: GetIdentityResponse = {
  identity: {
    mode: "enterprise",
    entity: { entityType: "space", editedBy: { adminEmail: "a@acme.test" } },
  },
};
const ADMIN: GetIdentityResponse = {
  identity: {
    mode: "enterprise",
    entity: { entityType: "user", role: "admin" },
  },
};
const HUB_DOWN = new ApiError("hub", 503, {
  error: "Service Unavailable",
  message: "m",
  hubStatus: "unauthenticated",
});

const configYaml = (group: string): string =>
  `permissions: { default: { _type: default-allow, block: [] }, consumers: {} }
toolGroups: [{ name: ${group}, services: {} }]`;

// Builds fresh but equal objects on every call, as parsing a response does.
class FakePollClient implements PollClient {
  calls = { systemState: 0, appConfig: 0, identity: 0 };
  activeCallCount = 0;
  identity: GetIdentityResponse = PERSONAL;
  systemStateError: Error | null = null;
  systemStateFailuresLeft = Infinity;
  identityError: Error | null = null;
  failureDelayMs = 0;
  held = false;
  targetServers: { name: string; state: { type: string } }[] = [];
  checkedServers: string[] = [];
  signInCheckError: Error | null = null;
  expiryChecks = 0;
  expiryCheckError: Error | null = null;
  yaml = configYaml("initial");
  private configGate: Promise<void> | null = null;

  // Keeps the next app config response open until the returned function runs.
  holdNextAppConfig(): () => void {
    let release = (): void => {};
    this.configGate = new Promise((resolve) => {
      release = resolve;
    });
    return release;
  }

  failSystemState(params: { error: Error; times?: number }): void {
    this.systemStateError = params.error;
    this.systemStateFailuresLeft = params.times ?? Infinity;
  }

  async getSystemState(): Promise<SystemState> {
    this.calls.systemState += 1;
    if (this.held) return new Promise(() => {});
    if (this.systemStateError && this.systemStateFailuresLeft > 0) {
      this.systemStateFailuresLeft -= 1;
      if (this.failureDelayMs > 0) {
        await new Promise((resolve) => {
          setTimeout(resolve, this.failureDelayMs);
        });
      }
      throw this.systemStateError;
    }
    return {
      targetServers: structuredClone(this.targetServers),
      connectedClients: [],
      connectedClientClusters: [],
      usage: { callCount: 0 },
      lastUpdatedAt: "2026-01-01T00:00:00.000Z",
      activeCallCount: this.activeCallCount,
    } as unknown as SystemState;
  }

  async checkServerSignIn(serverName: string): Promise<void> {
    this.checkedServers.push(serverName);
    if (this.signInCheckError) throw this.signInCheckError;
  }

  async checkTokenExpiry(): Promise<void> {
    this.expiryChecks += 1;
    if (this.expiryCheckError) throw this.expiryCheckError;
  }

  async getAppConfig(): Promise<SerializedAppConfig> {
    this.calls.appConfig += 1;
    const { yaml, configGate } = this;
    this.configGate = null;
    if (configGate) await configGate;
    return {
      yaml,
      version: 1,
      lastModified: "2026-01-01T00:00:00.000Z",
    } as unknown as SerializedAppConfig;
  }

  async getIdentity(): Promise<GetIdentityResponse> {
    this.calls.identity += 1;
    if (this.identityError) throw this.identityError;
    return structuredClone(this.identity);
  }
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe("useMcpxPolling", () => {
  let client: FakePollClient;
  let queryClient: QueryClient;
  let states: McpxStore[];
  let unsubscribe: () => void;

  // Mounts the hook and lets the first responses settle.
  async function mount(): Promise<{ unmount: () => void }> {
    const view = renderHook(() => useMcpxPolling(client), {
      wrapper: ({ children }: PropsWithChildren) => (
        <QueryClientProvider client={queryClient}>
          {children}
        </QueryClientProvider>
      ),
    });
    await advance(0);
    return view;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    // The default scheduler adds a timer, which would land 1ms after each poll.
    notifyManager.setScheduler(queueMicrotask);
    client = new FakePollClient();
    queryClient = new QueryClient();
    states = [];
    unsubscribe = mcpxStore.subscribe((state) => {
      states.push(state);
    });
  });

  afterEach(() => {
    cleanup();
    unsubscribe();
    queryClient.clear();
    vi.useRealTimers();
    mcpxStore.setState(mcpxStore.getInitialState(), true);
    focusManager.setFocused(undefined);
    onlineManager.setOnline(true);
  });

  it("polls all three endpoints every 5 seconds", async () => {
    await mount();
    expect(client.calls).toEqual({ systemState: 1, appConfig: 1, identity: 1 });

    await advance(4999);
    expect(client.calls).toEqual({ systemState: 1, appConfig: 1, identity: 1 });

    await advance(1);
    expect(client.calls).toEqual({ systemState: 2, appConfig: 2, identity: 2 });
  });

  it("checks the sign-in of each pending-auth server on every poll", async () => {
    client.targetServers = [
      { name: "github", state: { type: "pending-auth" } },
      { name: "slack", state: { type: "connected" } },
      { name: "linear", state: { type: "pending-auth" } },
    ];

    await mount();
    expect(client.checkedServers).toEqual(["github", "linear"]);

    await advance(5000);
    expect(client.checkedServers).toEqual([
      "github",
      "linear",
      "github",
      "linear",
    ]);
  });

  it("keeps polling normally when a sign-in check fails", async () => {
    client.targetServers = [
      { name: "github", state: { type: "pending-auth" } },
    ];
    client.signInCheckError = new Error("network");

    await mount();
    await advance(5000);

    expect(client.checkedServers).toEqual(["github", "github"]);
    expect(client.calls.systemState).toBe(2);
    expect(mcpxStore.getState().systemState?.targetServers).toHaveLength(1);
  });

  it("asks for a token expiry check on every poll", async () => {
    await mount();
    expect(client.expiryChecks).toBe(1);

    await advance(5000);
    expect(client.expiryChecks).toBe(2);
  });

  it("keeps polling normally when a token expiry check fails", async () => {
    client.expiryCheckError = new Error("network");

    await mount();
    await advance(5000);

    expect(client.expiryChecks).toBe(2);
    expect(client.calls.systemState).toBe(2);
    expect(mcpxStore.getState().isConnected).toBe(true);
  });

  it("stops while the tab is hidden and refetches on return", async () => {
    await mount();
    await advance(5000);
    expect(client.calls).toEqual({ systemState: 2, appConfig: 2, identity: 2 });

    act(() => focusManager.setFocused(false));
    await advance(15000);
    expect(client.calls).toEqual({ systemState: 2, appConfig: 2, identity: 2 });

    act(() => focusManager.setFocused(true));
    await advance(0);
    expect(client.calls).toEqual({ systemState: 3, appConfig: 3, identity: 3 });
  });

  it("ignores one failed poll", async () => {
    client.failSystemState({ error: new Error("network"), times: 1 });

    await mount();
    expect(client.calls.systemState).toBe(1);
    await advance(1000);

    expect(client.calls.systemState).toBe(2);
    expect(mcpxStore.getState().isConnected).toBe(true);
    expect(states.some((state) => state.connectError)).toBe(false);
  });

  it("reports an error after the retry fails, then recovers", async () => {
    client.failSystemState({ error: new Error("network"), times: 2 });

    await mount();
    expect(mcpxStore.getState().connectError).toBe(false);
    await advance(1000);
    expect(mcpxStore.getState()).toMatchObject({
      connectError: true,
      isConnected: false,
    });

    await advance(5000);
    expect(mcpxStore.getState()).toMatchObject({
      connectError: false,
      isConnected: true,
    });
  });

  it("shows hub-required at once", async () => {
    client.failSystemState({ error: HUB_DOWN });

    await mount();

    expect(client.calls.systemState).toBe(1);
    expect(mcpxStore.getState()).toMatchObject({
      connectionRejectedHubRequired: true,
      connectError: false,
      isPending: false,
    });
  });

  it("stays in the error state while retrying without data", async () => {
    // A slow failure leaves time for the pending state to render on each retry.
    client.failureDelayMs = 200;
    client.failSystemState({ error: HUB_DOWN });
    await mount();
    await advance(200);
    expect(mcpxStore.getState().connectionRejectedHubRequired).toBe(true);
    states.length = 0;

    // React renders when each act ends, so one long advance would skip states.
    for (let elapsed = 0; elapsed < 3 * 5200; elapsed += 100) {
      await advance(100);
    }

    expect(client.calls.systemState).toBe(4);
    expect(states.length).toBeGreaterThan(0);
    expect(states.map((state) => state.connectionRejectedHubRequired)).toEqual(
      states.map(() => true),
    );
  });

  it("does not notify the store when nothing changed", async () => {
    await mount();
    states.length = 0;

    client.activeCallCount = 1;
    await advance(5000);
    expect(states).toHaveLength(1);
    expect(mcpxStore.getState().activeCallCount).toBe(1);

    await advance(10000);
    expect(client.calls.systemState).toBe(4);
    expect(states).toHaveLength(1);
  });

  it("polls while the browser reports being offline", async () => {
    onlineManager.setOnline(false);

    await mount();
    expect(mcpxStore.getState().isConnected).toBe(true);

    await advance(5000);
    expect(client.calls).toEqual({ systemState: 2, appConfig: 2, identity: 2 });
  });

  it("starts clean after a remount", async () => {
    const { unmount } = await mount();
    client.failSystemState({ error: new Error("network") });
    await advance(6000);
    expect(mcpxStore.getState().connectError).toBe(true);

    unmount();
    await advance(0);
    expect(mcpxStore.getState()).toMatchObject({
      connectError: false,
      connectionRejectedHubRequired: false,
      isConnected: false,
    });

    states.length = 0;
    client.held = true;
    await mount();
    expect(client.calls.systemState).toBe(4);
    expect(states.some((state) => state.connectError)).toBe(false);
    expect(mcpxStore.getState().connectError).toBe(false);
  });

  it("updates the identity cache", async () => {
    await mount();
    expect(queryClient.getQueryData(IDENTITY_QUERY_KEY)).toEqual(PERSONAL);

    client.identity = UNDER_OBO;
    await advance(5000);

    expect(queryClient.getQueryData(IDENTITY_QUERY_KEY)).toEqual(UNDER_OBO);
  });

  it("reloads the tab when a poll reaches another MCPX", async () => {
    sessionStorage.clear();
    client.identity = ADMIN;
    let reloads = 0;
    const firstMcpxRef = createRef<string>();
    const Poller = () => {
      useMcpxPolling(client);
      return null;
    };
    render(
      <QueryClientProvider client={queryClient}>
        <Poller />
        <OboActorGuard
          firstMcpxRef={firstMcpxRef}
          reload={() => {
            reloads += 1;
          }}
        />
      </QueryClientProvider>,
    );
    await advance(5000);
    expect(client.calls.identity).toBe(2);
    expect(screen.queryByText(/no longer active/i)).toBeNull();

    client.identity = UNDER_OBO;
    await advance(5000);
    expect(screen.getByText(/no longer active/i)).toBeInTheDocument();
    expect(reloads).toBe(0);

    await advance(1000);
    expect(reloads).toBe(1);
    sessionStorage.clear();
  });

  it("keeps the page up when only identity fails", async () => {
    client.identityError = new Error("identity");

    await mount();
    await advance(5000);

    expect(client.calls.identity).toBe(2);
    expect(mcpxStore.getState()).toMatchObject({
      isConnected: true,
      connectError: false,
      connectionRejectedHubRequired: false,
    });
  });

  it("refetches everything right after a write", async () => {
    await mount();
    expect(client.calls).toEqual({ systemState: 1, appConfig: 1, identity: 1 });

    act(() => notifyApiWrite());
    await advance(0);

    expect(client.calls).toEqual({ systemState: 2, appConfig: 2, identity: 2 });
  });

  it("drops a response that was in flight when the write happened", async () => {
    await mount();
    const oldYaml = configYaml("old");
    const newYaml = configYaml("new");

    client.yaml = oldYaml;
    const releaseOld = client.holdNextAppConfig();
    await advance(5000);
    expect(client.calls.appConfig).toBe(2);
    expect(queryClient.isFetching({ queryKey: MCPX_SNAPSHOT_QUERY_KEY })).toBe(
      1,
    );

    states.length = 0;
    client.yaml = newYaml;
    act(() => notifyApiWrite());
    await advance(0);
    releaseOld();
    await advance(0);

    expect(mcpxStore.getState().serializedAppConfig?.yaml).toBe(newYaml);
    expect(client.calls.appConfig).toBe(3);
    expect(states.length).toBeGreaterThan(0);
    expect(
      states.some((state) => state.serializedAppConfig?.yaml === oldYaml),
    ).toBe(false);
  });

  it("stops listening after unmount", async () => {
    const { unmount } = await mount();
    act(() => notifyApiWrite());
    await advance(0);
    expect(client.calls).toEqual({ systemState: 2, appConfig: 2, identity: 2 });

    unmount();
    act(() => notifyApiWrite());
    await advance(0);
    expect(client.calls).toEqual({ systemState: 2, appConfig: 2, identity: 2 });
    // An unmounted query never refetches, so a leaked listener only shows here.
    expect(queryClient.getQueryState(IDENTITY_QUERY_KEY)?.isInvalidated).toBe(
      false,
    );
  });
});
