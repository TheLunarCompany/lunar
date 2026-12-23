import { hubNotConnectedResponseSchema } from "@mcpx/shared-model";
import express from "express";
import { AddressInfo } from "node:net";
import { createLogger } from "winston";
import {
  checkHubConnection,
  makeHubConnectionGuard,
} from "./hub-connection-guard.js";
import { HubService, HubConnectionError } from "../services/hub.js";

describe("checkHubConnection", () => {
  const createMockHubService = (
    status: "authenticated" | "unauthenticated",
    connectionError?: HubConnectionError,
  ): HubService =>
    ({
      status: { status, connectionError },
    }) as unknown as HubService;

  describe("when enforceConnection is false", () => {
    it("should allow connection regardless of hub status", () => {
      const hubService = createMockHubService("unauthenticated");

      const result = checkHubConnection(hubService, false);

      expect(result).toEqual({ allowed: true });
    });
  });

  describe("when enforceConnection is true", () => {
    it("should allow connection when hub is authenticated", () => {
      const hubService = createMockHubService("authenticated");

      const result = checkHubConnection(hubService, true);

      expect(result).toEqual({ allowed: true });
    });

    it("should reject connection when hub is unauthenticated", () => {
      const hubService = createMockHubService("unauthenticated");

      const result = checkHubConnection(hubService, true);

      expect(result).toEqual({
        allowed: false,
        status: "unauthenticated",
        connectionError: undefined,
      });
    });

    it("should include connection error when present", () => {
      const connectionError = new HubConnectionError("Hub is unavailable");
      const hubService = createMockHubService(
        "unauthenticated",
        connectionError,
      );

      const result = checkHubConnection(hubService, true);

      expect(result).toEqual({
        allowed: false,
        status: "unauthenticated",
        connectionError,
      });
    });
  });

  describe("makeHubConnectionGuard", () => {
    it("should answer 503 in the shared shape when hub is unauthenticated", async () => {
      const guard = makeHubConnectionGuard(
        createMockHubService("unauthenticated"),
        true,
        createLogger({ silent: true }),
      );
      const app = express();
      app.get("/guarded", guard, (_req, res) => {
        res.sendStatus(200);
      });
      const server = app.listen(0);

      try {
        const { port } = server.address() as AddressInfo;
        const response = await fetch(`http://localhost:${port}/guarded`);

        expect(response.status).toBe(503);
        expect(
          hubNotConnectedResponseSchema.parse(await response.json()).hubStatus,
        ).toBe("unauthenticated");
      } finally {
        server.close();
      }
    });
  });
});
