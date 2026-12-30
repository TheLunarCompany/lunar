import { RemoteTargetServer, TargetServer } from "../model/target-servers.js";
import { ExtendedClientI } from "./client-extension.js";
import { MissingEnvVar, ServerBlockedByAdminError } from "../errors.js";

// Upstream capabilities (tools, prompts, promptMessages) live in
// CapabilityRegistry; not duplicated here.
export interface ConnectedTargetClient {
  _state: "connected";
  targetServer: TargetServer;
  extendedClient: ExtendedClientI;
}

export interface PendingAuthTargetClient {
  _state: "pending-auth";
  targetServer: RemoteTargetServer;
}

export interface PendingInputTargetClient {
  _state: "pending-input";
  targetServer: TargetServer;
  missingEnvVars: MissingEnvVar[];
}

export interface ConnectionFailedTargetClient {
  _state: "connection-failed";
  targetServer: TargetServer;
  error: Error;
}

export interface ConnectingTargetClient {
  _state: "connecting";
  targetServer: TargetServer;
}

export type TargetClient =
  | ConnectingTargetClient
  | ConnectedTargetClient
  | PendingAuthTargetClient
  | PendingInputTargetClient
  | ConnectionFailedTargetClient;

export function isConnected(
  client: TargetClient,
): client is ConnectedTargetClient {
  return client._state === "connected";
}

export function isConnectionFailed(
  client: TargetClient,
): client is ConnectionFailedTargetClient {
  return client._state === "connection-failed";
}

export function isConnecting(
  client: TargetClient,
): client is ConnectingTargetClient {
  return client._state === "connecting";
}

export function isPendingAuth(
  client: TargetClient,
): client is PendingAuthTargetClient {
  return client._state === "pending-auth";
}

// A blocked server keeps its place in the setup as a failed client, so it can
// reconnect once the catalog allows it again.
export function blockedByAdmin(
  targetServer: TargetServer,
): ConnectionFailedTargetClient {
  return {
    _state: "connection-failed",
    targetServer,
    error: new ServerBlockedByAdminError(targetServer.name),
  };
}

export function isBlockedByAdmin(
  client: TargetClient,
): client is ConnectionFailedTargetClient {
  return (
    isConnectionFailed(client) &&
    client.error instanceof ServerBlockedByAdminError
  );
}
