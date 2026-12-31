import {
  focusManager,
  notifyManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import type { PropsWithChildren } from "react";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { useGetAuditLogs } from "@/data/audit-log";
import { type PollClient, useMcpxPolling } from "@/hooks/useMcpxPolling";
import { mcpxStore } from "@/store/mcpx";
import { IDLE_AFTER_MS, pausePollingWhenIdle } from "./idle-polling";

const MINUTE_MS = 60_000;
const CONFIG_YAML = `permissions: { default: { _type: default-allow, block: [] }, consumers: {} }
toolGroups: []`;

class CountingPollClient implements PollClient {
  polls = 0;

  getSystemState: PollClient["getSystemState"] = async () => {
    this.polls += 1;
    return { targetServers: [] } as unknown as Awaited<
      ReturnType<PollClient["getSystemState"]>
    >;
  };

  checkServerSignIn: PollClient["checkServerSignIn"] = async () => {};

  checkTokenExpiry: PollClient["checkTokenExpiry"] = async () => {};

  getAppConfig: PollClient["getAppConfig"] = async () =>
    ({ yaml: CONFIG_YAML, version: 1 }) as unknown as Awaited<
      ReturnType<PollClient["getAppConfig"]>
    >;

  getIdentity: PollClient["getIdentity"] = async () => ({
    identity: { mode: "personal" },
  });
}

function setVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => state,
  });
  document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
}

function moveMouse(screenX: number): void {
  window.dispatchEvent(new MouseEvent("mousemove", { screenX }));
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe("pausePollingWhenIdle", () => {
  const server = setupServer();
  let auditReads: number;
  let client: CountingPollClient;
  let queryClient: QueryClient;

  function wrapper({ children }: PropsWithChildren) {
    return (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
  }

  async function mountPolling(): Promise<void> {
    renderHook(() => useMcpxPolling(client), { wrapper });
    await advance(0);
  }

  async function pollsDuring(ms: number): Promise<number> {
    const before = client.polls;
    await advance(ms);
    return client.polls - before;
  }

  beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
  afterAll(() => server.close());

  beforeEach(() => {
    vi.useFakeTimers();
    notifyManager.setScheduler(queueMicrotask);
    auditReads = 0;
    server.use(
      http.get("*/audit-logs", () => {
        auditReads += 1;
        return HttpResponse.json({ events: [] });
      }),
    );
    client = new CountingPollClient();
    queryClient = new QueryClient();
    pausePollingWhenIdle();
  });

  afterEach(() => {
    cleanup();
    queryClient.clear();
    server.resetHandlers();
    Reflect.deleteProperty(document, "visibilityState");
    vi.useRealTimers();
    mcpxStore.setState(mcpxStore.getInitialState(), true);
  });

  it("waits three minutes", () => {
    expect(IDLE_AFTER_MS).toBe(3 * MINUTE_MS);
  });

  it("stops polling once the user is idle and stays stopped", async () => {
    await mountPolling();
    expect(await pollsDuring(IDLE_AFTER_MS - 1)).toBe(35);

    await advance(1);
    expect(await pollsDuring(30 * MINUTE_MS)).toBe(0);
  });

  it.each([
    ["a mouse move", () => moveMouse(10)],
    ["a click", () => window.dispatchEvent(new Event("pointerdown"))],
    ["a key press", () => window.dispatchEvent(new Event("keydown"))],
    ["a wheel scroll", () => window.dispatchEvent(new Event("wheel"))],
    ["a touch", () => window.dispatchEvent(new Event("touchmove"))],
    [
      "the window getting focus",
      () => window.dispatchEvent(new Event("focus")),
    ],
  ])("refetches at once and resumes on %s", async (_name, input) => {
    await mountPolling();
    await advance(IDLE_AFTER_MS + MINUTE_MS);
    const whileIdle = client.polls;

    act(() => input());
    await advance(0);
    expect(client.polls).toBe(whileIdle + 1);
    expect(await pollsDuring(10_000)).toBe(2);
  });

  it("keeps polling while the user stays active", async () => {
    await mountPolling();
    for (let minute = 1; minute <= 10; minute += 1) {
      act(() => moveMouse(minute));
      expect(await pollsDuring(MINUTE_MS)).toBe(12);
    }
  });

  it("counts three minutes from the last input, not the first", async () => {
    await mountPolling();
    await advance(2 * MINUTE_MS);
    act(() => moveMouse(1));

    expect(await pollsDuring(IDLE_AFTER_MS - 1)).toBeGreaterThan(30);
    await advance(1);
    expect(await pollsDuring(MINUTE_MS)).toBe(0);
  });

  it("ignores a mouse move that did not move the mouse", async () => {
    await mountPolling();
    act(() => moveMouse(10));
    await advance(IDLE_AFTER_MS);

    act(() => moveMouse(10));
    expect(await pollsDuring(MINUTE_MS)).toBe(0);
  });

  it("stops at once in a hidden tab and refetches when it is shown", async () => {
    await mountPolling();
    act(() => setVisibility("hidden"));
    expect(await pollsDuring(MINUTE_MS)).toBe(0);

    const whileHidden = client.polls;
    act(() => setVisibility("visible"));
    await advance(0);
    expect(client.polls).toBe(whileHidden + 1);
  });

  it("does not resume a hidden tab on input", async () => {
    await mountPolling();
    act(() => setVisibility("hidden"));
    act(() => moveMouse(10));
    expect(await pollsDuring(MINUTE_MS)).toBe(0);
  });

  it("keeps the last state on screen while idle", async () => {
    await mountPolling();
    expect(mcpxStore.getState().isConnected).toBe(true);
    await advance(IDLE_AFTER_MS + 10 * MINUTE_MS);
    expect(mcpxStore.getState().isConnected).toBe(true);
  });

  it("pauses the audit log poll too", async () => {
    renderHook(() => useGetAuditLogs(), { wrapper });
    await advance(MINUTE_MS);
    expect(auditReads).toBeGreaterThan(3);

    await advance(IDLE_AFTER_MS);
    const whileIdle = auditReads;
    await advance(10 * MINUTE_MS);
    expect(auditReads).toBe(whileIdle);

    act(() => moveMouse(99));
    await advance(1000);
    expect(auditReads).toBe(whileIdle + 1);
  });

  it("removes its listeners when the last query client unmounts", async () => {
    await mountPolling();
    await advance(IDLE_AFTER_MS);
    expect(focusManager.isFocused()).toBe(false);

    cleanup();
    moveMouse(500);
    expect(focusManager.isFocused()).toBe(false);
  });
});
