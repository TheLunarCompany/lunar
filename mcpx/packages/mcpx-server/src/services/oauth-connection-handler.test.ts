import { describe, expect, it } from "@jest/globals";
import { noOpLogger } from "@aigw/core/logging";
import {
  discoverAuthorizationServerMetadata,
  OAuthError,
  OAuthErrorCode,
  SdkErrorCode,
  SdkHttpError,
  SseError,
  UnauthorizedError,
} from "@modelcontextprotocol/client";
import { OAuthTokens, Transport } from "@modelcontextprotocol/server";
import {
  McpxOAuthProviderI,
  OAuthProviderType,
} from "../oauth-providers/model.js";
import { OAuthSessionManagerI } from "../server/oauth-session-manager.js";
import { ExtendedClientBuilderI, ExtendedClientI } from "./client-extension.js";
import {
  describeClientIdentity,
  ExistingTokensResult,
  isAuthenticationError,
  isInvalidGrantError,
  OAuthConnectionHandler,
  OAuthDiscovery,
} from "./oauth-connection-handler.js";
import { PublishedClientMetadata } from "@mcpx/toolkit-core/oauth";
import { StaticOAuthProvider } from "../oauth-providers/static.js";
import { DcrOAuthProvider } from "../oauth-providers/dcr.js";
import {
  OAuthTokenStoreI,
  TokenStoreUnavailableError,
} from "./oauth-token-store.js";

type AuthorizationServerMeta = Awaited<
  ReturnType<typeof discoverAuthorizationServerMetadata>
>;

describe("OAuthConnectionHandler", () => {
  describe(".isAuthenticationError", () => {
    it("should return true for an UnauthorizedError", () => {
      expect(isAuthenticationError(new UnauthorizedError())).toBe(true);
    });

    it("should return true for an SdkHttpError 401", () => {
      const error = new SdkHttpError(
        SdkErrorCode.ClientHttpAuthentication,
        "Server returned 401 after re-authentication",
        { status: 401 },
      );
      expect(isAuthenticationError(error)).toBe(true);
    });

    it("should return true for a 401 from a client with no auth provider", () => {
      const error = new SdkHttpError(
        SdkErrorCode.ClientHttpNotImplemented,
        'Error POSTing to endpoint: {"error":"invalid_token"}',
        { status: 401 },
      );
      expect(isAuthenticationError(error)).toBe(true);
    });

    it("should return true for an SseError 401", () => {
      const error = new SseError(
        401,
        "Unauthorized",
        Object.assign(new Event("error"), {
          code: 401,
          message: "Unauthorized",
        }),
      );
      expect(isAuthenticationError(error)).toBe(true);
    });

    it("should return true for message containing '401'", () => {
      const error = { message: "HTTP 401 Unauthorized" };
      expect(isAuthenticationError(error)).toBe(true);
    });

    it("should return true for message containing 'Unauthorized'", () => {
      const error = { message: "Unauthorized access" };
      expect(isAuthenticationError(error)).toBe(true);
    });

    it("should return false for non-401 errors", () => {
      const error = { status: 500 };
      expect(isAuthenticationError(error)).toBe(false);
    });

    it("should return false for non-object errors", () => {
      expect(isAuthenticationError("string error")).toBe(false);
      expect(isAuthenticationError(null)).toBe(false);
      expect(isAuthenticationError(undefined)).toBe(false);
    });

    it("should return false for objects without auth-related properties", () => {
      const error = { message: "Some other error", code: 500 };
      expect(isAuthenticationError(error)).toBe(false);
    });

    it("should return false for an invalid_grant (handled by isInvalidGrantError)", () => {
      expect(
        isAuthenticationError(
          new OAuthError(OAuthErrorCode.InvalidGrant, "dead token"),
        ),
      ).toBe(false);
    });
  });

  describe(".isInvalidGrantError", () => {
    it("should return true for an InvalidGrantError instance", () => {
      expect(
        isInvalidGrantError(
          new OAuthError(OAuthErrorCode.InvalidGrant, "Invalid refresh token"),
        ),
      ).toBe(true);
    });

    it("should return false for a plain object shaped like an invalid_grant", () => {
      expect(isInvalidGrantError({ error: "invalid_grant" })).toBe(false);
    });

    it("should return false for an OAuthError with another code", () => {
      expect(
        isInvalidGrantError(
          new OAuthError(OAuthErrorCode.InvalidClient, "bad client"),
        ),
      ).toBe(false);
    });

    it("should return false for a 401 / transport error", () => {
      expect(isInvalidGrantError({ status: 401 })).toBe(false);
      expect(isInvalidGrantError({ message: "Server unreachable" })).toBe(
        false,
      );
    });

    it("should return false for non-object errors", () => {
      expect(isInvalidGrantError("invalid_grant string")).toBe(false);
      expect(isInvalidGrantError(null)).toBe(false);
      expect(isInvalidGrantError(undefined)).toBe(false);
    });
  });

  describe("two-phase OAuth flow", () => {
    const TEST_SERVER_NAME = "test-server";
    const TEST_STATE = "test-state-123";
    const TEST_AUTH_URL = new URL(
      "https://auth.example.com/authorize?state=test",
    );
    const TEST_AUTH_CODE = "test-auth-code-456";

    function createMockProvider(
      overrides: Partial<McpxOAuthProviderI> = {},
    ): McpxOAuthProviderI {
      return {
        type: "dcr" as OAuthProviderType,
        serverName: TEST_SERVER_NAME,
        state: () => TEST_STATE,
        completeAuthorization: () => {},
        getAuthorizationCode: () => null,
        getAuthorizationUrl: () => TEST_AUTH_URL,
        getUserCode: () => null,
        redirectUrl: "http://localhost:9523/oauth/callback",
        clientMetadata: {
          redirect_uris: ["http://localhost:9523/oauth/callback"],
        },
        clientInformation: async () => undefined,
        tokens: async () => undefined,
        saveTokens: async (_tokens: OAuthTokens) => {},
        redirectToAuthorization: async (_url: URL) => {},
        saveCodeVerifier: async (_verifier: string) => {},
        codeVerifier: async () => "",
        setDiscoveredScopes: () => {},
        setExtraAuthorizationParams: () => {},
        ...overrides,
      } as McpxOAuthProviderI;
    }

    function createMockSessionManager(
      provider: McpxOAuthProviderI,
    ): OAuthSessionManagerI {
      const flows = new Map<
        string,
        {
          serverName: string;
          serverUrl: string;
          state: string;
          createdAt: Date;
        }
      >();

      return {
        getOrCreateOAuthProvider: () => provider,
        startOAuthFlow: ({ serverName, serverUrl, state }) => {
          flows.set(state, {
            serverName,
            serverUrl,
            state,
            createdAt: new Date(),
          });
        },
        getOAuthFlow: (state) => flows.get(state),
        completeOAuthFlow: (state) => {
          const flow = flows.get(state);
          flows.delete(state);
          return flow;
        },
        deleteOAuthTokensForServer: async (_serverName) => {},
        hasOAuthProvider: (_serverName) => false,
        hasStaticOAuthForUrl: (_serverUrl) => false,
        hasCatalogItemOAuth: (_catalogItemId) => false,
        getExistingOAuthProvider: (_serverName) => undefined,
        hasPersistedOAuthTokens: async () => false,
      };
    }

    function createMockExtendedClientBuilder(): ExtendedClientBuilderI {
      return {
        build: async () =>
          ({
            close: async () => {},
            listTools: async () => ({ tools: [], toolParentNames: {} }),
            callTool: async () => ({ content: [] }),
          }) as unknown as ExtendedClientI,
      };
    }

    describe(".cancelPendingOAuth", () => {
      it("should return false when no pending flow to cancel", () => {
        const provider = createMockProvider();
        const sessionManager = createMockSessionManager(provider);
        const clientBuilder = createMockExtendedClientBuilder();

        const handler = new OAuthConnectionHandler(
          sessionManager,
          clientBuilder,
          noOpLogger,
        );

        expect(handler.cancelPendingOAuth(TEST_SERVER_NAME)).toBe(false);
      });
    });

    describe(".getServerNameByState", () => {
      it("should return null when no flow exists for state", () => {
        const provider = createMockProvider();
        const sessionManager = createMockSessionManager(provider);
        const clientBuilder = createMockExtendedClientBuilder();

        const handler = new OAuthConnectionHandler(
          sessionManager,
          clientBuilder,
          noOpLogger,
        );

        expect(handler.getServerNameByState("unknown-state")).toBeNull();
      });
    });

    describe(".completeOAuth", () => {
      it("should throw when no pending flow exists", async () => {
        const provider = createMockProvider();
        const sessionManager = createMockSessionManager(provider);
        const clientBuilder = createMockExtendedClientBuilder();

        const handler = new OAuthConnectionHandler(
          sessionManager,
          clientBuilder,
          noOpLogger,
        );

        await expect(
          handler.completeOAuth({
            serverName: TEST_SERVER_NAME,
            completion: {
              kind: "authorization-code",
              authorizationParams: { code: TEST_AUTH_CODE },
            },
          }),
        ).rejects.toThrow(
          `No pending OAuth flow for server: ${TEST_SERVER_NAME}`,
        );
      });
    });

    describe(".hasCatalogItemOAuth", () => {
      it("delegates to the session manager and returns true/false accordingly", () => {
        const provider = createMockProvider();
        const sessionManager: OAuthSessionManagerI = {
          ...createMockSessionManager(provider),
          hasCatalogItemOAuth: (id) => id === "item-with-oauth",
        };
        const handler = new OAuthConnectionHandler(
          sessionManager,
          createMockExtendedClientBuilder(),
          noOpLogger,
        );

        expect(handler.hasCatalogItemOAuth("item-with-oauth")).toBe(true);
        expect(handler.hasCatalogItemOAuth("item-without-oauth")).toBe(false);
      });
    });

    describe(".deleteOAuthTokensForServer", () => {
      it("should call session manager deleteOAuthTokensForServer", async () => {
        const provider = createMockProvider();
        let deletedServer: string | undefined;
        const sessionManager: OAuthSessionManagerI = {
          ...createMockSessionManager(provider),
          deleteOAuthTokensForServer: async (serverName: string) => {
            deletedServer = serverName;
          },
        };
        const handler = new OAuthConnectionHandler(
          sessionManager,
          createMockExtendedClientBuilder(),
          noOpLogger,
        );

        await handler.deleteOAuthTokensForServer(TEST_SERVER_NAME);

        expect(deletedServer).toBe(TEST_SERVER_NAME);
      });

      it("should not throw when there is no pending OAuth flow", async () => {
        const provider = createMockProvider();
        const sessionManager = createMockSessionManager(provider);
        const handler = new OAuthConnectionHandler(
          sessionManager,
          createMockExtendedClientBuilder(),
          noOpLogger,
        );

        await expect(
          handler.deleteOAuthTokensForServer(TEST_SERVER_NAME),
        ).resolves.not.toThrow();
      });
    });

    // Note: initiateOAuth is difficult to unit test because it creates real
    // transport instances that attempt network connections. Full integration
    // testing of the two-phase flow is covered by oauth.it.test.ts.
    // The key behaviors (storing pending flows, returning auth URL) are
    // implicitly tested through the IT tests.

    describe(".isTokenExpiredForServer", () => {
      const targetServer = {
        name: TEST_SERVER_NAME,
        type: "streamable-http" as const,
        url: "https://example.com",
      };

      it("returns false when no provider is registered for the server", async () => {
        const provider = createMockProvider();
        const sessionManager: OAuthSessionManagerI = {
          ...createMockSessionManager(provider),
          getExistingOAuthProvider: () => undefined,
        };
        const handler = new OAuthConnectionHandler(
          sessionManager,
          createMockExtendedClientBuilder(),
          noOpLogger,
        );

        expect(await handler.isTokenExpiredForServer(targetServer)).toBe(false);
      });

      it("returns false when provider has valid tokens", async () => {
        const provider = createMockProvider({
          tokens: async () => ({
            access_token: "tok",
            token_type: "bearer",
          }),
        });
        const sessionManager: OAuthSessionManagerI = {
          ...createMockSessionManager(provider),
          getExistingOAuthProvider: () => provider,
        };
        const handler = new OAuthConnectionHandler(
          sessionManager,
          createMockExtendedClientBuilder(),
          noOpLogger,
        );

        expect(await handler.isTokenExpiredForServer(targetServer)).toBe(false);
      });

      it("returns true when provider has no tokens (expired or never saved)", async () => {
        const provider = createMockProvider({
          tokens: async () => undefined,
        });
        const sessionManager: OAuthSessionManagerI = {
          ...createMockSessionManager(provider),
          getExistingOAuthProvider: () => provider,
        };
        const handler = new OAuthConnectionHandler(
          sessionManager,
          createMockExtendedClientBuilder(),
          noOpLogger,
        );

        expect(await handler.isTokenExpiredForServer(targetServer)).toBe(true);
      });
    });

    describe(".probeOAuthSupport", () => {
      const TEST_URL = "https://example.com";

      function buildHandler(discovery: OAuthDiscovery) {
        const provider = createMockProvider();
        const sessionManager = createMockSessionManager(provider);
        return new OAuthConnectionHandler(
          sessionManager,
          createMockExtendedClientBuilder(),
          noOpLogger,
          discovery,
        );
      }

      it("returns true when protected-resource metadata is advertised", async () => {
        const handler = buildHandler({
          discoverOAuthProtectedResourceMetadata: async () =>
            ({
              resource: TEST_URL,
              authorization_servers: ["https://auth.example.com"],
            }) as Awaited<
              ReturnType<
                OAuthDiscovery["discoverOAuthProtectedResourceMetadata"]
              >
            >,
          discoverAuthorizationServerMetadata: async () => undefined,
        });

        expect(await handler.probeOAuthSupport(TEST_URL)).toBe(true);
      });

      it("chains auth-server discovery to the URL named in protected-resource metadata", async () => {
        // RND-483 Bug 2: prior probe called auth-server discovery with the
        // resource URL directly, missing split auth-server setups.
        const calledUrls: string[] = [];
        const handler = buildHandler({
          discoverOAuthProtectedResourceMetadata: async () =>
            ({
              resource: TEST_URL,
              authorization_servers: ["https://auth.example.com"],
            }) as Awaited<
              ReturnType<
                OAuthDiscovery["discoverOAuthProtectedResourceMetadata"]
              >
            >,
          discoverAuthorizationServerMetadata: async (url) => {
            calledUrls.push(url.toString());
            return undefined;
          },
        });

        await handler.probeOAuthSupport(TEST_URL);
        expect(calledUrls).toEqual(["https://auth.example.com"]);
      });

      it("falls back to auth-server metadata when protected-resource discovery throws", async () => {
        const handler = buildHandler({
          discoverOAuthProtectedResourceMetadata: async () => {
            throw new Error("404 Not Found");
          },
          discoverAuthorizationServerMetadata: async () =>
            ({
              issuer: "https://auth.example.com",
              authorization_endpoint: "https://auth.example.com/authorize",
              response_types_supported: ["code"],
            }) as Awaited<
              ReturnType<OAuthDiscovery["discoverAuthorizationServerMetadata"]>
            >,
        });

        expect(await handler.probeOAuthSupport(TEST_URL)).toBe(true);
      });

      it("returns false when both discovery calls throw (non-OAuth server)", async () => {
        const handler = buildHandler({
          discoverOAuthProtectedResourceMetadata: async () => {
            throw new Error("404 Not Found");
          },
          discoverAuthorizationServerMetadata: async () => {
            throw new Error("404 Not Found");
          },
        });

        expect(await handler.probeOAuthSupport(TEST_URL)).toBe(false);
      });

      it("returns false when protected-resource throws and auth-server returns undefined", async () => {
        const handler = buildHandler({
          discoverOAuthProtectedResourceMetadata: async () => {
            throw new Error("404 Not Found");
          },
          discoverAuthorizationServerMetadata: async () => undefined,
        });

        expect(await handler.probeOAuthSupport(TEST_URL)).toBe(false);
      });

      it("falls back to the origin when auth-server metadata lives at the root (e.g. Atlassian)", async () => {
        // No RFC 9728, and RFC 8414 metadata only at the origin root — the one
        // well-known URL the SDK skips for path-bearing server URLs.
        const serverUrl = "https://mcp.atlassian.com/v1/sse";
        const probed: string[] = [];
        const handler = buildHandler({
          discoverOAuthProtectedResourceMetadata: async () => {
            throw new Error("404 Not Found");
          },
          discoverAuthorizationServerMetadata: async (url) => {
            const u = url.toString();
            probed.push(u);
            return u === "https://mcp.atlassian.com"
              ? ({
                  issuer: "https://cf.mcp.atlassian.com",
                  authorization_endpoint:
                    "https://mcp.atlassian.com/v1/authorize",
                  response_types_supported: ["code"],
                } as Awaited<
                  ReturnType<
                    OAuthDiscovery["discoverAuthorizationServerMetadata"]
                  >
                >)
              : undefined;
          },
        });

        expect(await handler.probeOAuthSupport(serverUrl)).toBe(true);
        expect(probed).toEqual([serverUrl, "https://mcp.atlassian.com"]);
      });

      it("probes a path-less server URL only once (no redundant origin retry)", async () => {
        const probed: string[] = [];
        const handler = buildHandler({
          discoverOAuthProtectedResourceMetadata: async () => {
            throw new Error("404 Not Found");
          },
          discoverAuthorizationServerMetadata: async (url) => {
            probed.push(url.toString());
            return undefined;
          },
        });

        expect(await handler.probeOAuthSupport("https://example.com/")).toBe(
          false,
        );
        expect(probed).toEqual(["https://example.com/"]);
      });
    });

    describe(".safeTryWithExistingTokens", () => {
      const remoteServer = {
        name: TEST_SERVER_NAME,
        type: "streamable-http" as const,
        url: "https://example.com",
      };

      it("reports failed and does NOT create a provider when no in-session provider and no persisted tokens exist", async () => {
        // RND-483 Bug 2: prior impl created a DCR provider unconditionally,
        // which made every 401 look like an OAuth handshake.
        const provider = createMockProvider();
        let getOrCreateCalled = false;
        const sessionManager: OAuthSessionManagerI = {
          ...createMockSessionManager(provider),
          getExistingOAuthProvider: () => undefined,
          hasPersistedOAuthTokens: async () => false,
          getOrCreateOAuthProvider: () => {
            getOrCreateCalled = true;
            return provider;
          },
        };
        const handler = new OAuthConnectionHandler(
          sessionManager,
          createMockExtendedClientBuilder(),
          noOpLogger,
        );

        const result = await handler.safeTryWithExistingTokens(remoteServer);
        expect(result).toEqual({ kind: "failed" });
        expect(getOrCreateCalled).toBe(false);
      });

      it("rehydrates a provider from persisted tokens when in-session provider is missing", async () => {
        // Restart case: provider map empty, tokens still on disk.
        const provider = createMockProvider({ tokens: async () => undefined });
        let getOrCreateCalled = false;
        const sessionManager: OAuthSessionManagerI = {
          ...createMockSessionManager(provider),
          getExistingOAuthProvider: () => undefined,
          hasPersistedOAuthTokens: async () => true,
          getOrCreateOAuthProvider: () => {
            getOrCreateCalled = true;
            return provider;
          },
        };
        const handler = new OAuthConnectionHandler(
          sessionManager,
          createMockExtendedClientBuilder(),
          noOpLogger,
        );

        await handler.safeTryWithExistingTokens(remoteServer);
        expect(getOrCreateCalled).toBe(true);
      });

      it("reports an unavailable token store without creating a provider", async () => {
        // RND-483: hasPersistedOAuthTokens is a hub round-trip in enterprise.
        // An unavailable store must preserve uncertainty about stored tokens
        // and leave provider creation to a later successful read.
        const provider = createMockProvider();
        let getOrCreateCalled = false;
        const sessionManager: OAuthSessionManagerI = {
          ...createMockSessionManager(provider),
          getExistingOAuthProvider: () => undefined,
          hasPersistedOAuthTokens: async () => {
            throw new TokenStoreUnavailableError("Hub not connected");
          },
          getOrCreateOAuthProvider: () => {
            getOrCreateCalled = true;
            return provider;
          },
        };
        const handler = new OAuthConnectionHandler(
          sessionManager,
          createMockExtendedClientBuilder(),
          noOpLogger,
        );

        const result = await handler.safeTryWithExistingTokens(remoteServer);
        expect(result).toEqual({
          kind: "token-store-unavailable",
          error: expect.any(TokenStoreUnavailableError),
        });
        expect(getOrCreateCalled).toBe(false);
      });

      describe("when the connect fails with an upstream error", () => {
        function buildHandler(connectError: unknown): {
          handler: OAuthConnectionHandler;
          deletedTokensFor: string[];
        } {
          const provider = createMockProvider({
            tokens: async () =>
              ({ access_token: "t", token_type: "Bearer" }) as OAuthTokens,
          });
          const deletedTokensFor: string[] = [];
          const sessionManager: OAuthSessionManagerI = {
            ...createMockSessionManager(provider),
            getExistingOAuthProvider: () => provider,
            deleteOAuthTokensForServer: async (serverName) => {
              deletedTokensFor.push(serverName);
            },
          };
          const handler = new OAuthConnectionHandler(
            sessionManager,
            createMockExtendedClientBuilder(),
            noOpLogger,
          );
          const failingTransport: Transport = {
            start: async () => {
              throw connectError;
            },
            send: async () => {},
            close: async () => {},
          };
          (
            handler as unknown as { buildTransport: () => Transport }
          ).buildTransport = () => failingTransport;
          return { handler, deletedTokensFor };
        }

        it("reports rate-limited for a 429 and keeps the tokens", async () => {
          const { handler, deletedTokensFor } = buildHandler(
            new SdkHttpError(
              SdkErrorCode.ClientHttpNotImplemented,
              "HTTP 429: Too Many Requests",
              { status: 429 },
            ),
          );

          const result = await handler.safeTryWithExistingTokens(remoteServer);

          expect(result).toEqual({ kind: "rate-limited" });
          expect(deletedTokensFor).toEqual([]);
        });

        it("deletes the tokens for a 401", async () => {
          const { handler, deletedTokensFor } = buildHandler(
            Object.assign(new UnauthorizedError()),
          );

          await handler.safeTryWithExistingTokens(remoteServer);

          expect(deletedTokensFor).toEqual([TEST_SERVER_NAME]);
        });

        it("deletes the tokens for an invalid_grant", async () => {
          const { handler, deletedTokensFor } = buildHandler(
            new OAuthError(OAuthErrorCode.InvalidGrant, "dead refresh token"),
          );

          await handler.safeTryWithExistingTokens(remoteServer);

          expect(deletedTokensFor).toEqual([TEST_SERVER_NAME]);
        });

        it("reports failed and keeps the tokens for any other error", async () => {
          const { handler, deletedTokensFor } = buildHandler(
            new Error("connect ECONNREFUSED"),
          );

          const result = await handler.safeTryWithExistingTokens(remoteServer);

          expect(result).toEqual({ kind: "failed" });
          expect(deletedTokensFor).toEqual([]);
        });
      });
    });

    describe(".resolveExistingAuth", () => {
      const remoteServer = {
        name: TEST_SERVER_NAME,
        type: "streamable-http" as const,
        url: "https://example.com",
      };

      // Stub safeTryWithExistingTokens (its own suite covers it, and it does
      // real transport I/O) to isolate the classification logic. Other signals
      // run for real via the session-manager / discovery mocks.
      function buildHandler(opts: {
        reuseSucceeds?: boolean;
        reuseRateLimited?: boolean;
        hasContext?: boolean;
        tokensValid?: boolean;
        advertisesOAuth?: boolean;
      }): { handler: OAuthConnectionHandler; client: ExtendedClientI } {
        const provider = createMockProvider({
          tokens: async () =>
            opts.tokensValid
              ? ({ access_token: "t", token_type: "Bearer" } as OAuthTokens)
              : undefined,
        });
        const sessionManager: OAuthSessionManagerI = {
          ...createMockSessionManager(provider),
          hasOAuthProvider: () => Boolean(opts.hasContext),
          getExistingOAuthProvider: () =>
            opts.hasContext ? provider : undefined,
        };
        const discovery: OAuthDiscovery = {
          discoverOAuthProtectedResourceMetadata: async () => {
            if (!opts.advertisesOAuth) throw new Error("404 Not Found");
            return {
              resource: remoteServer.url,
              authorization_servers: [],
            } as Awaited<
              ReturnType<
                OAuthDiscovery["discoverOAuthProtectedResourceMetadata"]
              >
            >;
          },
          discoverAuthorizationServerMetadata: async () => undefined,
        };
        const client = { close: async () => {} } as unknown as ExtendedClientI;
        const reuseResult: ExistingTokensResult = opts.reuseSucceeds
          ? { kind: "connected", client }
          : { kind: opts.reuseRateLimited ? "rate-limited" : "failed" };
        class ScriptedReuseHandler extends OAuthConnectionHandler {
          override async safeTryWithExistingTokens(): Promise<ExistingTokensResult> {
            return reuseResult;
          }
        }
        const handler = new ScriptedReuseHandler(
          sessionManager,
          createMockExtendedClientBuilder(),
          noOpLogger,
          discovery,
        );
        return { handler, client };
      }

      it("returns connected when stored tokens reconnect successfully", async () => {
        const { handler, client } = buildHandler({ reuseSucceeds: true });
        const verdict = await handler.resolveExistingAuth(remoteServer);
        expect(verdict).toEqual({ kind: "connected", client });
      });

      it("returns rate-limited when the stored-token connect is rate limited", async () => {
        const { handler } = buildHandler({
          reuseRateLimited: true,
          hasContext: true,
          tokensValid: true,
        });
        const verdict = await handler.resolveExistingAuth(remoteServer);
        expect(verdict).toEqual({ kind: "rate-limited" });
      });

      it("returns not-oauth when reuse fails and the server advertises no OAuth metadata", async () => {
        const { handler } = buildHandler({
          reuseSucceeds: false,
          hasContext: false,
          advertisesOAuth: false,
        });
        const verdict = await handler.resolveExistingAuth(remoteServer);
        expect(verdict.kind).toBe("not-oauth");
      });

      it("returns needs-auth when the server advertises OAuth but has no prior context", async () => {
        const { handler } = buildHandler({
          reuseSucceeds: false,
          hasContext: false,
          advertisesOAuth: true,
        });
        const verdict = await handler.resolveExistingAuth(remoteServer);
        expect(verdict.kind).toBe("needs-auth");
      });

      it("returns unreachable for an OAuth context whose tokens are still valid", async () => {
        const { handler } = buildHandler({
          reuseSucceeds: false,
          hasContext: true,
          tokensValid: true,
        });
        const verdict = await handler.resolveExistingAuth(remoteServer);
        expect(verdict.kind).toBe("unreachable");
      });

      it("returns needs-auth for an OAuth context whose tokens are expired/rejected", async () => {
        const { handler } = buildHandler({
          reuseSucceeds: false,
          hasContext: true,
          tokensValid: false,
        });
        const verdict = await handler.resolveExistingAuth(remoteServer);
        expect(verdict.kind).toBe("needs-auth");
      });

      // Advertises OAuth without requiring real network discovery.
      const oauthDiscovery: OAuthDiscovery = {
        discoverOAuthProtectedResourceMetadata: async () =>
          ({
            resource: remoteServer.url,
            authorization_servers: [],
          }) as Awaited<
            ReturnType<OAuthDiscovery["discoverOAuthProtectedResourceMetadata"]>
          >,
        discoverAuthorizationServerMetadata: async () => undefined,
      };

      it("reports token-store unavailability without polling or creating a provider", async () => {
        // A Hub disconnect while the instance starts makes the persisted-token
        // check throw. Stored tokens may exist, so this must not ask the user
        // to sign in again.
        let checks = 0;
        const sessionManager: OAuthSessionManagerI = {
          ...createMockSessionManager(createMockProvider()),
          getExistingOAuthProvider: () => undefined,
          hasPersistedOAuthTokens: async () => {
            checks++;
            throw new TokenStoreUnavailableError("Hub not connected");
          },
        };
        const handler = new OAuthConnectionHandler(
          sessionManager,
          createMockExtendedClientBuilder(),
          noOpLogger,
          oauthDiscovery,
        );

        const verdict = await handler.resolveExistingAuth(remoteServer);
        expect(verdict.kind).toBe("token-store-unavailable");
        expect(checks).toBe(1);
      });

      it("preserves a token-store failure from an existing provider", async () => {
        const error = new TokenStoreUnavailableError("Hub not connected");
        const provider = createMockProvider({
          tokens: async () => {
            throw error;
          },
        });
        const handler = new OAuthConnectionHandler(
          {
            ...createMockSessionManager(provider),
            getExistingOAuthProvider: () => provider,
          },
          createMockExtendedClientBuilder(),
          noOpLogger,
          oauthDiscovery,
        );

        expect(await handler.resolveExistingAuth(remoteServer)).toEqual({
          kind: "token-store-unavailable",
          error,
        });
      });

      it("treats an answer the token store gave as no tokens, without checking again", async () => {
        // The store was reached but its data can't be used (e.g. an invalid
        // stored payload). Asking to sign in replaces it; checking again would
        // get the same answer.
        let checks = 0;
        const sessionManager: OAuthSessionManagerI = {
          ...createMockSessionManager(createMockProvider()),
          getExistingOAuthProvider: () => undefined,
          hasPersistedOAuthTokens: async () => {
            checks++;
            throw new Error("Invalid tokens payload from hub");
          },
        };
        const handler = new OAuthConnectionHandler(
          sessionManager,
          createMockExtendedClientBuilder(),
          noOpLogger,
          oauthDiscovery,
        );

        const verdict = await handler.resolveExistingAuth(remoteServer);
        expect(verdict.kind).toBe("needs-auth");
        expect(checks).toBe(1);
      });
    });

    describe(".initiateOAuth", () => {
      const remoteServer = {
        name: TEST_SERVER_NAME,
        type: "streamable-http" as const,
        url: "https://example.com/mcp",
      };

      // Discovery is stubbed away so applyDiscoveredScopes makes no network calls.
      function buildHandler(opts: {
        provider: McpxOAuthProviderI;
        auth: NonNullable<OAuthDiscovery["auth"]>;
        flowTimeoutMs?: number;
        authMeta?: AuthorizationServerMeta;
        authDiscoveryError?: Error;
      }): OAuthConnectionHandler {
        return new OAuthConnectionHandler(
          createMockSessionManager(opts.provider),
          createMockExtendedClientBuilder(),
          noOpLogger,
          {
            discoverOAuthProtectedResourceMetadata: async () => {
              throw new Error("404 Not Found");
            },
            discoverAuthorizationServerMetadata: async () => {
              if (opts.authDiscoveryError) throw opts.authDiscoveryError;
              return opts.authMeta;
            },
            auth: opts.auth,
            flowTimeoutMs: opts.flowTimeoutMs,
          },
        );
      }

      function createStaticProvider(): StaticOAuthProvider {
        const tokenStore: OAuthTokenStoreI = {
          loadTokens: async () => undefined,
          saveTokens: async () => {},
          loadCodeVerifier: async () => undefined,
          saveCodeVerifier: async () => {},
          loadClientInfo: async () => undefined,
          saveClientInfo: async () => {},
          deleteAll: async () => {},
        };
        return new StaticOAuthProvider({
          serverName: TEST_SERVER_NAME,
          config: {
            authMethod: "client_credentials",
            scopes: ["openid"],
            tokenAuthMethod: "client_secret_basic",
            credentials: {
              clientId: { type: "literal", value: "client-id" },
              clientSecret: { type: "literal", value: "client-secret" },
            },
          },
          clientId: "client-id",
          clientSecret: "client-secret",
          callbackUrl: "http://localhost:9523/oauth/callback",
          logger: noOpLogger,
          tokenStore,
        });
      }

      const recordAuthorizationUrl: NonNullable<
        OAuthDiscovery["auth"]
      > = async (provider) => {
        await provider.redirectToAuthorization(
          new URL("https://accounts.google.com/o/oauth2/v2/auth"),
        );
        return "REDIRECT";
      };

      const recordSdkConsentAuthorizationUrl: NonNullable<
        OAuthDiscovery["auth"]
      > = async (provider) => {
        await provider.redirectToAuthorization(
          new URL("https://auth.example.com/authorize?prompt=consent"),
        );
        return "REDIRECT";
      };

      it("returns the URL recorded by redirectToAuthorization", async () => {
        const handler = buildHandler({
          provider: createMockProvider(),
          auth: async () => "REDIRECT" as const,
        });

        const result = await handler.initiateOAuth(remoteServer);
        expect(result.authorizationUrl).toBe(TEST_AUTH_URL.toString());
        expect(result.state).toBe(TEST_STATE);
      });

      it.each([
        ["without advertised offline_access", undefined],
        ["with advertised offline_access", ["openid", "offline_access"]],
      ])(
        "requests Google offline access and consent %s",
        async (_case, scopesSupported) => {
          const provider = createStaticProvider();
          const handler = buildHandler({
            provider,
            auth: recordAuthorizationUrl,
            authMeta: {
              issuer: "https://accounts.google.com",
              authorization_endpoint:
                "https://accounts.google.com/o/oauth2/v2/auth",
              response_types_supported: ["code"],
              ...(scopesSupported ? { scopes_supported: scopesSupported } : {}),
            } as AuthorizationServerMeta,
          });

          const result = await handler.initiateOAuth(remoteServer);
          const authorizationUrl = new URL(result.authorizationUrl);

          expect(authorizationUrl.searchParams.get("access_type")).toBe(
            "offline",
          );
          expect(
            authorizationUrl.searchParams.get("prompt")?.split(" "),
          ).toEqual(["consent"]);
          expect(provider.clientMetadata.scope).toBe(
            scopesSupported ? "openid offline_access" : "openid",
          );
        },
      );

      it.each([
        {
          supported: ["select_account", "consent"],
          expected: "consent select_account",
        },
        { supported: ["consent"], expected: "consent" },
        { supported: [], expected: null },
        { supported: undefined, expected: null },
        { supported: "select_account", expected: null },
        { supported: ["select_account", 42], expected: null },
      ])(
        "selects prompt from metadata $supported",
        async ({ supported, expected }) => {
          const handler = buildHandler({
            provider: createStaticProvider(),
            auth: recordSdkConsentAuthorizationUrl,
            authMeta: {
              issuer: "https://auth.example.com",
              authorization_endpoint: "https://auth.example.com/authorize",
              response_types_supported: ["code"],
              token_endpoint: "https://auth.example.com/token",
              scopes_supported: ["openid", "offline_access"],
              prompt_values_supported: supported,
            } as AuthorizationServerMeta,
          });
          const result = await handler.initiateOAuth(remoteServer);
          expect(
            new URL(result.authorizationUrl).searchParams.get("prompt"),
          ).toBe(expected);
        },
      );

      it("does not add consent when the SDK did not request it", async () => {
        const handler = buildHandler({
          provider: createStaticProvider(),
          auth: recordAuthorizationUrl,
          authMeta: {
            issuer: "https://auth.example.com",
            authorization_endpoint: "https://auth.example.com/authorize",
            token_endpoint: "https://auth.example.com/token",
            response_types_supported: ["code"],
            prompt_values_supported: ["consent"],
          } as AuthorizationServerMeta,
        });

        const result = await handler.initiateOAuth(remoteServer);
        expect(
          new URL(result.authorizationUrl).searchParams.has("prompt"),
        ).toBe(false);
      });

      it("combines Google consent with advertised account selection", async () => {
        const handler = buildHandler({
          provider: createStaticProvider(),
          auth: recordAuthorizationUrl,
          authMeta: {
            issuer: "https://accounts.google.com",
            authorization_endpoint:
              "https://accounts.google.com/o/oauth2/v2/auth",
            response_types_supported: ["code"],
            token_endpoint: "https://accounts.google.com/token",
            prompt_values_supported: ["consent", "select_account"],
          } as AuthorizationServerMeta,
        });
        const result = await handler.initiateOAuth(remoteServer);
        expect(
          new URL(result.authorizationUrl).searchParams.get("prompt"),
        ).toBe("consent select_account");
      });

      it("keeps offline_access scope behavior separate for non-Google issuers", async () => {
        const provider = createStaticProvider();
        const handler = buildHandler({
          provider,
          auth: recordAuthorizationUrl,
          authMeta: {
            issuer: "https://auth.example.com",
            authorization_endpoint: "https://auth.example.com/authorize",
            response_types_supported: ["code"],
            scopes_supported: ["openid", "offline_access"],
          } as AuthorizationServerMeta,
        });

        const result = await handler.initiateOAuth(remoteServer);
        const authorizationUrl = new URL(result.authorizationUrl);

        expect(authorizationUrl.searchParams.get("access_type")).toBeNull();
        expect(authorizationUrl.searchParams.get("prompt")).toBeNull();
        expect(provider.clientMetadata.scope).toBe("openid offline_access");
      });

      it.each([
        [["openid", "offline_access", "admin"], "openid offline_access"],
        [["offline_access"], "offline_access"],
        [["openid"], undefined],
      ])(
        "discovers DCR identity and offline scopes from %j",
        async (scopesSupported, expectedScope) => {
          const provider = new DcrOAuthProvider({
            serverName: TEST_SERVER_NAME,
            callbackUrl: "http://localhost:9523/oauth/callback",
            logger: noOpLogger,
            tokenStore: {
              loadTokens: async () => undefined,
              saveTokens: async () => {},
              loadCodeVerifier: async () => undefined,
              saveCodeVerifier: async () => {},
              loadClientInfo: async () => undefined,
              saveClientInfo: async () => {},
              deleteAll: async () => {},
            },
          });
          const handler = buildHandler({
            provider,
            auth: recordAuthorizationUrl,
            authMeta: {
              issuer: "https://mcp.logrocket.com",
              authorization_endpoint:
                "https://mcp.logrocket.com/oauth/authorize",
              response_types_supported: ["code"],
              scopes_supported: scopesSupported,
            } as AuthorizationServerMeta,
          });

          await handler.initiateOAuth(remoteServer);

          expect(provider.clientMetadata.scope).toBe(expectedScope);
        },
      );

      it.each([
        ["missing metadata", undefined],
        ["failed discovery", new Error("discovery unavailable")],
      ])("adds no Google defaults for %s", async (_case, discoveryError) => {
        const provider = createStaticProvider();
        const handler = buildHandler({
          provider,
          auth: recordAuthorizationUrl,
          authDiscoveryError: discoveryError,
        });

        const result = await handler.initiateOAuth(remoteServer);
        const authorizationUrl = new URL(result.authorizationUrl);

        expect(authorizationUrl.searchParams.get("access_type")).toBeNull();
        expect(authorizationUrl.searchParams.get("prompt")).toBeNull();
      });

      it("clears Google defaults when a reused provider discovers a different issuer", async () => {
        const provider = createStaticProvider();
        const googleHandler = buildHandler({
          provider,
          auth: recordAuthorizationUrl,
          authMeta: {
            issuer: "https://accounts.google.com",
            authorization_endpoint:
              "https://accounts.google.com/o/oauth2/v2/auth",
            response_types_supported: ["code"],
          } as AuthorizationServerMeta,
        });
        await googleHandler.initiateOAuth(remoteServer);

        const otherHandler = buildHandler({
          provider,
          auth: recordAuthorizationUrl,
          authMeta: {
            issuer: "https://auth.example.com",
            authorization_endpoint: "https://auth.example.com/authorize",
            response_types_supported: ["code"],
          } as AuthorizationServerMeta,
        });

        const result = await otherHandler.initiateOAuth(remoteServer);
        const authorizationUrl = new URL(result.authorizationUrl);

        expect(authorizationUrl.searchParams.get("access_type")).toBeNull();
        expect(authorizationUrl.searchParams.get("prompt")).toBeNull();
      });

      it("surfaces the auth() failure as the error message", async () => {
        const handler = buildHandler({
          provider: createMockProvider({ getAuthorizationUrl: () => null }),
          auth: async () => {
            throw new Error("Dynamic client registration failed: HTTP 403");
          },
        });

        // Anchored so a prepended prefix fails. An unanchored string or an
        // Error object would not catch that (the latter also compares `cause`).
        await expect(handler.initiateOAuth(remoteServer)).rejects.toThrow(
          /^Dynamic client registration failed: HTTP 403$/,
        );
      });

      it("times out instead of hanging when auth() never settles", async () => {
        const handler = buildHandler({
          provider: createMockProvider({ getAuthorizationUrl: () => null }),
          auth: () => new Promise<never>(() => {}),
          flowTimeoutMs: 20,
        });

        await expect(handler.initiateOAuth(remoteServer)).rejects.toThrow(
          /OAuth initiation for "test-server" timed out after 20ms/,
        );
      });

      it("lets a new attempt through after one timed out", async () => {
        // A retry awaits the cached flow, so the timeout has to clear it.
        let settle = false;
        const handler = buildHandler({
          provider: createMockProvider({
            getAuthorizationUrl: () => (settle ? TEST_AUTH_URL : null),
          }),
          auth: () =>
            settle
              ? Promise.resolve("REDIRECT" as const)
              : new Promise<never>(() => {}),
          flowTimeoutMs: 20,
        });

        await expect(handler.initiateOAuth(remoteServer)).rejects.toThrow(
          /timed out/,
        );
        settle = true;
        const result = await handler.initiateOAuth(remoteServer);
        expect(result.authorizationUrl).toBe(TEST_AUTH_URL.toString());
      });

      it("does not let a failed attempt block the next one", async () => {
        let attempts = 0;
        const provider = createMockProvider({
          getAuthorizationUrl: () => (attempts > 1 ? TEST_AUTH_URL : null),
        });
        const handler = buildHandler({
          provider,
          auth: async () => {
            attempts++;
            if (attempts === 1) throw new Error("transient discovery failure");
            return "REDIRECT" as const;
          },
        });

        await expect(handler.initiateOAuth(remoteServer)).rejects.toThrow(
          /transient discovery failure/,
        );
        const result = await handler.initiateOAuth(remoteServer);
        expect(result.authorizationUrl).toBe(TEST_AUTH_URL.toString());
      });

      it("fails fast when auth() authorizes without a redirect", async () => {
        // Re-auth of a connected server whose refresh token still works.
        const handler = buildHandler({
          provider: createMockProvider({ getAuthorizationUrl: () => null }),
          auth: async () => "AUTHORIZED" as const,
        });

        await expect(handler.initiateOAuth(remoteServer)).rejects.toThrow(
          /authorized without user interaction/,
        );
      });
    });
  });
});

describe("describeClientIdentity", () => {
  const CIMD_URL =
    "https://mcpx.example/.well-known/oauth-client-metadata.json";

  const provider = (
    overrides: Partial<McpxOAuthProviderI>,
  ): McpxOAuthProviderI =>
    ({
      type: "dcr",
      serverName: "chili-piper",
      clientMetadataUrl: undefined,
      ...overrides,
    }) as McpxOAuthProviderI;

  const authorizeWith = (clientId: string): URL =>
    new URL(
      `https://as.example/authorize?client_id=${encodeURIComponent(clientId)}`,
    );

  const cimdCapable = {
    client_id_metadata_document_supported: true,
  } as unknown as AuthorizationServerMeta;

  it("reports cimd when the request carried the document URL", () => {
    expect(
      describeClientIdentity({
        provider: provider({ clientMetadataUrl: CIMD_URL }),
        authorizationUrl: authorizeWith(CIMD_URL),
        authMeta: cimdCapable,
      }),
    ).toEqual({
      identity: "cimd",
      clientId: CIMD_URL,
      serverSupportsCimd: true,
    });
  });

  it("reports the provider's own scheme when the server never offered CIMD", () => {
    // No reason field: nothing was declined, the server simply does not do CIMD.
    expect(
      describeClientIdentity({
        provider: provider({ type: "static" }),
        authorizationUrl: authorizeWith("configured-id"),
        authMeta: undefined,
      }),
    ).toEqual({
      identity: "static",
      clientId: "configured-id",
      serverSupportsCimd: false,
    });
  });

  it("explains a gate that declined, when the server would have taken CIMD", () => {
    const result = describeClientIdentity({
      provider: provider({
        clientMetadataUrl: undefined,
        clientMetadataSkipReason: () => "not an enterprise instance",
      }),
      authorizationUrl: authorizeWith("dcr-issued-id"),
      authMeta: cimdCapable,
    });

    expect(result.identity).toBe("dcr");
    expect(result.cimdUnavailable).toBe("not an enterprise instance");
  });

  it("explains a stored registration winning over an available document", () => {
    // The gate passed, so a different client id means the SDK reused a stored
    // registration.
    const result = describeClientIdentity({
      provider: provider({
        clientMetadataUrl: CIMD_URL,
        clientMetadataSkipReason: () => undefined,
      }),
      authorizationUrl: authorizeWith("old-dcr-id"),
      authMeta: cimdCapable,
    });

    expect(result.identity).toBe("dcr");
    expect(result.clientId).toBe("old-dcr-id");
    expect(result.cimdUnavailable).toBe("reusing a stored client registration");
  });

  it("reports the CIMD_ENABLED skip reason when the flag is off", () => {
    expect(
      describeClientIdentity({
        provider: provider({
          clientMetadataUrl: undefined,
          clientMetadataSkipReason: () => "CIMD disabled by CIMD_ENABLED flag",
        }),
        authorizationUrl: authorizeWith("dcr-issued-id"),
        authMeta: cimdCapable,
      }),
    ).toEqual({
      identity: "dcr",
      clientId: "dcr-issued-id",
      serverSupportsCimd: true,
      cimdUnavailable: "CIMD disabled by CIMD_ENABLED flag",
    });
  });
});

describe("settleClientIdentity", () => {
  // Via initiateOAuth; provider records what settle handed it.
  const CIMD_URL =
    "https://mcpx.example/.well-known/oauth-client-metadata.json";

  function buildProvider(): McpxOAuthProviderI & {
    applied: () => { called: boolean; document: unknown };
  } {
    let called = false;
    let document: unknown;
    return {
      type: "dcr" as OAuthProviderType,
      serverName: "chili-piper",
      state: () => "state-1",
      completeAuthorization: () => {},
      getAuthorizationCode: () => null,
      getAuthorizationUrl: () => new URL("https://as.example/authorize"),
      getUserCode: () => null,
      setDiscoveredScopes: () => {},
      setExtraAuthorizationParams: () => {},
      redirectUrl: "https://mcpx.example/auth/callback",
      clientMetadata: { redirect_uris: ["https://mcpx.example/auth/callback"] },
      clientInformation: async () => undefined,
      saveClientInformation: async () => {},
      tokens: async () => undefined,
      saveTokens: async () => {},
      redirectToAuthorization: async () => {},
      saveCodeVerifier: async () => {},
      codeVerifier: async () => "verifier",
      expectedClientMetadataUrl: CIMD_URL,
      applyPublishedDocument: (doc: PublishedClientMetadata | undefined) => {
        called = true;
        document = doc;
      },
      applied: () => ({ called, document }),
    } as unknown as McpxOAuthProviderI & {
      applied: () => { called: boolean; document: unknown };
    };
  }

  const authServer = (
    supportsCimd: boolean,
  ): OAuthDiscovery["discoverAuthorizationServerMetadata"] =>
    (async () => ({
      issuer: "https://as.example",
      authorization_endpoint: "https://as.example/authorize",
      token_endpoint: "https://as.example/token",
      response_types_supported: ["code"],
      client_id_metadata_document_supported: supportsCimd,
    })) as unknown as OAuthDiscovery["discoverAuthorizationServerMetadata"];

  async function run(supportsCimd: boolean): Promise<{
    fetched: string[];
    applied: { called: boolean; document: unknown };
  }> {
    const fetched: string[] = [];
    const provider = buildProvider();
    const handler = new OAuthConnectionHandler(
      {
        getOrCreateOAuthProvider: () => provider,
        startOAuthFlow: () => {},
        completeOAuthFlow: () => {},
        getOAuthFlow: () => undefined,
        getExistingOAuthProvider: () => provider,
      } as unknown as OAuthSessionManagerI,
      {
        build: async () => ({}) as ExtendedClientI,
      },
      noOpLogger,
      {
        discoverOAuthProtectedResourceMetadata: async () => {
          throw new Error("no protected-resource metadata");
        },
        discoverAuthorizationServerMetadata: authServer(supportsCimd),
        fetchClientMetadataDocument: async (url) => {
          fetched.push(url);
          return {
            client_id: url,
            redirect_uris: [String(provider.redirectUrl)],
          };
        },
        auth: (async () => "REDIRECT") as never,
      },
    );

    await handler
      .initiateOAuth({
        name: "chili-piper",
        type: "streamable-http",
        url: "https://mcp.chilipiper.example/mcp",
      } as never)
      .catch(() => undefined);

    return { fetched, applied: provider.applied() };
  }

  it("reads the document for a server that advertises CIMD", async () => {
    const { fetched, applied } = await run(true);

    expect(fetched).toEqual([CIMD_URL]);
    expect(applied.document).toMatchObject({ client_id: CIMD_URL });
  });

  it("leaves the provider alone for a server that does not advertise CIMD", async () => {
    // No fetch/settle — undefined would look like a failed fetch.
    const { fetched, applied } = await run(false);

    expect(fetched).toEqual([]);
    expect(applied).toEqual({ called: false, document: undefined });
  });
});
