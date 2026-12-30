import { InitiateOAuthResult } from "./oauth-connection-handler.js";
import { DeviceSignInOutcome } from "./oauth-connection-handler.js";
import { buildAuthToolDefinition, OAuthToolsService } from "./oauth-tools.js";
import { PermissionCheck } from "./capability-resolver.js";

type TextToolContent = { type: "text"; text: string };

const allowAll: PermissionCheck = { hasPermission: () => true };

function getResponseText(response: unknown): string {
  return (response as { content: TextToolContent[] }).content[0]?.text ?? "";
}

interface MockUpstreamHandler {
  initiateOAuthForServer(props: {
    targetServerName: string;
    callbackUrl?: string;
  }): Promise<InitiateOAuthResult>;
  completePendingSignIn(props: {
    serverName: string;
  }): Promise<DeviceSignInOutcome>;
  reuseOAuthByName(serverName: string): Promise<unknown>;
}

function makeHandler(
  initiateResult: InitiateOAuthResult = {
    authorizationUrl: "https://auth.example.com/authorize",
    state: "state-1",
  },
): MockUpstreamHandler {
  return {
    initiateOAuthForServer: async () => initiateResult,
    completePendingSignIn: async () => "none",
    reuseOAuthByName: async () => {
      throw new Error("No saved tokens");
    },
  };
}

describe("OAuthToolsService", () => {
  describe("handleAuthToolCall", () => {
    it("includes the authorizationUrl in the response", async () => {
      const result: InitiateOAuthResult = {
        authorizationUrl: "https://auth.example.com/authorize?state=abc",
        state: "abc",
      };
      const handler = makeHandler(result);
      const service = new OAuthToolsService(handler as never, allowAll);

      const response = await service.handleAuthToolCall({
        serverName: "github",
      });

      const text = getResponseText(response);
      expect(text).toContain(result.authorizationUrl);
    });

    it("includes userCode when the result contains one", async () => {
      const result: InitiateOAuthResult = {
        authorizationUrl: "https://auth.example.com",
        state: "state-1",
        userCode: "ABCD-1234",
      };
      const handler = makeHandler(result);
      const service = new OAuthToolsService(handler as never, allowAll);

      const response = await service.handleAuthToolCall({
        serverName: "github",
      });

      const text = getResponseText(response);
      expect(text).toContain("ABCD-1234");
    });

    it("tells the agent to call the tool again once the user entered the code", async () => {
      const handler = makeHandler({
        authorizationUrl: "https://auth.example.com",
        state: "state-1",
        userCode: "ABCD-1234",
      });
      const service = new OAuthToolsService(handler, allowAll);

      const response = await service.handleAuthToolCall({
        serverName: "github",
      });

      expect(getResponseText(response)).toContain("call this tool again");
      expect(buildAuthToolDefinition("github").description).toContain(
        "call this tool again",
      );
    });

    it("reports the sign-in instead of starting a new one when it just completed", async () => {
      const completedFor: string[] = [];
      const handler: MockUpstreamHandler = {
        ...makeHandler(),
        completePendingSignIn: async ({ serverName }) => {
          completedFor.push(serverName);
          return "connected";
        },
      };
      const service = new OAuthToolsService(handler, allowAll);

      const response = await service.handleAuthToolCall({
        serverName: "  GitHub  ",
      });

      const text = getResponseText(response);
      expect(text).toContain("signed in");
      expect(text).not.toContain("https://auth.example.com");
      expect(completedFor).toEqual(["github"]);
    });

    it("asks for a retry, not a new sign-in, when connecting failed", async () => {
      const service = new OAuthToolsService(
        { ...makeHandler(), completePendingSignIn: async () => "failed" },
        allowAll,
      );

      const response = await service.handleAuthToolCall({
        serverName: "github",
      });

      expect(response.isError).toBe(true);
      expect(getResponseText(response)).toContain("Call this tool again");
      expect(getResponseText(response)).not.toContain("https://");
    });

    it("connects with saved tokens instead of starting a new sign-in", async () => {
      const service = new OAuthToolsService(
        { ...makeHandler(), reuseOAuthByName: async () => undefined },
        allowAll,
      );

      const response = await service.handleAuthToolCall({
        serverName: "github",
      });

      expect(getResponseText(response)).toContain("signed in");
    });

    it("asks for a retry, not a new sign-in, when saved tokens are slow to connect", async () => {
      const service = new OAuthToolsService(
        {
          ...makeHandler(),
          reuseOAuthByName: () => new Promise(() => {}),
        },
        allowAll,
      );

      const response = await service.handleAuthToolCall({
        serverName: "github",
        savedTokensWaitMs: 10,
      });

      expect(response.isError).toBe(true);
      expect(getResponseText(response)).toContain("Call this tool again");
      expect(getResponseText(response)).not.toContain("https://");
    });

    it("omits userCode when not present", async () => {
      const result: InitiateOAuthResult = {
        authorizationUrl: "https://auth.example.com",
        state: "state-1",
      };
      const handler = makeHandler(result);
      const service = new OAuthToolsService(handler as never, allowAll);

      const response = await service.handleAuthToolCall({
        serverName: "github",
      });

      const text = getResponseText(response);
      expect(text).not.toContain("User code");
      expect(text.trim()).toBe(result.authorizationUrl);
    });

    it("normalizes the server name before calling initiateOAuthForServer", async () => {
      let capturedName: string | undefined;
      const handler: MockUpstreamHandler = {
        ...makeHandler(),
        initiateOAuthForServer: async (props) => {
          capturedName = props.targetServerName;
          return { authorizationUrl: "https://auth.example.com", state: "s" };
        },
      };
      const service = new OAuthToolsService(handler as never, allowAll);

      await service.handleAuthToolCall({ serverName: "  GitHub  " });

      expect(capturedName).toBe("github");
    });

    it("passes injected callbackUrl to initiateOAuthForServer", async () => {
      let capturedCallbackUrl: string | undefined;
      const handler: MockUpstreamHandler = {
        ...makeHandler(),
        initiateOAuthForServer: async (props) => {
          capturedCallbackUrl = props.callbackUrl;
          return { authorizationUrl: "https://auth.example.com", state: "s" };
        },
      };
      const service = new OAuthToolsService(
        handler as never,
        allowAll,
        "https://mcpx.example.com",
      );

      await service.handleAuthToolCall({ serverName: "github" });

      expect(capturedCallbackUrl).toBe("https://mcpx.example.com");
    });

    it("returns MCP error response for NotFoundError", async () => {
      const { NotFoundError } = await import("../errors.js");
      const handler: MockUpstreamHandler = {
        ...makeHandler(),
        initiateOAuthForServer: async () => {
          throw new NotFoundError("Server not found: unknown");
        },
      };
      const service = new OAuthToolsService(handler as never, allowAll);

      const response = await service.handleAuthToolCall({
        serverName: "unknown",
      });

      expect(response.isError).toBe(true);
      expect(getResponseText(response)).toContain("Server not found");
    });

    it("returns MCP error response for NotAllowedError", async () => {
      const { NotAllowedError } = await import("../errors.js");
      const handler: MockUpstreamHandler = {
        ...makeHandler(),
        initiateOAuthForServer: async () => {
          throw new NotAllowedError("Server does not support OAuth");
        },
      };
      const service = new OAuthToolsService(handler as never, allowAll);

      const response = await service.handleAuthToolCall({
        serverName: "myserver",
      });

      expect(response.isError).toBe(true);
      expect(getResponseText(response)).toContain("does not support OAuth");
    });

    it("re-throws unexpected errors", async () => {
      const handler: MockUpstreamHandler = {
        ...makeHandler(),
        initiateOAuthForServer: async () => {
          throw new Error("Unexpected internal error");
        },
      };
      const service = new OAuthToolsService(handler as never, allowAll);

      await expect(
        service.handleAuthToolCall({ serverName: "github" }),
      ).rejects.toThrow("Unexpected internal error");
    });
  });
});
