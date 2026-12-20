import { z } from "zod";
import {
  addressFieldsSchema,
  resolveServiceAddresses,
} from "./service-addresses";

export interface RuntimeConfig {
  VITE_MCPX_SERVER_URL: string;
  VITE_MCPX_SERVER_PORT: string;
  VITE_WS_URL?: string;
  VITE_AUTH0_DOMAIN: string;
  VITE_AUTH0_CLIENT_ID: string;
  VITE_AUTH0_AUDIENCE: string;
  VITE_ENABLE_LOGIN: string;
  VITE_ENABLE_ENTERPRISE: string;
  VITE_OAUTH_CALLBACK_BASE_URL?: string;
  VITE_AUTH_BFF_URL?: string;
  VITE_ADMIN_WEBSERVER_URL?: string;
  VITE_ENABLE_PERMISSIONS: string;
  VITE_ENABLE_CAPABILITIES_UI: string;
  VITE_ADD_SERVER_CHECKBOX: string;
  VITE_UI_SIDEBAR_RESTRUCTURE: string;
  VITE_SHOW_MCP_SERVERS: string;
  VITE_IS_BOOMI: string;
  VITE_ENABLE_PENDO: string;
}

// "ok" carries the config the app runs with. The app must not start with the
// other kinds:
// - "unknown-page-host": multi-tenant, and the page's address names no tenant.
// - "invalid-config": config.json does not say where the services are, for
//   example broken host templates.
export type RuntimeConfigLoad =
  | { kind: "ok"; config: RuntimeConfig }
  | { kind: "unknown-page-host"; host: string }
  | { kind: "invalid-config"; reason: string };

let cachedConfig: RuntimeConfig | null = null;
let configLoadPromise: Promise<RuntimeConfigLoad> | null = null;

export async function loadRuntimeConfig(): Promise<RuntimeConfigLoad> {
  if (configLoadPromise) {
    return configLoadPromise;
  }

  const promise = (async (): Promise<RuntimeConfigLoad> => {
    try {
      const res = await fetch("/config.json");
      if (!res.ok) {
        throw new Error(
          `Failed to load config: ${res.status} ${res.statusText}`,
        );
      }

      const file = await res.json();
      // Refusals are returned, not thrown: the catch below falls back to
      // local dev defaults, which a refused config must never get.
      const fields = addressFieldsSchema.safeParse(file);
      if (!fields.success) {
        const refused: RuntimeConfigLoad = {
          kind: "invalid-config",
          reason: z.prettifyError(fields.error),
        };
        logRefusedConfig(refused);
        return refused;
      }
      const resolved = resolveServiceAddresses(fields.data, window.location);
      if (resolved.kind !== "ok") {
        logRefusedConfig(resolved);
        return resolved;
      }
      const config = { ...file, ...resolved.addresses };
      // Validate required fields - check for empty string as well
      if (
        !config.VITE_MCPX_SERVER_URL ||
        config.VITE_MCPX_SERVER_URL.trim() === ""
      ) {
        throw new Error(
          "VITE_MCPX_SERVER_URL is required in config.json and cannot be empty",
        );
      }

      const loadedConfig: RuntimeConfig = {
        ...config,
        VITE_AUTH_BFF_URL: config.VITE_AUTH_BFF_URL || "",
        VITE_IS_BOOMI: config.VITE_IS_BOOMI || "false",
        VITE_ENABLE_PENDO: config.VITE_ENABLE_PENDO || "false",
      };
      cachedConfig = loadedConfig;
      return { kind: "ok", config: loadedConfig };
    } catch (_error) {
      // Fallback to environment variables or defaults
      const fallbackConfig: RuntimeConfig = {
        VITE_MCPX_SERVER_URL: import.meta.env.VITE_MCPX_SERVER_URL || undefined,
        VITE_MCPX_SERVER_PORT: import.meta.env.VITE_MCPX_SERVER_PORT || "9000",
        VITE_WS_URL: import.meta.env.VITE_WS_URL || undefined,
        VITE_AUTH0_DOMAIN: import.meta.env.VITE_AUTH0_DOMAIN || "",
        VITE_AUTH0_CLIENT_ID: import.meta.env.VITE_AUTH0_CLIENT_ID || "",
        VITE_AUTH0_AUDIENCE:
          import.meta.env.VITE_AUTH0_AUDIENCE || "mcpx-webapp",
        VITE_ENABLE_LOGIN: import.meta.env.VITE_ENABLE_LOGIN || "false",
        VITE_ENABLE_ENTERPRISE:
          import.meta.env.VITE_ENABLE_ENTERPRISE || "false",
        VITE_OAUTH_CALLBACK_BASE_URL:
          import.meta.env.VITE_OAUTH_CALLBACK_BASE_URL || undefined,
        VITE_AUTH_BFF_URL: import.meta.env.VITE_AUTH_BFF_URL || "",
        VITE_ADMIN_WEBSERVER_URL:
          import.meta.env.VITE_ADMIN_WEBSERVER_URL || "",
        VITE_ENABLE_PERMISSIONS:
          import.meta.env.VITE_ENABLE_PERMISSIONS || "false",
        VITE_ENABLE_CAPABILITIES_UI:
          import.meta.env.VITE_ENABLE_CAPABILITIES_UI || "false",
        VITE_ADD_SERVER_CHECKBOX:
          import.meta.env.VITE_ADD_SERVER_CHECKBOX || undefined,
        VITE_UI_SIDEBAR_RESTRUCTURE:
          import.meta.env.VITE_UI_SIDEBAR_RESTRUCTURE || "false",
        VITE_SHOW_MCP_SERVERS: import.meta.env.VITE_SHOW_MCP_SERVERS || "false",
        VITE_IS_BOOMI: import.meta.env.VITE_IS_BOOMI || "false",
        VITE_ENABLE_PENDO: import.meta.env.VITE_ENABLE_PENDO || "false",
      };

      cachedConfig = fallbackConfig;
      return { kind: "ok", config: fallbackConfig };
    }
  })();

  configLoadPromise = promise;
  return promise;
}

function logRefusedConfig(
  refused: Exclude<RuntimeConfigLoad, { kind: "ok" }>,
): void {
  if (refused.kind === "unknown-page-host") {
    console.error(
      `MCPX UI opened at ${refused.host}, which names no tenant of this install`,
    );
    return;
  }
  console.error(
    `config.json does not say where the services are: ${refused.reason}`,
  );
}

// Synchronous version that returns cached config or fallback
export function getRuntimeConfigSync(): RuntimeConfig {
  if (cachedConfig) {
    return cachedConfig;
  }

  // Return fallback if not loaded yet
  return {
    VITE_MCPX_SERVER_URL: import.meta.env.VITE_MCPX_SERVER_URL || undefined,
    VITE_MCPX_SERVER_PORT: import.meta.env.VITE_MCPX_SERVER_PORT || "9000",
    VITE_WS_URL: import.meta.env.VITE_WS_URL || undefined,
    VITE_AUTH0_DOMAIN: import.meta.env.VITE_AUTH0_DOMAIN || "",
    VITE_AUTH0_CLIENT_ID: import.meta.env.VITE_AUTH0_CLIENT_ID || "",
    VITE_AUTH0_AUDIENCE: import.meta.env.VITE_AUTH0_AUDIENCE || "mcpx-webapp",
    VITE_ENABLE_LOGIN: import.meta.env.VITE_ENABLE_LOGIN || "false",
    VITE_ENABLE_ENTERPRISE: import.meta.env.VITE_ENABLE_ENTERPRISE || "false",
    VITE_OAUTH_CALLBACK_BASE_URL:
      import.meta.env.VITE_OAUTH_CALLBACK_BASE_URL || undefined,
    VITE_AUTH_BFF_URL: import.meta.env.VITE_AUTH_BFF_URL || "",
    VITE_ADMIN_WEBSERVER_URL: import.meta.env.VITE_ADMIN_WEBSERVER_URL || "",
    VITE_ENABLE_PERMISSIONS: import.meta.env.VITE_ENABLE_PERMISSIONS || "false",
    VITE_ENABLE_CAPABILITIES_UI:
      import.meta.env.VITE_ENABLE_CAPABILITIES_UI || "false",
    VITE_ADD_SERVER_CHECKBOX:
      import.meta.env.VITE_ADD_SERVER_CHECKBOX || undefined,
    VITE_UI_SIDEBAR_RESTRUCTURE:
      import.meta.env.VITE_UI_SIDEBAR_RESTRUCTURE || "false",
    VITE_SHOW_MCP_SERVERS: import.meta.env.VITE_SHOW_MCP_SERVERS || "false",
    VITE_IS_BOOMI: import.meta.env.VITE_IS_BOOMI || "false",
    VITE_ENABLE_PENDO: import.meta.env.VITE_ENABLE_PENDO || "false",
  };
}

export function getRuntimeConfig(): RuntimeConfig | null {
  return cachedConfig;
}

export function CustomAddCheckboxText(): string | undefined {
  const config = getRuntimeConfigSync();
  const text = config.VITE_ADD_SERVER_CHECKBOX?.trim();

  if (!text || text.length === 0) {
    return undefined;
  }
  // chars limit
  const MAX_LENGTH = 200;
  if (text.length > MAX_LENGTH) {
    return text.substring(0, MAX_LENGTH).trim() + "...";
  }
  return text;
}

export function isEnterpriseEnabled(): boolean {
  const config = getRuntimeConfigSync();
  return config.VITE_ENABLE_ENTERPRISE === "true";
}

export function isPendoEnabled(): boolean {
  const config = getRuntimeConfigSync();
  return config.VITE_ENABLE_PENDO === "true" && config.VITE_IS_BOOMI === "true";
}

export function isPermissionsEnabled(): boolean {
  const config = getRuntimeConfigSync();
  return config.VITE_ENABLE_PERMISSIONS === "true";
}

export function isCapabilitiesEnabled(): boolean {
  const config = getRuntimeConfigSync();
  return config.VITE_ENABLE_CAPABILITIES_UI === "true";
}

export function getAuthBffUrl(): string | null {
  const config = getRuntimeConfigSync();
  const url = (config.VITE_AUTH_BFF_URL || "").trim();
  return url.length > 0 ? url : null;
}

export function isUiSidebarRestructureEnabled(): boolean {
  const config = getRuntimeConfigSync();
  return config.VITE_UI_SIDEBAR_RESTRUCTURE === "true";
}

export function isMcpServersShown(): boolean {
  const config = getRuntimeConfigSync();
  return config.VITE_SHOW_MCP_SERVERS === "true";
}
