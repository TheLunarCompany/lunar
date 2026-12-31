import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthContext } from "@/contexts/auth-internal";
import type { AuthContextValue } from "@/contexts/auth-types";
import { mcpxStore } from "@/store/mcpx";
import { ConnectionManager } from "./ConnectionManager";

const POLLED_PATHS = [
  "/app-config",
  "/check-expiry",
  "/identity",
  "/system-state",
];

const RESPONSES: Record<string, unknown> = {
  "/app-config": {
    yaml: "permissions: { default: { _type: default-allow, block: [] }, consumers: {} }",
    version: 1,
    lastModified: "2026-01-01T00:00:00.000Z",
  },
  "/identity": { identity: { mode: "personal" } },
  "/system-state": {
    targetServers: [],
    connectedClients: [],
    connectedClientClusters: [],
    usage: { callCount: 0 },
    lastUpdatedAt: "2026-01-01T00:00:00.000Z",
    activeCallCount: 2,
  },
};

type RenderParams = {
  enabled: boolean;
  loginRequired?: boolean;
  isAuthenticated?: boolean;
};

describe("ConnectionManager", () => {
  const originalFetch = globalThis.fetch;
  let requestedPaths: string[];

  beforeEach(() => {
    requestedPaths = [];
    globalThis.fetch = async (input) => {
      const url = String(input);
      const path = url.slice(url.lastIndexOf("/"));
      requestedPaths.push(path);
      return new Response(JSON.stringify(RESPONSES[path]));
    };
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
    mcpxStore.setState(mcpxStore.getInitialState(), true);
  });

  async function expectPolling(): Promise<void> {
    await waitFor(() => {
      expect([...requestedPaths].sort()).toEqual(POLLED_PATHS);
    });
  }

  // Long enough for a mounted poller to send its first requests.
  async function expectNoPolling(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(requestedPaths).toEqual([]);
  }

  it("polls when enabled and not when disabled", async () => {
    const { unmount } = renderManager({ enabled: true });
    await expectPolling();
    unmount();
    requestedPaths = [];

    renderManager({ enabled: false });
    await expectNoPolling();
  });

  it("polls only once the user is logged in when login is required", async () => {
    const { unmount } = renderManager({
      enabled: true,
      loginRequired: true,
      isAuthenticated: true,
    });
    await expectPolling();
    unmount();
    requestedPaths = [];

    renderManager({
      enabled: true,
      loginRequired: true,
      isAuthenticated: false,
    });
    await expectNoPolling();
  });

  it("stops polling and resets the store when the user logs out", async () => {
    vi.useFakeTimers();
    const session = { enabled: true, loginRequired: true };
    const { update } = renderManager({ ...session, isAuthenticated: true });
    // Two polls, plus time for the second one to reach the store.
    await advance(5100);
    expect([...requestedPaths].sort()).toEqual(
      [...POLLED_PATHS, ...POLLED_PATHS].sort(),
    );
    expect(mcpxStore.getState()).toMatchObject({
      isConnected: true,
      activeCallCount: 2,
    });
    requestedPaths = [];

    update({ ...session, isAuthenticated: false });
    await advance(15000);

    expect(requestedPaths).toEqual([]);
    expect(mcpxStore.getState()).toMatchObject({
      isConnected: false,
      isPending: false,
      activeCallCount: 0,
      connectError: false,
      connectionRejectedHubRequired: false,
    });
  });
});

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function renderManager(params: RenderParams) {
  const queryClient = new QueryClient();
  const { rerender, unmount } = render(managerTree({ ...params, queryClient }));
  return {
    unmount,
    update: (next: RenderParams) => {
      rerender(managerTree({ ...next, queryClient }));
    },
  };
}

function managerTree({
  enabled,
  loginRequired = false,
  isAuthenticated = false,
  queryClient,
}: RenderParams & { queryClient: QueryClient }) {
  const auth: AuthContextValue = {
    user: null,
    isAuthenticated,
    loading: false,
    error: null,
    loginRequired,
    login: () => {},
    logout: () => {},
    refresh: async () => {},
  };
  return (
    <AuthContext.Provider value={auth}>
      <QueryClientProvider client={queryClient}>
        <ConnectionManager enabled={enabled} />
      </QueryClientProvider>
    </AuthContext.Provider>
  );
}
