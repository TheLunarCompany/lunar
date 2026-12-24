import type { SerializedAppConfig, SystemState } from "@mcpx/shared-model";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiError } from "@/lib/api";
import { mcpxStore } from "./mcpx";

const VALID_YAML =
  "permissions: { default: { _type: default-allow, block: [] }, consumers: {} }";

// Dates are strings here, as they are in the JSON the server sends.
function systemState(activeCallCount?: number): SystemState {
  return {
    targetServers: [],
    connectedClients: [],
    connectedClientClusters: [],
    usage: { callCount: 0 },
    lastUpdatedAt: "2026-01-01T00:00:00.000Z",
    activeCallCount,
  } as unknown as SystemState;
}

function appConfig(yaml: string): SerializedAppConfig {
  return {
    yaml,
    version: 1,
    lastModified: "2026-01-01T00:00:00.000Z",
  } as unknown as SerializedAppConfig;
}

describe("mcpxStore", () => {
  const originalWarn = console.warn;

  beforeEach(() => {
    mcpxStore.setState(mcpxStore.getInitialState(), true);
  });

  afterEach(() => {
    console.warn = originalWarn;
  });

  it("is pending until the first snapshot", () => {
    expect(mcpxStore.getState().isPending).toBe(true);
    expect(mcpxStore.getState().isConnected).toBe(false);

    const snapshot = {
      systemState: systemState(),
      appConfig: appConfig(VALID_YAML),
    };
    mcpxStore.getState().applySnapshot(snapshot);

    expect(mcpxStore.getState()).toMatchObject({
      isPending: false,
      isConnected: true,
      activeCallCount: 0,
      systemState: snapshot.systemState,
      serializedAppConfig: snapshot.appConfig,
    });
    expect(mcpxStore.getState().appConfig).not.toBeNull();
  });

  it("counts active calls from the snapshot", () => {
    mcpxStore.getState().applySnapshot({
      systemState: systemState(2),
      appConfig: appConfig(VALID_YAML),
    });
    expect(mcpxStore.getState().activeCallCount).toBe(2);

    mcpxStore.getState().reset();

    expect(mcpxStore.getState()).toMatchObject({
      activeCallCount: 0,
      isConnected: false,
      isPending: false,
    });
    expect(mcpxStore.getState().systemState).not.toBeNull();
  });

  it("keeps the parsed config object when the config did not change", () => {
    const config = appConfig(VALID_YAML);
    mcpxStore
      .getState()
      .applySnapshot({ systemState: systemState(0), appConfig: config });
    const parsed = mcpxStore.getState().appConfig;
    expect(parsed).not.toBeNull();

    mcpxStore
      .getState()
      .applySnapshot({ systemState: systemState(1), appConfig: config });

    expect(mcpxStore.getState().activeCallCount).toBe(1);
    expect(mcpxStore.getState().appConfig).toBe(parsed);

    mcpxStore.getState().applySnapshot({
      systemState: systemState(1),
      appConfig: appConfig(VALID_YAML),
    });
    expect(mcpxStore.getState().appConfig).not.toBe(parsed);
  });

  it("keeps the last good config when the yaml is empty or broken", () => {
    mcpxStore.getState().applySnapshot({
      systemState: systemState(),
      appConfig: appConfig(VALID_YAML),
    });
    const lastGood = mcpxStore.getState().appConfig;
    expect(lastGood).not.toBeNull();

    console.warn = () => {};
    for (const yaml of ["", "permissions: [unclosed"]) {
      const broken = appConfig(yaml);
      mcpxStore
        .getState()
        .applySnapshot({ systemState: systemState(), appConfig: broken });

      expect(mcpxStore.getState().appConfig).toBe(lastGood);
      expect(mcpxStore.getState().serializedAppConfig).toBe(broken);
      expect(mcpxStore.getState().isConnected).toBe(true);
    }
  });

  it("maps the hub 503 to the hub-required state", () => {
    mcpxStore.getState().applyPollError(
      new ApiError("x", 503, {
        error: "Service Unavailable",
        message: "m",
        hubStatus: "unauthenticated",
      }),
    );

    expect(mcpxStore.getState()).toMatchObject({
      connectionRejectedHubRequired: true,
      connectError: false,
      isConnected: false,
      isPending: false,
    });
  });

  it("does not treat a starting instance as hub-required", () => {
    mcpxStore.getState().applyPollError(
      new ApiError("x", 503, {
        error: { data: { instanceStatus: "initializing" } },
      }),
    );

    expect(mcpxStore.getState()).toMatchObject({
      connectionRejectedHubRequired: false,
      connectError: true,
      isConnected: false,
      isPending: false,
    });
  });

  it("clears errors on the next snapshot, even an identical one", () => {
    const snapshot = {
      systemState: systemState(2),
      appConfig: appConfig(VALID_YAML),
    };
    mcpxStore.getState().applySnapshot(snapshot);
    mcpxStore.getState().applyPollError(new Error("network"));
    expect(mcpxStore.getState()).toMatchObject({
      activeCallCount: 0,
      connectError: true,
      isConnected: false,
    });

    mcpxStore.getState().applySnapshot(snapshot);

    expect(mcpxStore.getState()).toMatchObject({
      activeCallCount: 2,
      connectError: false,
      connectionRejectedHubRequired: false,
      isConnected: true,
    });
  });
});
