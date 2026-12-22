// Unified websocket messages for direct UI to MCPX server communication

// Connection error messages (used in socket.io middleware rejection)
export const WS_CONNECTION_ERROR = {
  HUB_NOT_CONNECTED: "Hub not connected",
} as const;

export type ActiveCallCountChangedPayload = {
  activeCallCount: number;
};

// Messages from MCPX server to UI
export enum UiClientBoundMessage {
  AppConfig = "appConfig",
  GetAppConfigFailed = "getAppConfigFailed",

  SystemState = "systemState",
  GetSystemStateFailed = "getSystemStateFailed",

  IdentityChanged = "identityChanged",
  ActiveCallCountChanged = "activeCallCountChanged",
}
