import {
  auditLogsQuerySchema,
  CatalogMCPServerItem,
  CreateServerFromCatalogRequest,
  createTargetServerRequestSchema,
  createServerFromCatalogRequestSchema,
  initiateServerAuthRequestSchema,
  ListSavedSetupsResponse,
  MessageResponse,
  SaveSetupResponse,
  saveSetupRequestSchema,
  updateTargetServerRequestSchema,
} from "@mcpx/shared-model";
import { makeError } from "@aigw/core/data";
import { loggableError } from "@aigw/core/logging";
import express, { Router } from "express";
import { Logger } from "winston";
import z, { ZodError } from "zod/v4";
import { env } from "../env.js";
import {
  AlreadyExistsError,
  FailedToConnectToTargetServer,
  NotAllowedError,
  NotFoundError,
} from "../errors.js";
import { TargetServer, targetServerSchema } from "../model/target-servers.js";
import { Services } from "../services/services.js";
import { redactEnv } from "../services/redact.js";
import {
  resolveEnvToRuntime,
  MissingRequiredEnvError,
  enforceFixedEnvVars,
} from "../services/env-resolver.js";
import { oauthCallbackQuerySchema } from "../model/oauth-callback.js";

function buildTargetServerRequest(
  server: CatalogMCPServerItem,
  request: CreateServerFromCatalogRequest,
  catalogItemId: string,
): TargetServer {
  const { config } = server;

  if (config.type === "stdio") {
    return {
      type: "stdio",
      name: server.name,
      command: config.command,
      args: config.args,
      env: resolveEnvToRuntime(config.env, request.envValues ?? {}),
      catalogItemId,
    };
  }

  return {
    type: config.type,
    name: server.name,
    url: config.url,
    headers: config.headers,
    catalogItemId,
  };
}

export function buildControlPlaneRouter(
  authGuard: express.RequestHandler,
  services: Services,
  logger: Logger,
): Router {
  const router = Router();

  if (!env.ENABLE_CONTROL_PLANE_REST) {
    logger.debug(
      "Control Plane REST API is disabled. Skipping control plane routes.",
    );
    return router;
  }
  router.get("/system-state", authGuard, async (_req, res) => {
    const response = services.controlPlane.getSystemState();
    res.status(200).json(response);
  });

  router.get("/audit-logs", authGuard, async (req, res) => {
    const parsed = auditLogsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      handleInvalidRequestSchema(req.url, res, parsed.error, req.query, logger);
      return;
    }
    try {
      const events = await services.auditLog.read({
        eventTypes: parsed.data.eventType
          ? new Set(parsed.data.eventType)
          : undefined,
        limit: parsed.data.limit,
      });
      res.status(200).json({ events });
    } catch (e) {
      const error = loggableError(e);
      logger.error("Error reading audit logs", { error });
      res.status(500).json({
        message: "Internal server error",
        error: error.errorMessage,
      });
    }
  });

  router.get("/app-config", authGuard, async (_req, res) => {
    const payload = services.controlPlane.getAppConfig();
    res.status(200).json(payload);
  });

  router.post("/target-server", authGuard, async (req, res) => {
    const parsed = createTargetServerRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      handleInvalidRequestSchema(req.url, res, parsed.error, req.body, logger);
      return;
    }

    const payload = parsed.data;
    try {
      const result = await services.controlPlane.addTargetServer(payload);
      res.status(201).json(result);
    } catch (e: unknown) {
      const error = loggableError(e);
      if (e instanceof NotAllowedError) {
        res.status(403).json({ message: e.message, error });
        return;
      }
      if (e instanceof FailedToConnectToTargetServer) {
        res.status(400).json({
          message: e.message,
          error,
        });
        return;
      }
      if (e instanceof AlreadyExistsError) {
        res
          .status(409)
          .json({ message: "Target server already exists", error });
        return;
      }
      logger.error("Error creating target server", {
        error,
        payload: redactEnv(payload),
      });
      res.status(500).json({
        message: "Internal server error",
        error: error.errorMessage,
      });
    }
  });

  /** Adding a the target server from a catalog item, overriding any fixed env vars with catalog-defined values. */
  router.post(
    "/catalog-item/:id/target-server",
    authGuard,
    async (req, res) => {
      const catalogItemId = req.params["id"];
      if (!catalogItemId) {
        res.status(400).json({ message: "Catalog item ID is required" });
        return;
      }

      const parsed = createServerFromCatalogRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        handleInvalidRequestSchema(
          req.url,
          res,
          parsed.error,
          req.body,
          logger,
        );
        return;
      }

      const catalogItem = services.catalogManager.getById(catalogItemId);
      if (!catalogItem) {
        res.status(404).json({ message: "Catalog item not found" });
        return;
      }

      try {
        const targetServerRequest = buildTargetServerRequest(
          catalogItem.server,
          parsed.data,
          catalogItemId,
        );
        const result =
          await services.controlPlane.addTargetServer(targetServerRequest);
        res.status(201).json(result);
      } catch (e: unknown) {
        if (e instanceof MissingRequiredEnvError) {
          res.status(400).json({
            message: `Missing required environment variables [${e.missingKeys.join(", ")}]`,
            missingKeys: e.missingKeys,
          });
          return;
        }
        const error = loggableError(e);
        if (e instanceof NotAllowedError) {
          res.status(403).json({ message: e.message, error });
          return;
        }
        if (e instanceof FailedToConnectToTargetServer) {
          res.status(400).json({ message: e.message, error });
          return;
        }
        if (e instanceof AlreadyExistsError) {
          res
            .status(409)
            .json({ message: "Target server already exists", error });
          return;
        }
        logger.error("Error creating target server from catalog", {
          error,
          catalogItemId,
        });
        res.status(500).json({
          message: "Internal server error",
          error: error.errorMessage,
        });
      }
    },
  );

  /** Updates the target server from catalog item, overriding any fixed env vars with catalog-defined values. */
  router.patch(
    "/catalog-item/:id/target-server",
    authGuard,
    async (req, res) => {
      const catalogItemId = req.params["id"];
      if (!catalogItemId) {
        res.status(400).json({ message: "Catalog item ID is required" });
        return;
      }

      const parsed = updateTargetServerRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        handleInvalidRequestSchema(
          req.url,
          res,
          parsed.error,
          req.body,
          logger,
        );
        return;
      }

      const catalogItem = services.catalogManager.getById(catalogItemId);
      if (!catalogItem) {
        res.status(404).json({ message: "Catalog item not found" });
        return;
      }
      const requirements =
        catalogItem.server.config.type === "stdio"
          ? catalogItem.server.config.env
          : undefined;

      const normalizedServer =
        parsed.data.type === "stdio"
          ? {
              ...parsed.data,
              name: catalogItem.server.name,
              catalogItemId,
              env: enforceFixedEnvVars(parsed.data.env, requirements),
            }
          : { ...parsed.data, name: catalogItem.server.name, catalogItemId }; // making sure server name and id stays the same

      try {
        const result =
          await services.controlPlane.updateTargetServer(normalizedServer);
        res.status(200).json(result);
      } catch (e) {
        const error = loggableError(e);
        if (e instanceof NotAllowedError) {
          res.status(403).json({ message: e.message, error });
          return;
        }
        if (e instanceof NotFoundError) {
          res.status(404).json({ message: "Target server not found", error });
          return;
        }
        if (e instanceof FailedToConnectToTargetServer) {
          res.status(400).json({ message: e.message, error });
          return;
        }

        logger.error("Error updating catalog target server", {
          error,
          catalogItemId,
        });
        res.status(500).json({
          message: "Internal server error",
          error: error.errorMessage,
        });
      }
    },
  );

  router.patch("/target-server/:name", authGuard, async (req, res) => {
    const parsed = targetServerSchema.safeParse(req.body);
    if (!parsed.success) {
      handleInvalidRequestSchema(req.url, res, parsed.error, req.body, logger);
      return;
    }

    const payload = parsed.data;
    const name = req.params["name"];
    if (!name) {
      res.status(400).json({ message: "Target server name is required" });
      return;
    }
    try {
      const result = await services.controlPlane.updateTargetServer({
        ...payload,
        name,
      });
      res.status(200).json(result);
    } catch (e) {
      if (e instanceof NotAllowedError) {
        res.status(403).json({ message: e.message, error: loggableError(e) });
        return;
      }
      if (e instanceof NotFoundError) {
        logger.error(`Target server ${name} not found`, {
          payload: redactEnv(payload),
        });
        res.status(404).json({
          message: `Target server ${name} not found`,
          error: loggableError(e),
        });
        return;
      }
      const error = loggableError(e);
      logger.error("Error updating target server", {
        error,
        payload: redactEnv(payload),
      });
      res.status(500).json({
        message: "Internal server error",
        error: error.errorMessage,
      });
      return;
    }
  });

  router.delete("/target-server/:name", authGuard, async (req, res) => {
    const name = req.params["name"];
    if (!name) {
      res.status(400).json({ message: "Target server name is required" });
      return;
    }
    try {
      await services.controlPlane.removeTargetServer(name);
      res.status(200).json({ message: "Target server removed successfully" });
    } catch (e) {
      if (e instanceof NotFoundError) {
        logger.error(`Target server ${name} not found for removal`, { name });
        res.status(404).json({
          message: `Target server ${name} not found`,
          error: loggableError(e),
        });
        return;
      }
      const error = loggableError(e);
      logger.error("Error removing target server", { error, name });
      res.status(500).json({
        message: "Internal server error",
        error: error.errorMessage,
      });
    }
  });

  // In deprecation, use PUT config/target-server/:name/activate
  router.put("/target-server/:name/activate", authGuard, async (req, res) => {
    const name = req.params["name"];
    if (!name) {
      res.status(400).json({ message: "Target server name is required" });
      return;
    }
    try {
      await services.controlPlane.config.activateTargetServer(name);
      logger.info("Activated target server", { name });
      res.status(200).json({ message: "Target server activated successfully" });
    } catch (e) {
      const error = loggableError(e);
      logger.error("Error activating target server", { error, name });
      res.status(500).json(error);
    }
  });

  // In deprecation, use PUT config/target-server/:name/deactivate
  router.put("/target-server/:name/deactivate", authGuard, async (req, res) => {
    const name = req.params["name"];
    if (!name) {
      res.status(400).json({ message: "Target server name is required" });
      return;
    }
    try {
      await services.controlPlane.config.deactivateTargetServer(name);
      logger.info("Deactivated target server", { name });
      res
        .status(200)
        .json({ message: "Target server deactivated successfully" });
    } catch (e) {
      const error = loggableError(e);
      logger.error("Error deactivating target server", { error, name });
      res.status(500).json(error);
    }
  });

  // In deprecation, use GET config/target-servers/attributes
  router.get("/target-servers/attributes", authGuard, async (_req, res) => {
    try {
      const targetServerAttributes =
        services.controlPlane.config.getTargetServerAttributes();
      res.status(200).json({ targetServerAttributes });
    } catch (e) {
      const error = loggableError(e);
      logger.error("Error fetching target server attributes", { error });
      res.status(500).json(error);
    }
  });

  // Saved setups endpoints
  router.post("/saved-setups", authGuard, async (req, res) => {
    const parsed = saveSetupRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      handleInvalidRequestSchema(req.url, res, parsed.error, req.body, logger);
      return;
    }

    const { description } = parsed.data;
    const currentSetup = services.setupManager.getCurrentSetup();
    const result = await services.hubService.savedSetups.saveSetup({
      ...currentSetup,
      description,
    });

    if (!result.success) {
      logger.error("Failed to save setup", { error: result.error });
      res.status(500).json({ message: result.error });
      return;
    }

    res.status(201).json(result satisfies SaveSetupResponse);
  });

  router.get("/saved-setups", authGuard, async (_req, res) => {
    const result = await services.hubService.savedSetups.listSavedSetups();
    if (!result.success) {
      logger.error("Failed to list saved setups", { error: result.error });
      res.status(500).json({ message: result.error });
      return;
    }
    res
      .status(200)
      .json({ setups: result.setups } satisfies ListSavedSetupsResponse);
  });

  router.delete("/saved-setups/:id", authGuard, async (req, res) => {
    const savedSetupId = req.params["id"];
    if (!savedSetupId) {
      res.status(400).json({ message: "Saved setup ID is required" });
      return;
    }

    const result =
      await services.hubService.savedSetups.deleteSavedSetup(savedSetupId);

    if (!result.success) {
      const status = result.errorCode === "not_found" ? 404 : 500;
      logger.error("Failed to delete saved setup", {
        savedSetupId,
        error: result.error,
      });
      res.status(status).json({ message: result.error });
      return;
    }

    res.status(200).json({
      message: "Saved setup deleted successfully",
    } satisfies MessageResponse);
  });

  router.put("/saved-setups/:id", authGuard, async (req, res) => {
    const savedSetupId = req.params["id"];
    if (!savedSetupId) {
      res.status(400).json({ message: "Saved setup ID is required" });
      return;
    }

    const currentSetup = services.setupManager.getCurrentSetup();
    const result = await services.hubService.savedSetups.updateSavedSetup({
      savedSetupId,
      ...currentSetup,
    });

    if (!result.success) {
      const status = result.errorCode === "not_found" ? 404 : 500;
      logger.error("Failed to update saved setup", {
        savedSetupId,
        error: result.error,
      });
      res.status(status).json({ message: result.error });
      return;
    }

    res.status(200).json({
      message: "Saved setup updated successfully",
    } satisfies MessageResponse);
  });

  router.post("/saved-setups/:id/restore", authGuard, async (req, res) => {
    const savedSetupId = req.params["id"];
    if (!savedSetupId) {
      res.status(400).json({ message: "Saved setup ID is required" });
      return;
    }

    // Get the saved setup from the list
    const listResult = await services.hubService.savedSetups.listSavedSetups();
    if (!listResult.success) {
      logger.error("Failed to list saved setups for restore", {
        savedSetupId,
        error: listResult.error,
      });
      res.status(500).json({ message: listResult.error });
      return;
    }
    const savedSetup = listResult.setups.find((s) => s.id === savedSetupId);
    if (!savedSetup) {
      res.status(404).json({ message: "Saved setup not found" });
      return;
    }

    // Apply the saved setup locally (this triggers setup-changed to Hub)
    try {
      await services.setupManager.applySetup({
        setupId: savedSetupId,
        targetServers: savedSetup.targetServers,
        config: savedSetup.config,
      });
      res.status(200).json({
        message: "Setup restored successfully",
      } satisfies MessageResponse);
    } catch (e) {
      const error = loggableError(e);
      logger.error("Failed to restore saved setup", { savedSetupId, error });
      res.status(500).json({
        message: "Failed to restore setup",
        error: error.errorMessage,
      });
    }
  });

  router.post("/setup/reset", authGuard, async (_req, res) => {
    try {
      await services.setupManager.resetSetup();
      // Should be already reflected by resetting SetupManager,
      // but ensure system state is cleared too for edge cases of leftover state
      services.systemStateTracker.resetTargetServers();
      res.status(200).json({
        message: "Setup reset successfully",
      } satisfies MessageResponse);
    } catch (e) {
      const error = loggableError(e);
      logger.error("Failed to reset setup", { error });
      res.status(500).json({
        message: "Failed to reset setup",
        error: error.errorMessage,
      });
    }
  });

  router.post("/auth/check/:name", authGuard, (req, res) => {
    const name = req.params["name"];
    if (!name) {
      res.status(400).json({ message: "Target server name is required" });
      return;
    }
    // Not awaited: a slow vendor must not hold the request. A later poll of
    // the state shows the result.
    void services.upstreamHandler.checkPendingSignIn(name);
    res.status(204).end();
  });

  router.post("/auth/check-expiry", authGuard, (_req, res) => {
    // Not awaited: a slow Hub must not hold the request. A later poll of the
    // state shows the result.
    void services.upstreamHandler.markExpiredServersPendingAuth();
    res.status(204).end();
  });

  router.post("/auth/initiate/:name", authGuard, async (req, res) => {
    const name = req.params["name"];
    if (!name) {
      res.status(400).json({ message: "Target server name is required" });
      return;
    }

    const parsedBody = initiateServerAuthRequestSchema.safeParse(req.body);
    const callbackUrl = parsedBody.data?.callbackUrl
      ? parsedBody.data.callbackUrl
      : undefined;

    try {
      // Try to reuse existing OAuth tokens first
      try {
        await services.upstreamHandler.reuseOAuthByName(name);
        res.status(200).json({
          msg: "Successfully reused OAuth tokens for target server",
          targetServerName: name,
          authorizationUrl: null,
          userCode: null,
        });
        return;
      } catch (_e) {
        logger.info("Could not reuse OAuth tokens, will initiate new flow", {
          targetServerName: name,
        });
      }

      // Initiate new OAuth flow
      const result = await services.upstreamHandler.initiateOAuthForServer({
        targetServerName: name,
        callbackUrl,
      });

      res.status(202).json({
        msg: "Successfully initiated OAuth flow for target server",
        targetServerName: name,
        authorizationUrl: result.authorizationUrl,
        userCode: result.userCode ?? null,
      });
    } catch (e) {
      const error = makeError(e);
      logger.error("Failed to initiate OAuth flow", {
        targetServerName: name,
        error: loggableError(error),
      });
      // `message` is what the UI renders, so it is the cause alone. Callers
      // already know the action failed, and no stack goes in the body.
      res.status(500).json({
        message: error.message,
        error: error.message,
      });
    }
  });

  // Auth callback endpoint - redirects to OAuth callback
  router.get(
    "/auth/callback",
    (req: express.Request, res: express.Response) => {
      const parseResult = oauthCallbackQuerySchema.safeParse(req.query);
      if (!parseResult.success) {
        logger.error("Auth callback failed to parse query", {
          errors: z.treeifyError(parseResult.error),
        });
        res.status(400).send("Invalid query parameters");
        return;
      }
      const { kind: _kind, ...callbackParams } = parseResult.data;
      // Redirect to the OAuth callback endpoint with the same query parameters
      const queryParams = new URLSearchParams(
        Object.entries(callbackParams).flatMap(
          ([key, value]): [string, string][] => (value ? [[key, value]] : []),
        ),
      );

      const redirectUrl = `/oauth/callback?${queryParams.toString()}`;
      res.redirect(redirectUrl);
    },
  );

  return router;
}

function handleInvalidRequestSchema(
  name: string,
  res: express.Response,
  error: ZodError,
  payload: unknown,
  logger: Logger,
): void {
  const treeifiedError = z.treeifyError(error);

  logger.error(`Invalid schema in ${name} request`, {
    payload,
    error: treeifiedError,
  });
  res.status(400).json({
    message: "Invalid request schema",
    error: treeifiedError,
  });
}
