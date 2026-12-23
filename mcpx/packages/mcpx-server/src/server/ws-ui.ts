import { UiClientBoundMessage, WS_CONNECTION_ERROR } from "@mcpx/shared-model";
import { UIConnection } from "../services/connections.js";
import { Server as HTTPServer } from "http";
import { Server as WSServer } from "socket.io";
import { Logger } from "winston";
import { Services } from "../services/services.js";
import { toClientIdentity } from "../services/identity-service.js";
import { env } from "../env.js";
import { checkHubConnection } from "./hub-connection-guard.js";
import { ConfigSnapshot } from "../config.js";
import { stringify } from "yaml";

export function bindUIWebsocket(
  server: HTTPServer,
  services: Services,
  logger: Logger,
): void {
  const io = new WSServer(server, {
    path: "/ws-ui",
    cors: {
      origin: env.CORS_ORIGINS || "*",
      credentials: true,
    },
  });

  // Middleware to check hub connection before allowing websocket connections
  io.use((socket, next) => {
    const connectionCheck = checkHubConnection(
      services.hubService,
      env.ENFORCE_HUB_CONNECTION,
    );

    if (!connectionCheck.allowed) {
      logger.warn("WebSocket connection rejected - hub not connected", {
        id: socket.id,
        status: connectionCheck.status,
        connectionError: connectionCheck.connectionError?.toJSON(),
      });
      const err = new Error(WS_CONNECTION_ERROR.HUB_NOT_CONNECTED);
      return next(err);
    }

    next();
  });

  io.on("connection", (socket) => {
    logger.debug("WebSocket connection established", {
      id: socket.id,
    });

    const systemStateCallback =
      services.controlPlane.subscribeToSystemStateUpdates((systemState) => {
        socket.emit(UiClientBoundMessage.SystemState, systemState);
      });

    const activeCallCountCallback =
      services.controlPlane.subscribeToActiveCallCountUpdates(
        (activeCallCount) => {
          socket.emit(UiClientBoundMessage.ActiveCallCountChanged, {
            activeCallCount,
          });
        },
      );

    const appConfigCallback = services.controlPlane.subscribeToAppConfigUpdates(
      (configSnapshot: ConfigSnapshot) => {
        // Convert ConfigSnapshot to SerializedAppConfig
        const yaml = stringify(configSnapshot.config);
        socket.emit(UiClientBoundMessage.AppConfig, {
          yaml,
          version: configSnapshot.version,
          lastModified: configSnapshot.lastModified,
        });
      },
    );

    const identityCallback = services.identityService.subscribe((identity) => {
      socket.emit(UiClientBoundMessage.IdentityChanged, {
        identity: toClientIdentity(identity),
      });
    });

    services.connections.addSession(
      new UIConnection({
        socket,
        systemStateCallback,
        activeCallCountCallback,
        appConfigCallback,
        identityCallback,
      }),
    );
    logger.debug("UI sessions updated", {
      totalSessions: services.connections.size(),
      allSessionIds: services.connections.getSessionIds(),
    });

    socket.on("disconnect", () => {
      services.connections.removeSession(socket.id);
      logger.debug("UI disconnected:", {
        id: socket.id,
        totalSessions: services.connections.size(),
        remainingSessions: services.connections.getSessionIds(),
      });
    });
  });
}
