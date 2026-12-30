import { loggableError } from "@aigw/core/logging";
import { Clock, systemClock } from "@aigw/core/time";
import {
  OAuthClientInformationFull,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/server";
import { StaticOAuthProvider as StaticOAuthProviderConfig } from "@mcpx/shared-model";
import { DateTime, Duration, Interval } from "luxon";
import { randomUUID } from "node:crypto";
import { Logger } from "winston";
import z from "zod/v4";
import { env } from "../env.js";
import {
  ExtraAuthorizationParams,
  McpxOAuthProviderI,
  OAuthProviderType,
} from "./model.js";
import {
  OAuthTokenStoreI,
  StoredTokens,
} from "../services/oauth-token-store.js";
import { applyExpiryPolicy, withExpiresAt } from "./token-helpers.js";
import { mergeScopes } from "./scopes.js";

export type DeviceFlowPollStatus = "pending" | "complete" | "expired";

const OAUTH_GRANT_TYPE_DEVICE_CODE =
  "urn:ietf:params:oauth:grant-type:device_code" as const;

// RFC 8628 default for a vendor that states no interval.
const DEFAULT_POLLING_INTERVAL = Duration.fromObject({ seconds: 5 });
const TOKEN_REQUEST_TIMEOUT_MS = 10_000;
const POLLING_BUMP_INTERVAL = Duration.fromObject({ seconds: 5 });

const OAUTH_FETCH_HEADERS = {
  "Content-Type": "application/x-www-form-urlencoded",
  Accept: "application/json",
};
type DeviceFlowConfig = Extract<
  StaticOAuthProviderConfig,
  { authMethod: "device_flow" }
>;

const deviceCodeResponseSchema = z.object({
  device_code: z.string(),
  user_code: z.string(),
  verification_uri: z.string(),
  verification_url: z.string().optional(), // GitHub uses this instead
  expires_in: z.number(),
  interval: z.number().optional(),
});

const tokenResponseSchema = z.object({
  access_token: z.string().optional(),
  token_type: z.string().optional(),
  scope: z.string().optional(),
  refresh_token: z.string().optional(),
  expires_in: z.number().optional(),
  error: z.string().optional(),
  error_description: z.string().optional(),
});

/**
 * OAuth provider using Device Flow (RFC 8628)
 * No client secret needed.
 */
export class DeviceFlowOAuthProvider implements McpxOAuthProviderI {
  public type: OAuthProviderType = "device_flow";
  public readonly serverName: string;
  private config: DeviceFlowConfig;
  private callbackPath: string;
  private callbackUrl?: string;
  private clientId: string;
  private _state: string;
  private logger: Logger;
  private tokenStore: OAuthTokenStoreI;
  private tokensReady = false;
  private authorizationUrl: URL | null = null;
  private deviceCode: string | null = null;
  private discoveredScopes: string[] = [];
  private userCode: string | null = null;
  private expiresAt: number | null = null;
  private cachedTokens: StoredTokens | null = null;
  private lastPollTime: number = 0;
  private minPollInterval: number = DEFAULT_POLLING_INTERVAL.toMillis();
  private readonly clock: Clock;
  private readonly tokenRequestTimeoutMs: number;

  constructor(options: {
    serverName: string;
    config: DeviceFlowConfig;
    clientId: string;
    callbackPath?: string;
    callbackUrl?: string;
    logger: Logger;
    tokenStore: OAuthTokenStoreI;
    clock?: Clock;
    tokenRequestTimeoutMs?: number;
  }) {
    this.serverName = options.serverName;
    this.config = options.config;
    this.callbackPath = options.callbackPath || "/oauth/callback";
    this.callbackUrl = options.callbackUrl;
    this._state = randomUUID();
    this.logger = options.logger.child({
      component: "DeviceFlowOAuthProvider",
    });
    this.tokenStore = options.tokenStore;
    this.clientId = options.clientId;
    this.clock = options.clock ?? systemClock;
    this.tokenRequestTimeoutMs =
      options.tokenRequestTimeoutMs ?? TOKEN_REQUEST_TIMEOUT_MS;
  }

  get redirectUrl(): string {
    // Device flow doesn't use redirects, but keep for compatibility
    return (
      this.callbackUrl ||
      `${env.OAUTH_CALLBACK_BASE_URL || `http://127.0.0.1:${env.MCPX_PORT}`}${this.callbackPath}`
    );
  }

  get clientMetadata(): OAuthClientMetadata {
    const scope = mergeScopes(this.config.scopes, this.discoveredScopes);
    return {
      redirect_uris: [this.redirectUrl],
      token_endpoint_auth_method: "none", // Device flow doesn't use client secret
      grant_types: [OAUTH_GRANT_TYPE_DEVICE_CODE, "refresh_token"],
      response_types: ["device_code"],
      client_name: `mcpx-${this.serverName}`,
      client_uri: "https://github.com/lunar-private/mcpx",
      scope,
    };
  }

  setDiscoveredScopes(scopes: string[]): void {
    this.discoveredScopes = scopes;
  }

  // Browser authorization parameters do not apply to RFC 8628 device flow.
  setExtraAuthorizationParams(_params: ExtraAuthorizationParams): void {}

  state(): string {
    return this._state;
  }

  async clientInformation(): Promise<OAuthClientInformationFull | undefined> {
    // For device flow, we only need client_id, no secret
    return {
      client_id: this.clientId,
      client_secret: "", // Empty string for compatibility
      ...this.clientMetadata,
    };
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    const stored = withExpiresAt(tokens);
    await this.tokenStore.saveTokens(this.serverName, stored);
    this.cachedTokens = stored;
    this.logger.debug("Tokens saved", { serverName: this.serverName });
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    if (this.cachedTokens) {
      const fromCache = applyExpiryPolicy({
        stored: this.cachedTokens,
        serverName: this.serverName,
        logger: this.logger,
      });
      if (!fromCache) this.cachedTokens = null;
      return fromCache;
    }

    try {
      const stored = await this.tokenStore.loadTokens(this.serverName);
      if (!stored) return undefined;
      const result = applyExpiryPolicy({
        stored,
        serverName: this.serverName,
        logger: this.logger,
      });
      if (result) this.cachedTokens = result;
      return result;
    } catch (error) {
      if (error instanceof Error && Reflect.get(error, "code") === "ENOENT") {
        return undefined;
      }
      throw error;
    }
  }

  private async requestDeviceCode(): Promise<void> {
    const params = new URLSearchParams({
      client_id: this.clientId,
      scope: this.config.scopes.join(" "),
    });

    try {
      const response = await globalThis.fetch(
        this.config.endpoints.deviceAuthorizationUrl,
        {
          method: "POST",
          headers: OAUTH_FETCH_HEADERS,
          body: params.toString(),
        },
      );

      if (!response.ok) {
        const error = await response.text();
        throw new Error(`Device authorization failed: ${error}`);
      }

      const data: unknown = await response.json();
      const parsed = deviceCodeResponseSchema.safeParse(data);
      if (!parsed.success) {
        throw new Error(
          `Invalid device code response: ${parsed.error.message}`,
        );
      }

      this.deviceCode = parsed.data.device_code;
      this.userCode = parsed.data.user_code;
      this.expiresAt = this.nowMs() + parsed.data.expires_in * 1000;
      // A new code is a new sign-in: nothing from an earlier one applies.
      this.tokensReady = false;
      this.lastPollTime = 0;
      this.minPollInterval =
        parsed.data.interval !== undefined
          ? parsed.data.interval * 1000
          : DEFAULT_POLLING_INTERVAL.toMillis();

      // Store verification URL (GitHub uses verification_url, others use verification_uri)
      const verificationUrl =
        parsed.data.verification_url || parsed.data.verification_uri;
      if (verificationUrl) {
        this.authorizationUrl = new URL(verificationUrl);
      } else {
        this.authorizationUrl = new URL(
          this.config.endpoints.userVerificationUrl,
        );
      }

      this.logger.info("Device code obtained", {
        serverName: this.serverName,
        userCode: this.userCode,
        expiresIn: parsed.data.expires_in,
      });
    } catch (error) {
      this.logger.error("Failed to request device code", { error });
      throw error;
    }
  }

  private logUserCode(): void {
    if (!this.userCode || !this.authorizationUrl) {
      throw new Error("Device code not available");
    }

    const minutesUntilExpiration = this.minutesUntilExpiration();

    this.logger.info(
      `Device-Flow authorization required, visit ${this.authorizationUrl.toString()} and enter code: ${this.userCode}.${
        minutesUntilExpiration
          ? ` Code expires in ${Math.round(minutesUntilExpiration)} minutes.`
          : ""
      }`,
    );
  }

  private minutesUntilExpiration(): number | undefined {
    if (!this.expiresAt) return undefined;
    return Interval.fromDateTimes(
      DateTime.now(),
      DateTime.fromMillis(this.expiresAt),
    )
      .toDuration()
      .as("minutes");
  }

  /**
   * One check with the vendor. Sends a token request only when the vendor's
   * interval has passed, and reports the result of that request.
   */
  async poll(): Promise<DeviceFlowPollStatus> {
    if (this.tokensReady) {
      return "complete";
    }

    if (this.isExpired()) {
      this.logger.error("Device code expired", { serverName: this.serverName });
      return "expired";
    }

    if (this.msUntilNextPoll() > 0) {
      return "pending";
    }

    // Set before the request, so a concurrent poll does not send another one.
    this.lastPollTime = this.nowMs();
    await this.pollForToken().catch((error) => {
      this.logger.debug("Poll attempt failed", { error: loggableError(error) });
    });

    return this.tokensReady ? "complete" : "pending";
  }

  /** How long the vendor's interval still forbids a token request. */
  msUntilNextPoll(): number {
    return Math.max(0, this.lastPollTime + this.minPollInterval - this.nowMs());
  }

  isExpired(): boolean {
    return this.expiresAt !== null && this.nowMs() > this.expiresAt;
  }

  private nowMs(): number {
    return this.clock.now().getTime();
  }

  private async pollForToken(): Promise<void> {
    if (!this.deviceCode) {
      throw new Error("Device code not available");
    }

    const params = new URLSearchParams({
      client_id: this.clientId,
      device_code: this.deviceCode,
      grant_type: OAUTH_GRANT_TYPE_DEVICE_CODE,
    });

    try {
      const response = await globalThis.fetch(this.config.endpoints.tokenUrl, {
        method: "POST",
        headers: OAUTH_FETCH_HEADERS,
        body: params.toString(),
        signal: AbortSignal.timeout(this.tokenRequestTimeoutMs),
      });

      const data: unknown = await response.json();
      const parsed = tokenResponseSchema.safeParse(data);
      if (!parsed.success) {
        throw new Error(`Invalid token response: ${parsed.error.message}`);
      }

      if (parsed.data.error) {
        if (parsed.data.error === "authorization_pending") {
          this.logger.debug("Authorization pending", {
            serverName: this.serverName,
          });
          return;
        } else if (parsed.data.error === "slow_down") {
          // RFC 8628 requires increasing polling interval by 5 seconds
          this.minPollInterval += POLLING_BUMP_INTERVAL.toMillis();
          this.logger.debug("Server requested slower polling", {
            serverName: this.serverName,
            newInterval: this.minPollInterval / 1000,
          });
          return;
        } else {
          throw new Error(
            `Token error: ${parsed.data.error} - ${parsed.data.error_description}`,
          );
        }
      }

      if (parsed.data.access_token) {
        const tokens: OAuthTokens = {
          access_token: parsed.data.access_token,
          token_type: parsed.data.token_type || "Bearer",
          scope: parsed.data.scope,
          refresh_token: parsed.data.refresh_token,
          expires_in: parsed.data.expires_in,
        };

        await this.saveTokens(tokens);
        this.tokensReady = true;

        this.logger.info("Device flow authorization successful", {
          serverName: this.serverName,
        });
      }
    } catch (error) {
      this.logger.error("Failed to poll for token", { error });
      throw error;
    }
  }

  clearAuthorizationUrl(): void {
    // No-op: the URL is the device verification URL
  }

  getAuthorizationUrl(): URL | null {
    return this.authorizationUrl;
  }

  getUserCode(): string | null {
    return this.userCode;
  }

  async redirectToAuthorization(): Promise<void> {
    // Device flow doesn't redirect, it shows instructions instead
    await this.requestDeviceCode();
    this.logUserCode();
  }

  async saveCodeVerifier(_verifier: string): Promise<void> {
    // Device flow doesn't use PKCE code verifier — no-op for compatibility
  }

  async codeVerifier(): Promise<string> {
    // Device flow doesn't use PKCE code verifier — return empty string for compatibility
    return "";
  }
}

// Sound while DeviceFlowOAuthProvider is the only provider with type "device_flow".
export function isDeviceFlowProvider(
  provider: McpxOAuthProviderI,
): provider is DeviceFlowOAuthProvider {
  return provider.type === "device_flow";
}
