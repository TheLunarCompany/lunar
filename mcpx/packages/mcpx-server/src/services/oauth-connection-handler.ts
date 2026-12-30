import { makeError, readProp } from "@aigw/core/data";
import { loggableError } from "@aigw/core/logging";
import { Clock, systemClock, withTimeout } from "@aigw/core/time";
import {
  auth,
  UnauthorizedError,
  discoverOAuthProtectedResourceMetadata,
  discoverAuthorizationServerMetadata,
  Client,
  SSEClientTransport,
  StreamableHTTPClientTransport,
  InsecureTokenEndpointError,
  OAuthError,
  OAuthErrorCode,
  SdkHttpError,
  SdkErrorCode,
  SseError,
} from "@modelcontextprotocol/client";
import { setTimeout as sleep } from "node:timers/promises";
import { Logger } from "winston";
import { z } from "zod/v4";
import {
  SSETargetServer,
  StreamableHttpTargetServer,
} from "../model/target-servers.js";
import {
  ExtraAuthorizationParams,
  SELECT_ACCOUNT_PROMPT,
  CONSENT_PROMPT,
  McpxOAuthProviderI,
  Prompt,
} from "../oauth-providers/model.js";
import {
  DeviceFlowOAuthProvider,
  isDeviceFlowProvider,
} from "../oauth-providers/device-flow.js";
import { OAuthSessionManagerI } from "../server/oauth-session-manager.js";
import { TokenStoreUnavailableError } from "./oauth-token-store.js";
import {
  ExtendedClientBuilderI,
  ExtendedClientI,
  isRateLimitError,
} from "./client-extension.js";
import { buildClient } from "./target-server-connection-factory.js";
import { RefreshCoalescer } from "./refresh-coalescing-fetch.js";
import {
  clientMetadataDocumentSchema,
  PublishedClientMetadata,
} from "@mcpx/toolkit-core/oauth";
import { env } from "../env.js";
import { OAuthCompletion } from "../model/oauth-callback.js";

// The SDK sets no AbortSignal on its fetches, so without this an unresponsive
// authorization server leaves auth() pending and strands every later attempt on
// the same `flows` entry.
export const OAUTH_FLOW_TIMEOUT_MS = 30_000;
// Device codes typically expire in 15 minutes
const DEVICE_FLOW_TIMEOUT_MS = 15 * 60 * 1000;
// A longer vendor interval is not waited for: a later request checks instead.
const MAX_DEVICE_FLOW_WAIT_MS = 20_000;
// A timer can fire slightly early, which would skip the check it waited for.
const DEVICE_FLOW_WAIT_MARGIN_MS = 50;
const promptMetadataSchema = z.object({
  prompt_values_supported: z.array(z.string()).optional(),
});

// "failed": the user approved, but connecting to the server did not work.
export type DeviceSignInOutcome = "connected" | "pending" | "failed" | "none";

type RemoteTargetServer = SSETargetServer | StreamableHttpTargetServer;
type RemoteTransport = SSEClientTransport | StreamableHTTPClientTransport;

// Origin (scheme + host) to retry when the URL carries a path, else undefined.
// A path-less URL already hits the root well-known, so there's nothing to add.
function originFallback(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return parsed.pathname === "/" ? undefined : parsed.origin;
  } catch {
    return undefined;
  }
}

export interface ClientIdentityLog {
  identity: string;
  clientId: string | null;
  serverSupportsCimd: boolean;
  cimdUnavailable?: string;
}

/**
 * Which client identity the request actually carried, read off the URL rather
 * than inferred: a stored registration short-circuits the SDK, so capability
 * alone can say "cimd" for a flow that sent an older DCR client id. Reports
 * why whenever a server would have taken CIMD and did not get it.
 */
export function describeClientIdentity(params: {
  provider: McpxOAuthProviderI;
  authorizationUrl: URL;
  authMeta: AuthorizationServerMeta | undefined;
}): ClientIdentityLog {
  const { provider, authorizationUrl, authMeta } = params;
  const serverSupportsCimd =
    authMeta?.client_id_metadata_document_supported === true;
  const clientId = authorizationUrl.searchParams.get("client_id");
  const usedCimd = Boolean(clientId) && clientId === provider.clientMetadataUrl;
  return {
    identity: usedCimd ? "cimd" : provider.type,
    clientId,
    serverSupportsCimd,
    ...(serverSupportsCimd && !usedCimd
      ? {
          // Either we could not offer a document, or a stored registration won.
          cimdUnavailable:
            provider.clientMetadataSkipReason?.() ??
            "reusing a stored client registration",
        }
      : {}),
  };
}

/**
 * Represents a pending OAuth flow waiting for authorization code
 */
interface PendingOAuthFlow {
  provider: McpxOAuthProviderI;
  transport: RemoteTransport;
  client: Client;
  targetServer: RemoteTargetServer;
  startedAtMs: number;
  /** For device flows: callback to invoke when a check completes the sign-in */
  onComplete?: (client: ExtendedClientI) => void | Promise<void>;
}

type PendingDeviceFlow = PendingOAuthFlow & {
  provider: DeviceFlowOAuthProvider;
};

function hasDeviceFlowProvider(
  pending: PendingOAuthFlow,
): pending is PendingDeviceFlow {
  return isDeviceFlowProvider(pending.provider);
}

/**
 * Result of initiating an OAuth flow
 */
export interface InitiateOAuthResult {
  authorizationUrl: string;
  state: string;
  userCode?: string;
}

/**
 * What to do with a remote server, given existing auth state.
 *  - connected:   stored tokens worked; use this client.
 *  - needs-auth:  OAuth server, no/expired tokens → start a flow.
 *  - unreachable: OAuth server, valid tokens, no response → retry.
 *  - rate-limited: OAuth server, valid tokens, upstream answered 429.
 *  - token-store-unavailable: auth state unknown until the store recovers.
 *  - not-oauth:   not an OAuth server → a flow can't help.
 */
export type ExistingAuthVerdict =
  | { kind: "connected"; client: ExtendedClientI }
  | { kind: "needs-auth" }
  | { kind: "unreachable" }
  | { kind: "rate-limited" }
  | { kind: "token-store-unavailable"; error: TokenStoreUnavailableError }
  | { kind: "not-oauth" };

/**
 * Outcome of connecting with stored tokens.
 *  - connected:    stored tokens worked; use this client.
 *  - rate-limited: upstream answered 429; tokens kept.
 *  - token-store-unavailable: stored tokens may exist but cannot be read.
 *  - failed:       no stored tokens, or they did not connect.
 */
export type ExistingTokensResult =
  | { kind: "connected"; client: ExtendedClientI }
  | { kind: "rate-limited" }
  | { kind: "token-store-unavailable"; error: TokenStoreUnavailableError }
  | { kind: "failed" };

type ProtectedResourceMeta = Awaited<
  ReturnType<typeof discoverOAuthProtectedResourceMetadata>
>;
type AuthorizationServerMeta = Awaited<
  ReturnType<typeof discoverAuthorizationServerMetadata>
>;

// Broken out so tests can stub SDK network calls without module mocking.
export interface OAuthDiscovery {
  discoverOAuthProtectedResourceMetadata: typeof discoverOAuthProtectedResourceMetadata;
  discoverAuthorizationServerMetadata: typeof discoverAuthorizationServerMetadata;
  fetchClientMetadataDocument?: (
    url: string,
  ) => Promise<PublishedClientMetadata | undefined>;
  auth?: typeof auth;
  flowTimeoutMs?: number;
}

/** Fetches the CIMD document. Undefined on any failure → treat as no CIMD. */
async function fetchClientMetadataDocument(
  url: string,
): Promise<PublishedClientMetadata | undefined> {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(env.OAUTH_DISCOVERY_TIMEOUT_MILLIS),
  }).catch(() => undefined);
  if (!response?.ok) return undefined;

  const body: unknown = await response.json().catch((): unknown => undefined);
  const parsed = clientMetadataDocumentSchema.safeParse(body);
  return parsed.success ? parsed.data : undefined;
}

const DEFAULT_DISCOVERY: OAuthDiscovery = {
  discoverOAuthProtectedResourceMetadata,
  discoverAuthorizationServerMetadata,
  fetchClientMetadataDocument,
  auth,
};

/**
 * Handles OAuth authentication flows for target server connections
 */
export class OAuthConnectionHandler {
  // Store pending OAuth flows by server name for two-phase completion
  private pendingFlows: Map<string, PendingOAuthFlow> = new Map();
  private discovery: OAuthDiscovery;
  private authorize: typeof auth;
  private flowTimeoutMs: number;
  // In-progress initiation per server, reused by concurrent or repeat callers
  // (e.g. reopening after closing the tab) until the flow completes or is cancelled.
  private flows: Map<string, Promise<InitiateOAuthResult>> = new Map();
  // Kept across reconnects so every transport of a server shares one coalescer.
  private refreshCoalescers: Map<string, RefreshCoalescer> = new Map();
  // Running check per server, shared by concurrent requests.
  private deviceSignInChecks: Map<string, Promise<DeviceSignInOutcome>> =
    new Map();

  constructor(
    private oauthSessionManager: OAuthSessionManagerI,
    private extendedClientBuilder: ExtendedClientBuilderI,
    private logger: Logger,
    discovery: OAuthDiscovery = DEFAULT_DISCOVERY,
    private clock: Clock = systemClock,
  ) {
    this.logger = logger.child({ component: "OAuthConnectionHandler" });
    this.discovery = discovery;
    this.authorize = discovery.auth ?? auth;
    this.flowTimeoutMs = discovery.flowTimeoutMs ?? OAUTH_FLOW_TIMEOUT_MS;
  }

  // True if the server advertises RFC 9728 or RFC 8414 OAuth metadata.
  async probeOAuthSupport(serverUrl: string): Promise<boolean> {
    const { resourceMeta, authMeta } =
      await this.discoverOAuthMetadata(serverUrl);
    return Boolean(resourceMeta) || Boolean(authMeta);
  }

  // Chains auth-server URL from protected-resource metadata when present,
  // per RFC 8414. Both calls are non-fatal.
  private async discoverOAuthMetadata(serverUrl: string): Promise<{
    resourceMeta?: ProtectedResourceMeta;
    authMeta?: AuthorizationServerMeta;
  }> {
    const resourceMeta = await this.discoverOrLog(
      "Protected-resource",
      () => this.discovery.discoverOAuthProtectedResourceMetadata(serverUrl),
      { serverUrl },
    );
    // An RFC 9728 auth-server URL is authoritative. Otherwise the MCP URL's path
    // (e.g. /v1/sse) is a transport endpoint, not an issuer, so also try the bare
    // origin — the well-known URL the SDK skips for path URLs (e.g. Atlassian).
    const candidates = resourceMeta?.authorization_servers?.length
      ? [resourceMeta.authorization_servers[0]]
      : [serverUrl, originFallback(serverUrl)];
    const authMeta = await this.firstAuthMeta(candidates);
    return { resourceMeta, authMeta };
  }

  // First candidate that advertises auth-server metadata; probes are non-fatal.
  private async firstAuthMeta(
    candidates: (string | undefined)[],
  ): Promise<AuthorizationServerMeta | undefined> {
    for (const authServerUrl of candidates) {
      if (!authServerUrl) continue;
      const authMeta = await this.discoverOrLog(
        "Authorization-server",
        () => this.discovery.discoverAuthorizationServerMetadata(authServerUrl),
        { authServerUrl },
      );
      if (authMeta) return authMeta;
    }
    return undefined;
  }

  // Runs a discovery call; on failure logs and resolves to undefined.
  private discoverOrLog<T>(
    what: string,
    call: () => Promise<T>,
    context: Record<string, unknown>,
  ): Promise<T | undefined> {
    return call().catch((error) => {
      this.logger.debug(`${what} metadata discovery failed`, {
        ...context,
        error: loggableError(error),
      });
      return undefined;
    });
  }

  // Returns the connected client on success, or why it could not connect.
  // No-op for servers with no in-session provider and no persisted tokens, so
  // callers can use isOAuthServer afterward to tell "never authed" from
  // "tokens expired". Rehydrates the provider on restart when disk has tokens.
  // On 401: stored tokens are deleted (invalid). On other errors: preserved
  // for the watchdog to retry.
  async safeTryWithExistingTokens(
    targetServer: RemoteTargetServer,
  ): Promise<ExistingTokensResult> {
    const targetServerTypeStr =
      targetServer.type === "sse" ? "SSE" : "StreamableHTTP";

    let authProvider = this.oauthSessionManager.getExistingOAuthProvider(
      targetServer.name,
    );
    if (!authProvider) {
      try {
        if (
          !(await this.oauthSessionManager.hasPersistedOAuthTokens(
            targetServer.name,
          ))
        ) {
          return { kind: "failed" };
        }
      } catch (error) {
        if (error instanceof TokenStoreUnavailableError) {
          return { kind: "token-store-unavailable", error };
        }
        this.logger.warn("Could not read persisted tokens, treating as none", {
          name: targetServer.name,
          error: loggableError(error),
        });
        return { kind: "failed" };
      }
      authProvider = this.oauthSessionManager.getOrCreateOAuthProvider({
        serverName: targetServer.name,
        serverUrl: targetServer.url,
        catalogItemId: targetServer.catalogItemId,
      });
    }

    // Check if we already have valid tokens
    let existingTokens: Awaited<ReturnType<typeof authProvider.tokens>>;
    try {
      existingTokens = await authProvider.tokens();
    } catch (error) {
      if (error instanceof TokenStoreUnavailableError) {
        return { kind: "token-store-unavailable", error };
      }
      this.logger.warn("Failed to read tokens", {
        name: targetServer.name,
        error: loggableError(error),
      });
      return { kind: "failed" };
    }
    if (!existingTokens) {
      return { kind: "failed" };
    }
    this.logger.info("Found existing tokens, attempting to use them", {
      name: targetServer.name,
    });

    // Create transport with existing auth provider
    const transport = this.buildTransport(targetServer, authProvider);

    // Try to use the existing tokens
    try {
      // If successful, create and return the client
      const client = buildClient(targetServer.name);
      await client.connect(transport);

      const extendedClient = await this.extendedClientBuilder.build({
        name: targetServer.name,
        originalClient: client,
      });

      this.logger.info(
        `${targetServerTypeStr} Client connected with existing OAuth tokens`,
        {
          name: targetServer.name,
          url: targetServer.url,
        },
      );
      return { kind: "connected", client: extendedClient };
    } catch (error) {
      if (error instanceof TokenStoreUnavailableError) {
        return { kind: "token-store-unavailable", error };
      }
      if (error instanceof InsecureTokenEndpointError) {
        this.logger.error("Server uses non HTTPS token endpoint", {
          name: targetServer.name,
          tokenEndpoint: error.tokenEndpoint,
          error: loggableError(error),
        });
        return { kind: "failed" };
      }
      if (isAuthenticationError(error) || isInvalidGrantError(error)) {
        // Tokens permanently rejected (401 or invalid_grant on refresh).
        // Delete them so resolveExistingAuth routes to pending-auth (re-auth)
        // instead of looping forever on "Server unreachable".
        this.logger.info(
          "Existing tokens rejected (401 or invalid_grant), clearing tokens",
          { name: targetServer.name, error: loggableError(error) },
        );
        await this.deleteOAuthTokensForServer(targetServer.name);
      } else if (isRateLimitError(error)) {
        this.logger.info("Server rate limited existing tokens, preserving", {
          name: targetServer.name,
          error: loggableError(error),
        });
        return { kind: "rate-limited" };
      } else {
        // Network / transport error — tokens may still be valid once the server is back.
        this.logger.info(
          "Server unreachable with existing tokens, preserving for retry",
          {
            name: targetServer.name,
            error: loggableError(error),
          },
        );
      }
      return { kind: "failed" };
    }
  }

  /**
   * Phase 1: Initiate OAuth flow, get authorization URL, return immediately.
   * The server stays in pending-auth state until completeOAuth() is called.
   * This enables non-blocking OAuth flows for both UI and external orchestration.
   *
   * For device flows, an optional `onComplete` callback can be provided.
   * It is invoked by the checkDeviceSignIn() call that finds the device
   * authorized.
   */
  async initiateOAuth(
    targetServer: RemoteTargetServer,
    options?: {
      callbackUrl?: string;
      /** pending-auth re-auth: clear stale tokens/client_info for fresh DCR. */
      resetStaleTokens?: boolean;
      /** Callback invoked when a check completes the device flow */
      onComplete?: (client: ExtendedClientI) => void | Promise<void>;
    },
  ): Promise<InitiateOAuthResult> {
    // Reuse a live flow instead of opening another tab. If it expired
    // (getOAuthFlow returns undefined) or the in-flight attempt failed, discard
    // and start fresh so a dead URL can never block a new login.
    const existing = this.flows.get(targetServer.name);
    if (existing) {
      const result = await existing.catch(() => null);
      // Another caller already replaced this flow: use the new one.
      if (this.flows.get(targetServer.name) !== existing) {
        return this.initiateOAuth(targetServer, options);
      }
      const activeFlow = result
        ? this.oauthSessionManager.getOAuthFlow(result.state)
        : undefined;
      const pending = this.pendingDeviceFlow(targetServer.name);
      const timedOut = pending && this.isDeviceFlowTimedOut(pending);
      if (result && activeFlow && !timedOut) {
        this.logger.debug("Reusing existing OAuth flow", {
          name: targetServer.name,
        });
        return result;
      }
      this.cleanupPendingFlow(targetServer.name);
    }

    const flow = withTimeout(
      this.startOAuthFlow(targetServer, options),
      this.flowTimeoutMs,
      `OAuth initiation for "${targetServer.name}"`,
    );
    this.flows.set(targetServer.name, flow);
    // Drop it on failure so a later attempt starts fresh. On success it stays
    // until the flow completes or is cancelled.
    flow.catch(() => {
      if (this.flows.get(targetServer.name) === flow) {
        this.flows.delete(targetServer.name);
      }
    });
    return flow;
  }

  private async startOAuthFlow(
    targetServer: RemoteTargetServer,
    options?: {
      callbackUrl?: string;
      resetStaleTokens?: boolean;
      onComplete?: (client: ExtendedClientI) => void | Promise<void>;
    },
  ): Promise<InitiateOAuthResult> {
    const { callbackUrl, onComplete, resetStaleTokens } = options ?? {};

    if (resetStaleTokens) {
      // Re-auth of a pending-auth server: clear stored tokens and the DCR client
      // registration so we re-register with a fresh client_id. NOT redundant with
      // the 401-delete in safeTryWithExistingTokens. The token-expiry path reaches
      // pending-auth via a local expiry check with no server round-trip, so no 401
      // fires, and a server-side-stale registration would otherwise be reused and
      // rejected (invalid_client), looping forever. Removing this reintroduces that.
      await this.deleteOAuthTokensForServer(targetServer.name);
    } else {
      // Close any prior flow's transport before replacing the entry.
      this.cleanupPendingFlow(targetServer.name);
    }

    const authProvider = this.oauthSessionManager.getOrCreateOAuthProvider({
      serverName: targetServer.name,
      serverUrl: targetServer.url,
      callbackUrl,
      catalogItemId: targetServer.catalogItemId,
    });

    const state = authProvider.state();
    this.oauthSessionManager.startOAuthFlow({
      serverName: targetServer.name,
      serverUrl: targetServer.url,
      state,
    });

    this.logger.info("Initiating OAuth flow", {
      name: targetServer.name,
      callbackUrl,
    });

    // Apply metadata-driven scope and authorization request defaults before the
    // SDK builds the browser authorization URL.
    const authMeta = await this.applyDiscoveredScopes(
      targetServer.url,
      authProvider,
    );
    await this.settleClientIdentity(authProvider, authMeta);

    // Create transport with auth provider - this will trigger OAuth flow
    const transport = this.buildTransport(targetServer, authProvider);

    // Drive the authorization request directly instead of waiting for the
    // transport to receive a 401. Servers that allow unauthenticated connects
    // never challenge, so the transport-triggered auth would never fire.
    // auth() returns "REDIRECT" on the line after it calls
    // redirectToAuthorization(), and our providers record the URL inside that
    // call, so the URL is available as soon as this resolves.
    const result = await this.authorize(authProvider, {
      serverUrl: targetServer.url,
    }).catch((e: unknown) => {
      this.logger.error("Failed to obtain authorization URL", {
        name: targetServer.name,
        url: targetServer.url,
        // Rejected outright by servers enforcing a redirect_uri allowlist.
        redirectUrl: authProvider.redirectUrl,
        // Settle reason — failure path never reaches logClientIdentity.
        cimdUnavailable: authProvider.clientMetadataSkipReason?.(),
        error: loggableError(e),
      });
      // Cause first: this reaches a toast that shows a limited number of lines,
      // so anything ahead of it pushes the actionable part out of view. The
      // server name and URL are already on the log line above.
      throw new Error(makeError(e).message, { cause: e });
    });

    const authorizationUrl = authProvider.getAuthorizationUrl();
    if (!authorizationUrl) {
      // "AUTHORIZED" means tokens were issued with no user step, so there is
      // nothing to visit. Happens on re-auth of a connected server whose
      // refresh token is still good.
      this.logger.warn("OAuth flow produced no authorization URL", {
        name: targetServer.name,
        result,
        cimdUnavailable: authProvider.clientMetadataSkipReason?.(),
      });
      throw new Error(
        result === "AUTHORIZED"
          ? `"${targetServer.name}" authorized without user interaction. Reconnect with the stored tokens instead.`
          : `No authorization URL was produced for "${targetServer.name}".`,
      );
    }

    this.logClientIdentity(authProvider, authorizationUrl, authMeta);

    // Store for later completion
    const client = buildClient(targetServer.name);
    this.pendingFlows.set(targetServer.name, {
      provider: authProvider,
      transport,
      client,
      targetServer,
      startedAtMs: this.clock.now().getTime(),
      onComplete,
    });

    this.logger.debug("OAuth flow initiated, waiting for authorization", {
      name: targetServer.name,
      state,
    });

    return {
      authorizationUrl: authorizationUrl.toString(),
      state,
      userCode:
        authProvider.type === "device_flow"
          ? (authProvider.getUserCode() ?? undefined)
          : undefined,
    };
  }

  /**
   * Phase 2: Complete OAuth flow with authorization code.
   * Called when the authorization code is received (via callback or external system).
   *
   * On error, the pending flow is cleaned up and the error is rethrown.
   * The caller (UpstreamHandler) is responsible for updating server state on failure.
   */
  async completeOAuth(props: {
    serverName: string;
    completion: OAuthCompletion;
  }): Promise<ExtendedClientI> {
    const { serverName, completion } = props;
    const pending = this.pendingFlows.get(serverName);
    if (!pending) {
      throw new Error(`No pending OAuth flow for server: ${serverName}`);
    }

    const { provider, transport, client, targetServer } = pending;

    this.logger.debug("Completing OAuth flow", { serverName });

    try {
      if (completion.kind === "device-flow") {
        // Handle device flow differently - tokens are already obtained
        if (provider.type !== "device_flow") {
          throw new Error(
            `OAuth completion ${completion.kind} does not match provider ${provider.type}`,
          );
        }
        this.logger.info("Device flow completed, using saved tokens", {
          name: serverName,
        });

        const freshTransport = this.buildTransport(targetServer, provider);

        await client.connect(freshTransport);
      } else {
        const { iss, code } = completion.authorizationParams;
        provider.clearAuthorizationUrl();

        // Standard OAuth authorization code flow - exchange code for tokens
        // TODO(AIGW-825): implement saveDiscoveryState()/discoveryState() on the OAuth
        // providers, stored next to the code verifier (SEP-2352 callback-leg binding).
        // Until then the SDK skips that check and warns on every completed login.
        await transport.finishAuth(code, iss);
        const postAuthTransport = this.buildTransport(targetServer, provider);

        await client.connect(postAuthTransport);
      }

      const extendedClient = await this.extendedClientBuilder.build({
        name: serverName,
        originalClient: client,
      });

      this.logger.info("OAuth flow completed successfully", {
        name: serverName,
        url: targetServer.url,
      });

      return extendedClient;
    } finally {
      // Live connection runs on the post-auth transport, close the pre-auth one.
      this.cleanupPendingFlow(serverName);
    }
  }

  // Every OAuth transport is built here, so no SDK refresh can bypass the coalescer.
  private buildTransport(
    targetServer: RemoteTargetServer,
    authProvider: McpxOAuthProviderI,
  ): RemoteTransport {
    const coalescer =
      this.refreshCoalescers.get(targetServer.name) ??
      new RefreshCoalescer(targetServer.name, this.logger);
    this.refreshCoalescers.set(targetServer.name, coalescer);
    const options = { authProvider, fetch: coalescer.wrap() };
    return targetServer.type === "sse"
      ? new SSEClientTransport(new URL(targetServer.url), options)
      : new StreamableHTTPClientTransport(new URL(targetServer.url), options);
  }

  // Drop the flow entry, clear the provider's pending URL,
  // and close the transport that was started without awaiting.
  private cleanupPendingFlow(serverName: string): void {
    this.flows.delete(serverName);
    const pending = this.pendingFlows.get(serverName);
    if (!pending) return;
    this.pendingFlows.delete(serverName);
    pending.provider.clearAuthorizationUrl();
    pending.transport.close().catch((e: unknown) => {
      this.logger.debug("Error closing prior OAuth transport", {
        serverName,
        error: loggableError(e),
      });
    });
  }

  /**
   * Cancel a pending OAuth flow (cleanup)
   */
  cancelPendingOAuth(serverName: string): boolean {
    // flows is set before pendingFlows (which is only populated after URL polling),
    // so check both. Otherwise a cancel/delete while the URL is still polling would
    // leave the in-flight flow reusable.
    const existed =
      this.flows.has(serverName) || this.pendingFlows.has(serverName);
    if (existed) {
      this.cleanupPendingFlow(serverName);
      this.logger.info("Cancelled pending OAuth flow", { serverName });
    }
    return existed;
  }

  /**
   * Applies metadata-driven authorization settings. Request `openid` alongside
   * `offline_access` when both are advertised; Google additionally
   * requires `access_type=offline` and interactive consent.
   * Discovery remains non-fatal and the flow continues without defaults.
   */
  private async applyDiscoveredScopes(
    serverUrl: string,
    provider: McpxOAuthProviderI,
  ): Promise<AuthorizationServerMeta | undefined> {
    const { authMeta } = await this.discoverOAuthMetadata(serverUrl);
    if (authMeta?.scopes_supported?.includes("offline_access")) {
      const scopes = authMeta.scopes_supported.includes("openid")
        ? ["openid", "offline_access"]
        : ["offline_access"];
      provider.setDiscoveredScopes(scopes);
      this.logger.debug("Requested discovered OAuth scopes", {
        serverUrl,
        provider: provider.serverName,
        scopes,
      });
    }

    const extraParams: ExtraAuthorizationParams = {};
    // The SDK strips prompt_values_supported from OIDC-only discovery metadata.
    const promptMetadata = promptMetadataSchema.safeParse(authMeta);
    const prompts: Prompt[] = [];
    if (authMeta?.issuer === "https://accounts.google.com") {
      extraParams.access_type = "offline";
      prompts.push(CONSENT_PROMPT);
      this.logger.debug(
        "Requested access_type=offline and prompt=consent for Google authorization",
        {
          serverUrl,
          provider: provider.serverName,
        },
      );
    }
    if (
      promptMetadata.success &&
      promptMetadata.data.prompt_values_supported?.includes(CONSENT_PROMPT)
    ) {
      extraParams.consentSupported = true;
    }
    // Missing or malformed metadata does not establish account-selection support.
    if (
      promptMetadata.success &&
      promptMetadata.data.prompt_values_supported?.includes(
        SELECT_ACCOUNT_PROMPT,
      )
    ) {
      prompts.push(SELECT_ACCOUNT_PROMPT);
    }
    if (prompts.length > 0) extraParams.prompt = prompts;
    provider.setExtraAuthorizationParams(extraParams);

    return authMeta;
  }

  /** Settles CIMD before auth(); fetches only when the AS advertises support. */
  private async settleClientIdentity(
    provider: McpxOAuthProviderI,
    authMeta: AuthorizationServerMeta | undefined,
  ): Promise<void> {
    if (!provider.applyPublishedDocument) return;

    // Don't settle: undefined would look like a failed fetch.
    if (authMeta?.client_id_metadata_document_supported !== true) return;

    // No URL → let the provider record its own gate reason (no fetch).
    const url = provider.expectedClientMetadataUrl;
    if (!url) {
      provider.applyPublishedDocument(undefined);
      return;
    }

    const fetchDocument =
      this.discovery.fetchClientMetadataDocument ?? fetchClientMetadataDocument;
    provider.applyPublishedDocument(await fetchDocument(url));
  }

  private logClientIdentity(
    provider: McpxOAuthProviderI,
    authorizationUrl: URL,
    authMeta: AuthorizationServerMeta | undefined,
  ): void {
    this.logger.info("Resolved OAuth client identity", {
      serverName: provider.serverName,
      ...describeClientIdentity({ provider, authorizationUrl, authMeta }),
    });
  }

  /**
   * Deletes stored OAuth tokens for a server and removes it from the provider cache.
   * Also cancels any pending OAuth flow for the server.
   */
  async deleteOAuthTokensForServer(serverName: string): Promise<void> {
    this.cancelPendingOAuth(serverName);
    this.refreshCoalescers.delete(serverName);
    await this.oauthSessionManager.deleteOAuthTokensForServer(serverName);
    this.logger.info("Deleted OAuth tokens for server", { serverName });
  }

  /**
   * Servers whose device sign-in waits for the user. A running check counts,
   * since it may still be connecting the server.
   */
  pendingDeviceSignIns(): string[] {
    const waiting = Array.from(this.pendingFlows.keys()).filter(
      (serverName) => this.pendingDeviceFlow(serverName) !== undefined,
    );
    return Array.from(new Set([...waiting, ...this.deviceSignInChecks.keys()]));
  }

  /**
   * Checks a pending device sign-in with the vendor and connects the server if
   * the user approved it. Never rejects. With `waitForInterval`, the answer
   * reflects anything the user did before the call. "none" means no sign-in is
   * waiting.
   */
  async checkDeviceSignIn(props: {
    serverName: string;
    waitForInterval: boolean;
  }): Promise<DeviceSignInOutcome> {
    const { serverName, waitForInterval } = props;
    let earlier: DeviceSignInOutcome | undefined;
    if (waitForInterval) {
      // A running check may have asked before the user approved.
      earlier = await this.deviceSignInChecks.get(serverName);
      const waitMs =
        this.pendingDeviceFlow(serverName)?.provider.msUntilNextPoll() ?? 0;
      if (waitMs > 0 && waitMs <= MAX_DEVICE_FLOW_WAIT_MS) {
        await sleep(waitMs + DEVICE_FLOW_WAIT_MARGIN_MS);
      }
    }

    const running = this.deviceSignInChecks.get(serverName);
    if (running) return running;
    if (!this.pendingDeviceFlow(serverName)) return earlier ?? "none";
    const check = this.runDeviceSignInCheck(serverName)
      .catch((error): DeviceSignInOutcome => {
        this.logger.error("Failed to complete device sign-in", {
          serverName,
          error: loggableError(error),
        });
        // A failed connect drops the flow, a failed vendor request keeps it.
        return this.pendingDeviceFlow(serverName) ? "pending" : "failed";
      })
      .finally(() => this.deviceSignInChecks.delete(serverName));
    this.deviceSignInChecks.set(serverName, check);
    return check;
  }

  private async runDeviceSignInCheck(
    serverName: string,
  ): Promise<DeviceSignInOutcome> {
    const pending = this.pendingDeviceFlow(serverName);
    if (!pending) return "none";
    if (this.isDeviceFlowTimedOut(pending)) {
      this.logger.warn("Device sign-in timed out", { serverName });
      this.cancelPendingOAuth(serverName);
      return "none";
    }

    const status = await pending.provider.poll();
    // The sign-in may have been cancelled or replaced while the vendor answered.
    if (this.pendingFlows.get(serverName) !== pending) return "none";
    if (status !== "complete") return "pending";

    const extendedClient = await this.completeOAuth({
      serverName,
      completion: { kind: "device-flow" },
    });
    await pending.onComplete?.(extendedClient);
    return "connected";
  }

  private pendingDeviceFlow(serverName: string): PendingDeviceFlow | undefined {
    const pending = this.pendingFlows.get(serverName);
    return pending && hasDeviceFlowProvider(pending) ? pending : undefined;
  }

  private isDeviceFlowTimedOut(pending: PendingDeviceFlow): boolean {
    const ageMs = this.clock.now().getTime() - pending.startedAtMs;
    return ageMs > DEVICE_FLOW_TIMEOUT_MS || pending.provider.isExpired();
  }

  /**
   * Returns true if the server has an OAuth provider registered
   * (i.e., it has been through OAuth at some point in this session).
   */
  isOAuthServer(serverName: string): boolean {
    return this.oauthSessionManager.hasOAuthProvider(serverName);
  }

  // True when static OAuth is configured for the server's host. Unlike
  // isOAuthServer, this reads config, so it answers before any provider exists.
  hasStaticOAuthForUrl(serverUrl: string): boolean {
    return this.oauthSessionManager.hasStaticOAuthForUrl(serverUrl);
  }

  // True when static OAuth is configured for the server's catalog item. Unlike
  // isOAuthServer, this reads the catalog manager state, so it answers before any provider exists.
  hasCatalogItemOAuth(catalogItemId: string): boolean {
    return this.oauthSessionManager.hasCatalogItemOAuth(catalogItemId);
  }

  /**
   * Returns true if the server's stored token is expired or missing.
   * Reads the stored token only: no upstream call, no refresh.
   */
  async isTokenExpiredForServer(
    targetServer: RemoteTargetServer,
  ): Promise<boolean> {
    const provider = this.oauthSessionManager.getExistingOAuthProvider(
      targetServer.name,
    );
    if (!provider) return false;
    try {
      const tokens = await provider.tokens();
      return tokens === undefined;
    } catch (error) {
      this.logger.warn("Failed to read tokens, not treating as expired", {
        name: targetServer.name,
        error: loggableError(error),
      });
      return false;
    }
  }

  // Classifies how to connect a server given existing auth state. Tries stored
  // tokens, then classifies the failure. Caller applies the verdict.
  async resolveExistingAuth(
    targetServer: RemoteTargetServer,
  ): Promise<ExistingAuthVerdict> {
    const existing = await this.safeTryWithExistingTokens(targetServer);
    // Connected, rate-limited and an unavailable store are verdicts already;
    // only a failed token attempt needs further OAuth classification.
    if (existing.kind !== "failed") return existing;

    // OAuth server if we have a context or it advertises metadata. Probe is a
    // network call, so skip it when we already have context (short-circuit).
    const hasOAuthContext = this.isOAuthServer(targetServer.name);
    const isOAuthServer =
      hasOAuthContext || (await this.probeOAuthSupport(targetServer.url));
    if (!isOAuthServer) {
      return { kind: "not-oauth" };
    }

    // Valid tokens but no response → unreachable, not auth. Gated on context
    // since isTokenExpiredForServer reports false without one.
    if (
      hasOAuthContext &&
      !(await this.isTokenExpiredForServer(targetServer))
    ) {
      return { kind: "unreachable" };
    }

    return { kind: "needs-auth" };
  }

  /**
   * Lookup server name by OAuth state parameter
   */
  getServerNameByState(state: string): string | null {
    const flow = this.oauthSessionManager.getOAuthFlow(state);
    return flow?.serverName ?? null;
  }

  /**
   * Cleanup OAuth flow tracking by state
   */
  completeOAuthFlowCleanup(state: string): void {
    this.oauthSessionManager.completeOAuthFlow(state);
  }
}

/**
 * Checks if an error indicates OAuth authentication is required
 */
// True for an OAuth invalid_grant: a refresh token the server has permanently
// rejected. Retrying never succeeds — the server must be re-authenticated.
// Checked structurally too, since the error may cross duplicate SDK copies.
export function isInvalidGrantError(error: unknown): boolean {
  return (
    error instanceof OAuthError && error.code === OAuthErrorCode.InvalidGrant
  );
}

export function isAuthenticationError(error: unknown): boolean {
  if (
    error instanceof UnauthorizedError ||
    (error instanceof SdkHttpError &&
      error.code === SdkErrorCode.ClientHttpAuthentication) ||
    (error instanceof SseError && error.code === 401) ||
    (error instanceof SdkHttpError && error.status === 401)
  ) {
    return true;
  }
  // Legacy SSE POST 401 with no auth provider: the SDK throws a plain Error
  const message = readProp(error, "message");
  return (
    typeof message === "string" &&
    (message.includes("401") || message.includes("Unauthorized"))
  );
}
