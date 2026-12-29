import express from "express";
import type { SessionsManager } from "../services/sessions.js";

// Read lazily: `sessions` is only available once the services are initialized.
type ShutdownState = { sessions: Pick<SessionsManager, "isAcceptingSessions"> };

// Once shutting down, tell clients to drop their keep-alive connection after this response.
export function buildConnectionCloseMiddleware(
  state: ShutdownState,
): express.RequestHandler {
  return (_req, res, next) => {
    if (!state.sessions.isAcceptingSessions()) {
      res.setHeader("Connection", "close");
    }
    next();
  };
}

// Readiness and liveness probe: 503 while shutting down so no new traffic is routed here.
export function buildHealthcheckHandler(
  state: ShutdownState,
): express.RequestHandler {
  return (_req, res) => {
    if (!state.sessions.isAcceptingSessions()) {
      res.status(503).send({ status: "SHUTTING_DOWN" });
      return;
    }
    res.send({ status: "OK" });
  };
}
