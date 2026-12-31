import { withAsyncPolling } from "@aigw/core/time";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import {
  McpServer,
  OAuthClientInformationFull,
  OAuthTokens,
  OAuthErrorCode,
  OAuthMetadata,
  OAuthProtectedResourceMetadata,
} from "@modelcontextprotocol/server";
import express from "express";
import { createServer, STATUS_CODES } from "http";
import { AddressInfo } from "net";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { z } from "zod";
import { createRequestHold, RequestHold } from "./request-hold.js";
import { MCPX_BASE_URL, TestHarness } from "./utils.js";

export interface RefreshCounts {
  ok: number;
  reused: number;
  unknown: number;
  failed: number;
}

export interface McpFault {
  status: number;
  retryAfterSeconds?: number;
}

// Device sign-in (RFC 8628) as the vendor sees it.
export interface MockDeviceSignIn {
  endpoints: {
    deviceAuthorizationUrl: string;
    tokenUrl: string;
    userVerificationUrl: string;
  };
  // What the user does on the vendor's page.
  enterCode: (userCode: string) => void;
  // When each token request for a device code arrived.
  tokenRequestTimesMs: number[];
}

export interface MockOAuthServers {
  deviceSignIn: MockDeviceSignIn;
  // The MCP server MCPX connects to, guarded by tokens from the authorization server.
  resourceServerUrl: string;
  // What the authorization server answered to each refresh grant.
  refreshes: RefreshCounts;
  // The next token request gets a load-balancer style 503, then service resumes.
  failNextTokenRequest: () => void;
  setMcpFault: (fault: McpFault) => void;
  clearMcpFault: () => void;
  // Holds the next authenticated MCP request with this JSON-RPC method. A fault
  // set while it is held applies when it is released.
  holdNextMcpRequest: (method: string) => RequestHold;
  getMcpFault: () => McpFault | undefined;
  mcpRequests: { count: number };
  // Every HTTP request to either server, authenticated or not.
  httpRequests: { count: number };
  stop: () => Promise<void>;
}

function deleteFamily<T extends { family: string }>(props: {
  tokens: Map<string, T>;
  family: string;
}): void {
  const { tokens, family } = props;
  Array.from(tokens.entries())
    .filter(([, entry]) => entry.family === family)
    .forEach(([token]) => tokens.delete(token));
}

const registrationRequestSchema = z.object({
  redirect_uris: z.array(z.string()),
});

const authorizeQuerySchema = z.object({
  client_id: z.string(),
  redirect_uri: z.string(),
  code_challenge: z.string(),
  code_challenge_method: z.literal("S256"),
  state: z.string().optional(),
  prompt: z.string().optional(),
});

const tokenRequestSchema = z.discriminatedUnion("grant_type", [
  z.object({
    grant_type: z.literal("authorization_code"),
    client_id: z.string(),
    client_secret: z.string().optional(),
    code: z.string(),
    code_verifier: z.string(),
  }),
  z.object({
    grant_type: z.literal("refresh_token"),
    client_id: z.string(),
    client_secret: z.string().optional(),
    refresh_token: z.string(),
  }),
]);

function s256(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

// OAuth authorization server (AS) and the MCP resource server (RS) it protects, in one process for convenience.
// rotate: the AS issues a new refresh token per refresh with reuse detection (auth-bff, Okta, Auth0); otherwise one token forever (Google).
// staticClients: pre-registered clients, as for admin-set static OAuth; others register through DCR.
export async function startMockOAuthServers(props: {
  rotate: boolean;
  accessTokenTtlMs: number;
  issueRefreshTokens?: boolean;
  staticClients?: OAuthClientInformationFull[];
  scopesSupported?: string[];
  rejectAuthorization?: "prompt" | "always";
  authorizationError?: "invalid_request" | "access_denied";
  port?: number;
  deviceIntervalSeconds?: number;
}): Promise<MockOAuthServers> {
  const {
    rotate,
    accessTokenTtlMs,
    issueRefreshTokens = true,
    staticClients = [],
  } = props;
  const refreshes: RefreshCounts = { ok: 0, reused: 0, unknown: 0, failed: 0 };
  const failures = { pending: 0 };
  const mcpFault: { current?: McpFault } = {};
  const mcpRequests = { count: 0 };
  const httpRequests = { count: 0 };
  const mcpHolds = new Map<string, (() => Promise<void>)[]>();
  const clients = new Map<string, OAuthClientInformationFull>(
    staticClients.map((client) => [client.client_id, client]),
  );
  const codeChallenges = new Map<string, string>();
  const accessTokens = new Map<
    string,
    { family: string; expiresAtMs: number }
  >();
  const refreshTokens = new Map<string, { family: string; used: boolean }>();

  const issue = (props: {
    family: string;
    keepRefreshToken?: string;
  }): OAuthTokens => {
    const { family, keepRefreshToken } = props;
    const accessToken = randomBytes(16).toString("hex");
    accessTokens.set(accessToken, {
      family,
      expiresAtMs: Date.now() + accessTokenTtlMs,
    });
    const tokens: OAuthTokens = {
      access_token: accessToken,
      token_type: "bearer",
      expires_in: accessTokenTtlMs / 1000,
    };
    if (!issueRefreshTokens) return tokens;
    const refreshToken = keepRefreshToken ?? randomBytes(16).toString("hex");
    refreshTokens.set(refreshToken, { family, used: false });
    return { ...tokens, refresh_token: refreshToken };
  };

  const revokeFamily = (family: string): void => {
    deleteFamily({ tokens: refreshTokens, family });
    deleteFamily({ tokens: accessTokens, family });
  };

  const app = express();
  app.use((_req, _res, next) => {
    httpRequests.count += 1;
    next();
  });
  const httpServer = createServer(app);
  await new Promise<void>((resolve) =>
    httpServer.listen(props.port ?? 0, resolve),
  );
  const { port } = httpServer.address() as AddressInfo;
  const baseUrl = `http://localhost:${port}`;
  const resourceServerUrl = `${baseUrl}/mcp`;
  const protectedResourceMetadataUrl = `${baseUrl}/.well-known/oauth-protected-resource/mcp`;

  const authorizationServerMetadata: OAuthMetadata = {
    issuer: baseUrl,
    authorization_endpoint: `${baseUrl}/authorize`,
    token_endpoint: `${baseUrl}/token`,
    registration_endpoint: `${baseUrl}/register`,
    scopes_supported: props.scopesSupported,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["client_secret_post", "none"],
    code_challenge_methods_supported: ["S256"],
    authorization_response_iss_parameter_supported: true,
  };
  const protectedResourceMetadata: OAuthProtectedResourceMetadata = {
    resource: resourceServerUrl,
    authorization_servers: [baseUrl],
    scopes_supported: props.scopesSupported,
  };

  app.get("/.well-known/oauth-authorization-server", (_req, res) => {
    res.json(authorizationServerMetadata);
  });
  app.get("/.well-known/oauth-protected-resource/mcp", (_req, res) => {
    res.json(protectedResourceMetadata);
  });

  app.post("/register", express.json(), (req, res) => {
    const parsed = registrationRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: OAuthErrorCode.InvalidClientMetadata });
      return;
    }
    const registered: OAuthClientInformationFull = {
      ...parsed.data,
      client_id: randomUUID(),
      client_id_issued_at: Math.floor(Date.now() / 1000),
    };
    clients.set(registered.client_id, registered);
    res.status(201).json(registered);
  });

  app.get("/authorize", (req, res) => {
    const parsed = authorizeQuerySchema.safeParse(req.query);
    const client = parsed.success
      ? clients.get(parsed.data.client_id)
      : undefined;
    if (
      !parsed.success ||
      !client?.redirect_uris.includes(parsed.data.redirect_uri)
    ) {
      res.status(400).json({ error: OAuthErrorCode.InvalidRequest });
      return;
    }
    const { redirect_uri, code_challenge, state, prompt } = parsed.data;
    const redirect = new URL(redirect_uri);
    redirect.searchParams.set("iss", baseUrl);
    if (state) redirect.searchParams.set("state", state);
    if (
      props.rejectAuthorization === "always" ||
      (props.rejectAuthorization === "prompt" && prompt !== undefined)
    ) {
      redirect.searchParams.set(
        "error",
        props.authorizationError ?? OAuthErrorCode.InvalidRequest,
      );
      redirect.searchParams.set(
        "error_description",
        "unsupported prompt value requested",
      );
      res.redirect(redirect.toString());
      return;
    }
    const code = randomBytes(16).toString("hex");
    codeChallenges.set(code, code_challenge);
    redirect.searchParams.set("code", code);
    res.redirect(redirect.toString());
  });

  const deviceCodes = new Map<
    string,
    { userCode: string; approved: boolean }
  >();
  const tokenRequestTimesMs: number[] = [];
  app.post("/device/code", (_req, res) => {
    const deviceCode = randomUUID();
    const userCode = randomBytes(4).toString("hex").toUpperCase();
    deviceCodes.set(deviceCode, { userCode, approved: false });
    res.json({
      device_code: deviceCode,
      user_code: userCode,
      verification_uri: `${baseUrl}/device`,
      expires_in: 900,
      interval: props.deviceIntervalSeconds,
    });
  });
  app.post(
    "/device/token",
    express.urlencoded({ extended: false }),
    (req, res) => {
      tokenRequestTimesMs.push(Date.now());
      const deviceCode = String(req.body.device_code);
      if (!deviceCodes.get(deviceCode)?.approved) {
        res.json({ error: "authorization_pending" });
        return;
      }
      deviceCodes.delete(deviceCode);
      res.json(issue({ family: randomUUID() }));
    },
  );

  app.post("/token", (_req, res, next) => {
    if (failures.pending === 0) {
      next();
      return;
    }
    failures.pending -= 1;
    refreshes.failed += 1;
    res.status(503).send("Service Unavailable");
  });
  app.post("/token", express.urlencoded({ extended: false }), (req, res) => {
    const parsed = tokenRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: OAuthErrorCode.InvalidRequest });
      return;
    }
    const body = parsed.data;
    const client = clients.get(body.client_id);
    if (
      !client ||
      (client.client_secret !== undefined &&
        client.client_secret !== body.client_secret)
    ) {
      res.status(401).json({ error: OAuthErrorCode.InvalidClient });
      return;
    }

    if (body.grant_type === "authorization_code") {
      const challenge = codeChallenges.get(body.code);
      codeChallenges.delete(body.code);
      if (!challenge || challenge !== s256(body.code_verifier)) {
        res.status(400).json({ error: OAuthErrorCode.InvalidGrant });
        return;
      }
      res.json(issue({ family: randomUUID() }));
      return;
    }

    const entry = refreshTokens.get(body.refresh_token);
    if (!entry) {
      refreshes.unknown += 1;
      res.status(400).json({ error: OAuthErrorCode.InvalidGrant });
      return;
    }
    // Reuse means a stolen token to a rotating AS: the whole family dies.
    if (entry.used) {
      refreshes.reused += 1;
      revokeFamily(entry.family);
      res.status(400).json({ error: OAuthErrorCode.InvalidGrant });
      return;
    }
    refreshes.ok += 1;
    if (!rotate) {
      res.json(
        issue({ family: entry.family, keepRefreshToken: body.refresh_token }),
      );
      return;
    }
    entry.used = true;
    res.json(issue({ family: entry.family }));
  });
  app.all(
    "/mcp",
    express.json(),
    (req, res, next) => {
      const token = req.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
      const entry = token ? accessTokens.get(token) : undefined;
      if (!entry || entry.expiresAtMs <= Date.now()) {
        res.set(
          "WWW-Authenticate",
          `Bearer error="${OAuthErrorCode.InvalidToken}", resource_metadata="${protectedResourceMetadataUrl}"`,
        );
        res.status(401).json({ error: OAuthErrorCode.InvalidToken });
        return;
      }
      next();
    },
    async (req, _res, next) => {
      const method: unknown = req.body?.method;
      if (typeof method === "string") {
        await mcpHolds.get(method)?.shift()?.();
      }
      next();
    },
    (_req, res, next) => {
      mcpRequests.count += 1;
      const fault = mcpFault.current;
      if (!fault) {
        next();
        return;
      }
      if (fault.retryAfterSeconds !== undefined) {
        res.set("Retry-After", String(fault.retryAfterSeconds));
      }
      res.status(fault.status).send(STATUS_CODES[fault.status] ?? "Error");
    },
    async (req, res) => {
      const mcp = new McpServer({ name: "mock-oauth-mcp", version: "1.0.0" });
      mcp.registerTool(
        "whoami",
        { inputSchema: z.object({ n: z.number() }) },
        async ({ n }) => ({ content: [{ type: "text", text: `call ${n}` }] }),
      );
      const transport = new NodeStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });
      res.on("close", () => void transport.close());
      await mcp.connect(transport);
      await transport.handleRequest(req, res, req.body);
    },
  );

  return {
    deviceSignIn: {
      endpoints: {
        deviceAuthorizationUrl: `${baseUrl}/device/code`,
        tokenUrl: `${baseUrl}/device/token`,
        userVerificationUrl: `${baseUrl}/device`,
      },
      enterCode: (userCode) => {
        const entry = Array.from(deviceCodes.values()).find(
          (candidate) => candidate.userCode === userCode,
        );
        if (!entry) throw new Error(`Unknown user code ${userCode}`);
        entry.approved = true;
      },
      tokenRequestTimesMs,
    },
    resourceServerUrl,
    refreshes,
    failNextTokenRequest: () => {
      failures.pending += 1;
    },
    setMcpFault: (fault) => {
      mcpFault.current = fault;
    },
    clearMcpFault: () => {
      mcpFault.current = undefined;
    },
    getMcpFault: () => mcpFault.current,
    holdNextMcpRequest: (method) => {
      const { hold, wait } = createRequestHold();
      mcpHolds.set(method, [...(mcpHolds.get(method) ?? []), wait]);
      return hold;
    },
    mcpRequests,
    httpRequests,
    stop: async () => {
      if (!httpServer.listening) return;
      httpServer.closeAllConnections();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

// The authorization server auto-approves, so its redirect carries the code MCPX's callback would receive.
export async function logIn(props: {
  harness: TestHarness;
  serverName: string;
  callbackUrl?: string;
}): Promise<void> {
  const { harness, serverName, callbackUrl } = props;
  const { upstreamHandler } = harness.services;
  const { authorizationUrl } = await upstreamHandler.initiateOAuthForServer({
    targetServerName: serverName,
    callbackUrl,
  });
  const redirect = await fetch(authorizationUrl, { redirect: "manual" });
  const callback = new URL(redirect.headers.get("location") ?? "");
  const code = callback.searchParams.get("code");
  const state = callback.searchParams.get("state");
  const iss = callback.searchParams.get("iss") ?? undefined;
  if (!code || !state) throw new Error(`No code in ${callback}`);
  await upstreamHandler.completeOAuthByState({
    state,
    authorizationParams: { code, iss },
  });
}

export async function readServerStateType(
  serverName: string,
): Promise<string | undefined> {
  const response = await fetch(`${MCPX_BASE_URL}/system-state`);
  const systemState = await response.json();
  const server = systemState.targetServers.find(
    (s: { name: string }) => s.name === serverName,
  );
  return server?.state?.type;
}

export function waitForConnected(
  serverName: string,
): Promise<string | undefined> {
  return withAsyncPolling({
    maxAttempts: 30,
    sleepTimeMs: 100,
    getValue: () => readServerStateType(serverName),
    found: (state): state is "connected" => state === "connected",
  });
}
