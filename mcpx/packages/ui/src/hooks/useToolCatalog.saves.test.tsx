import {
  notifyManager,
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
import type { PropsWithChildren } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useToast } from "@/components/ui/use-toast";
import { accessControlsStore } from "@/store/access-controls";
import { mcpxStore } from "@/store/mcpx";
import { useMcpxPolling } from "./useMcpxPolling";
import { useToolCatalog } from "./useToolCatalog";

const NO_TOOLS: never[] = [];
const STEP_MS = 50;

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const json = (body: unknown): Response =>
  new Response(JSON.stringify(body), { status: 200 });

// Holds the config behind the API. App config reads get slower after a write to
// a tool group, and carry the config as it was when they were sent.
class FakeServer {
  groups = ["Readers"];
  allowedToBot: string[] = [];
  refetchMs = STEP_MS;
  private groupWritten = false;

  fetch: typeof fetch = async (input, init = {}) => {
    const { pathname } = new URL(String(input), "http://mcpx.test");
    const method = init.method ?? "GET";
    // Sent on every poll, and not a write.
    if (pathname.endsWith("/auth/check-expiry")) {
      return new Response(null, { status: 204 });
    }
    if (method !== "GET") {
      // A delete is slow enough for the refetch after the permission write to land.
      await wait(method === "DELETE" ? 200 : STEP_MS);
      return this.write({ method, pathname, body: init.body });
    }
    if (pathname.endsWith("/identity")) {
      return json({ identity: { mode: "personal" } });
    }
    if (pathname.endsWith("/config/permissions")) {
      return json(this.permissions());
    }
    if (pathname.endsWith("/system-state")) {
      return json({
        targetServers: [],
        connectedClients: [],
        connectedClientClusters: [],
        usage: { callCount: 0 },
      });
    }
    const config = {
      version: 1,
      yaml: JSON.stringify({
        permissions: this.permissions(),
        toolExtensions: { services: {} },
        toolGroups: this.groups.map((name) => ({
          name,
          services: { fs: ["read"] },
        })),
      }),
    };
    await wait(this.groupWritten ? this.refetchMs : STEP_MS);
    return json(config);
  };

  private write(params: {
    method: string;
    pathname: string;
    body: RequestInit["body"];
  }): Response {
    const { method, pathname } = params;
    const body = params.body ? JSON.parse(String(params.body)) : {};
    if (pathname.includes("/permissions/")) {
      this.allowedToBot = body.allow;
      return json(body);
    }
    this.groupWritten = true;
    const target = decodeURIComponent(pathname.split("/").at(-1) ?? "");
    if (method === "DELETE") {
      this.groups = this.groups.filter((name) => name !== target);
      return json({});
    }
    this.groups =
      method === "POST"
        ? [...this.groups, body.name]
        : this.groups.map((name) => (name === target ? body.name : name));
    return json({ name: body.name, services: body.services, description: "" });
  }

  private permissions() {
    return {
      default: { _type: "default-allow", block: [] },
      consumers: {
        bot: {
          _type: "default-block",
          consumerGroupKey: "bots",
          allow: this.allowedToBot,
        },
      },
      clientNames: {},
    };
  }
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

type Sample = { shown: string[]; config: string[]; pending: boolean };

function sample(): Sample {
  const { toolGroups, hasPendingChanges } = accessControlsStore.getState();
  return {
    shown: toolGroups.map((group) => group.name),
    config:
      mcpxStore.getState().appConfig?.toolGroups.map((group) => group.name) ??
      [],
    pending: hasPendingChanges,
  };
}

async function record(durationMs: number): Promise<Sample[]> {
  const samples: Sample[] = [];
  for (let elapsed = 0; elapsed < durationMs; elapsed += STEP_MS) {
    await advance(STEP_MS);
    samples.push(sample());
  }
  return samples;
}

describe("tool groups while the refetch after a save is slow", () => {
  const originalFetch = globalThis.fetch;
  let server: FakeServer;
  let queryClient: QueryClient;

  async function mount() {
    const view = renderHook(
      () => {
        useMcpxPolling();
        return { catalog: useToolCatalog(NO_TOOLS), toasts: useToast().toasts };
      },
      {
        wrapper: ({ children }: PropsWithChildren) => (
          <QueryClientProvider client={queryClient}>
            {children}
          </QueryClientProvider>
        ),
      },
    );
    await advance(200);
    expect(sample()).toEqual({
      shown: ["Readers"],
      config: ["Readers"],
      pending: false,
    });
    return view.result;
  }

  // Checks every step from the save on, including the gap where the pending
  // window is over but the old config is still in the store.
  function expectSaveKept(params: {
    samples: Sample[];
    before: string[];
    after: string[];
  }): void {
    const { samples, before, after } = params;
    const savedAt = samples.findIndex(
      ({ shown }) => shown.join() === after.join(),
    );
    expect(savedAt).toBeGreaterThan(-1);
    const sinceSave = samples.slice(savedAt);
    expect(sinceSave.map(({ shown }) => shown)).toEqual(
      sinceSave.map(() => after),
    );
    expect(sinceSave).toContainEqual({
      shown: after,
      config: before,
      pending: false,
    });
    expect(samples.at(-1)).toEqual({
      shown: after,
      config: after,
      pending: false,
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    notifyManager.setScheduler(queueMicrotask);
    server = new FakeServer();
    globalThis.fetch = server.fetch;
    queryClient = new QueryClient();
  });

  afterEach(() => {
    cleanup();
    queryClient.clear();
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
    mcpxStore.setState(mcpxStore.getInitialState(), true);
    accessControlsStore.setState(accessControlsStore.getInitialState(), true);
  });

  it("keeps a renamed group", async () => {
    server.refetchMs = 500;
    const result = await mount();

    act(() =>
      result.current.catalog.handleOpenEditGroupModal(
        accessControlsStore.getState().toolGroups[0],
      ),
    );
    act(() => result.current.catalog.handleEditGroupNameChange("Renamed"));
    act(() => {
      void result.current.catalog.handleSaveGroupNameChanges();
    });

    expectSaveKept({
      samples: await record(4000),
      before: ["Readers"],
      after: ["Renamed"],
    });
  });

  it("keeps a created group", async () => {
    server.refetchMs = 2000;
    const result = await mount();

    act(() => {
      result.current.catalog.handleNewGroupNameChange("Writers");
      result.current.catalog.setSelectedTools(new Set(["fs:read"]));
    });
    act(() => {
      void result.current.catalog.handleSaveToolGroup();
    });

    expectSaveKept({
      samples: await record(4000),
      before: ["Readers"],
      after: ["Readers", "Writers"],
    });
  });

  it("does not bring back a deleted group that a permission used", async () => {
    server.refetchMs = 2000;
    server.allowedToBot = ["Readers"];
    const result = await mount();

    act(() =>
      result.current.catalog.handleDeleteGroup(
        accessControlsStore.getState().toolGroups[0],
      ),
    );
    render(result.current.toasts[0].action);
    act(() => screen.getByRole("button", { name: "Ok" }).click());

    expectSaveKept({
      samples: await record(4000),
      before: ["Readers"],
      after: [],
    });
    expect(server.allowedToBot).toEqual([]);
  });

  it("drops a group that was deleted elsewhere", async () => {
    await mount();

    server.groups = [];
    await advance(5000 + STEP_MS);

    expect(sample()).toEqual({ shown: [], config: [], pending: false });
  });
});
