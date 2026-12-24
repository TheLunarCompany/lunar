import {
  AppConfig,
  appConfigSchema,
  SerializedAppConfig,
  type SystemState,
} from "@mcpx/shared-model";
import YAML from "yaml";
import { create } from "zustand";
import { devtools } from "zustand/middleware";
import { immer } from "zustand/middleware/immer";
import { useShallow } from "zustand/react/shallow";
import { isHubNotConnectedError } from "@/lib/api";
import { createDevtoolsOptions } from "./devtools";

export type McpxSnapshot = {
  systemState: SystemState;
  appConfig: SerializedAppConfig;
};

export type McpxStore = {
  // State
  activeCallCount: number;
  appConfig: AppConfig | null;
  connectError: boolean;
  connectionRejectedHubRequired: boolean;
  isConnected: boolean;
  isPending: boolean;
  serializedAppConfig: SerializedAppConfig | null;
  systemState: SystemState | null;

  // Actions
  applySnapshot: (snapshot: McpxSnapshot) => void;
  applyPollError: (error: unknown) => void;
  reset: () => void;
};

// Null when the YAML is missing or cannot be parsed.
function parseAppConfig(serialized: SerializedAppConfig): AppConfig | null {
  if (!serialized.yaml) {
    console.warn("App config has no YAML, keeping the current config");
    return null;
  }
  try {
    return appConfigSchema.parse(YAML.parse(serialized.yaml));
  } catch (error) {
    console.warn("Failed to parse app config, keeping the current one", error);
    return null;
  }
}

export const mcpxStore = create<McpxStore>()(
  devtools(
    immer((set, get) => ({
      activeCallCount: 0,
      appConfig: null,
      connectError: false,
      connectionRejectedHubRequired: false,
      isConnected: false,
      isPending: true,
      serializedAppConfig: null,
      systemState: null,

      applySnapshot: ({ systemState, appConfig: serializedAppConfig }) => {
        const previous = get();
        const isNewConfig =
          serializedAppConfig !== previous.serializedAppConfig;
        const parsed = isNewConfig ? parseAppConfig(serializedAppConfig) : null;
        set({
          activeCallCount: systemState.activeCallCount ?? 0,
          appConfig: parsed ?? previous.appConfig,
          connectError: false,
          connectionRejectedHubRequired: false,
          isConnected: true,
          isPending: false,
          serializedAppConfig,
          systemState,
        });
      },

      applyPollError: (error) => {
        const hubRequired = isHubNotConnectedError(error);
        set({
          activeCallCount: 0,
          connectError: !hubRequired,
          connectionRejectedHubRequired: hubRequired,
          isConnected: false,
          isPending: false,
        });
      },

      reset: () => {
        set({
          activeCallCount: 0,
          connectError: false,
          connectionRejectedHubRequired: false,
          isConnected: false,
          isPending: false,
        });
      },
    })),
    createDevtoolsOptions("mcpx"),
  ),
);

export const useMcpxStore = <T>(selector: (state: McpxStore) => T) =>
  mcpxStore(useShallow(selector));

// Expose store to window for E2E testing
if (typeof window !== "undefined") {
  window.__MCPX_STORE__ = mcpxStore;
}
