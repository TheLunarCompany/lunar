import { extractMetadata, isProbeClient } from "./metadata.js";
import { IncomingHttpHeaders } from "http";
import { ManualClock } from "@aigw/core/time";
import { noOpLogger } from "@aigw/core/logging";
import { SystemStateTracker } from "../services/system-state.js";

describe("metadata extraction", () => {
  describe("extractMetadata", () => {
    it("should extract mcp-remote adapter with version", () => {
      const body = {
        params: {
          protocolVersion: "0.1.0",
          clientInfo: {
            name: "claude-ai (via mcp-remote 0.1.15)",
            version: "1.0.0",
          },
        },
      };

      const metadata = extractMetadata({}, body);

      expect(metadata.clientInfo.name).toBe("Claude Desktop"); // client name is returned from resolveCanonicalName(nameWithoutAdapter, AGENT_REGISTRY)
      expect(metadata.clientInfo.adapter).toBeDefined();
      expect(metadata.clientInfo.adapter?.name).toBe("mcp-remote");
      expect(metadata.clientInfo.adapter?.version?.major).toBe(0);
      expect(metadata.clientInfo.adapter?.version?.minor).toBe(1);
      expect(metadata.clientInfo.adapter?.version?.patch).toBe(15);
    });

    it("should detect mcp-remote without version", () => {
      const body = {
        params: {
          protocolVersion: "0.1.0",
          clientInfo: {
            name: "Claude (via mcp-remote)",
            version: "1.0.0",
          },
        },
      };

      const metadata = extractMetadata({}, body);

      expect(metadata.clientInfo.name).toBe("Claude Desktop"); // resolveCanonicalName(nameWithoutAdapter, AGENT_REGISTRY)
      expect(metadata.clientInfo.adapter?.name).toBe("mcp-remote");
      expect(metadata.clientInfo.adapter?.version).toBeUndefined();
    });

    it("should handle malformed request body gracefully", () => {
      const headers: IncomingHttpHeaders = {
        "x-lunar-consumer-tag": "test-consumer",
        "x-lunar-llm-provider": "anthropic",
        "x-lunar-llm-model-id": "claude-3",
      };
      const body = { invalid: "structure" };

      const metadata = extractMetadata(headers, body);

      expect(metadata.consumerTag).toBe("test-consumer");
      expect(metadata.llm?.provider).toBe("anthropic");
      expect(metadata.llm?.modelId).toBe("claude-3");
      expect(metadata.clientInfo).toEqual({});
      expect(metadata.isProbe).toBe(false);
    });

    it("should generate unique client IDs", () => {
      const body = {
        params: {
          protocolVersion: "0.1.0",
          clientInfo: { name: "test", version: "1.0.0" },
        },
      };

      const metadata1 = extractMetadata({}, body);
      const metadata2 = extractMetadata({}, body);

      expect(metadata1.clientId).toBeDefined();
      expect(metadata2.clientId).toBeDefined();
      expect(metadata1.clientId).not.toBe(metadata2.clientId);
      expect(metadata1.clientId).toMatch(/^client-\d+-[a-z0-9]{9}$/);
    });

    it("should not detect mcp-remote-fallback-test as having adapter", () => {
      const body = {
        params: {
          protocolVersion: "0.1.0",
          clientInfo: {
            name: "mcp-remote-fallback-test",
            version: "1.0.0",
          },
        },
      };

      const metadata = extractMetadata({}, body);

      expect(metadata.clientInfo.adapter).toBeUndefined();
      expect(metadata.clientInfo.name).toBe("mcp-remote-fallback-test");
    });

    it("should detect probe clients", () => {
      const probeBody = {
        params: {
          protocolVersion: "0.1.0",
          clientInfo: {
            name: "mcp-remote-fallback-test",
            version: "1.0.0",
          },
        },
      };

      const normalBody = {
        params: {
          protocolVersion: "0.1.0",
          clientInfo: {
            name: "Claude",
            version: "1.0.0",
          },
        },
      };

      const probeMetadata = extractMetadata({}, probeBody);
      const normalMetadata = extractMetadata({}, normalBody);

      expect(probeMetadata.isProbe).toBe(true);
      expect(normalMetadata.isProbe).toBe(false);
    });
  });

  describe("isProbeClient", () => {
    it("should identify probe client names", () => {
      expect(isProbeClient("mcp-remote-fallback-test")).toBe(true);
      expect(isProbeClient("Claude")).toBe(false);
      expect(isProbeClient("mcp-remote")).toBe(false);
      expect(isProbeClient(undefined)).toBe(false);
      expect(isProbeClient("")).toBe(false);
    });
  });

  describe("resolveClientName", () => {
    function clientNameFromMetadata(name: string): string | undefined {
      const body = {
        params: {
          protocolVersion: "0.1.0",
          clientInfo: { name, version: "1.0.0" },
        },
      };
      return extractMetadata({}, body).clientInfo.name;
    }

    it("returns canonical names for known clients, including substrings and case-insensitive variants", () => {
      expect(clientNameFromMetadata("cursor")).toBe("Cursor");
      expect(clientNameFromMetadata("cursor-vscode")).toBe("Cursor"); // cursor wins over vscode — order matters
      expect(clientNameFromMetadata("CURSOR")).toBe("Cursor");
      expect(clientNameFromMetadata("VSCode")).toBe("VSCode");
      expect(clientNameFromMetadata("vs code")).toBe("VSCode");
      expect(clientNameFromMetadata("vs-code")).toBe("VSCode");
      expect(clientNameFromMetadata("visual studio code")).toBe("VSCode");
      expect(clientNameFromMetadata("codex-mcp-client")).toBe("Codex");
      expect(clientNameFromMetadata("dev.warp.warp")).toBe("Warp");
      expect(clientNameFromMetadata("dev.warp.warp-stable")).toBe("Warp");
      expect(clientNameFromMetadata("openai-mcp")).toBe("ChatGPT");
      expect(clientNameFromMetadata("copilot")).toBe("Copilot");
      expect(clientNameFromMetadata("github copilot")).toBe("Copilot");
      expect(clientNameFromMetadata("github-copilot")).toBe("Copilot");
      expect(clientNameFromMetadata("Windsurf")).toBe("Windsurf");
      expect(clientNameFromMetadata("n8n")).toBe("N8N");
      expect(clientNameFromMetadata("n8n node")).toBe("N8N");
      expect(clientNameFromMetadata("inspector")).toBe("Inspector");
    });

    it("distinguishes Claude Code from Claude Desktop", () => {
      expect(clientNameFromMetadata("claude-code")).toBe("Claude Code");
      expect(clientNameFromMetadata("claude code")).toBe("Claude Code");
      expect(clientNameFromMetadata("CLAUDE-CODE")).toBe("Claude Code");
      expect(clientNameFromMetadata("claude desktop")).toBe("Claude Desktop");
      expect(clientNameFromMetadata("Claude")).toBe("Claude Desktop");
      expect(clientNameFromMetadata("anthropic")).toBe("Claude Desktop");
      expect(clientNameFromMetadata("anthropic ai")).toBe("Claude Desktop");
    });

    it.each([
      "local-agent-mode-mcpx",
      "local-agent-mode-cursor",
      "local-agent-mode-claude-code",
    ])("classifies %s as Claude Desktop", (name) => {
      expect(clientNameFromMetadata(name)).toBe("Claude Desktop");
    });

    it("classifies local agent mode through mcp-remote and preserves adapter metadata", () => {
      const metadata = extractMetadata(
        {},
        {
          params: {
            protocolVersion: "0.1.0",
            clientInfo: {
              name: "local-agent-mode-mcpx (via mcp-remote 0.1.15)",
              version: "1.0.0",
            },
          },
        },
      );

      expect(metadata.clientInfo.name).toBe("Claude Desktop");
      expect(metadata.clientInfo.adapter?.name).toBe("mcp-remote");
      expect(metadata.clientInfo.adapter?.version?.version).toBe("0.1.15");
    });

    it("groups chat and local agent mode into one Claude Desktop agent with both sessions", () => {
      const tracker = new SystemStateTracker(new ManualClock(), noOpLogger);
      const sessions: [string, string][] = [
        ["chat-session", "claude"],
        ["agent-session", "local-agent-mode-mcpx"],
      ];
      for (const [sessionId, name] of sessions) {
        const metadata = extractMetadata(
          {},
          {
            params: {
              protocolVersion: "0.1.0",
              clientInfo: { name, version: "1.0.0" },
            },
          },
        );
        tracker.recordClientConnected({
          sessionId,
          client: {
            clientId: metadata.clientId,
            clientInfo: { name: metadata.clientInfo.name },
          },
        });
      }

      expect(tracker.export().connectedClientClusters).toEqual([
        expect.objectContaining({
          identityType: "clientName",
          clientName: "Claude Desktop",
          sessionIds: ["chat-session", "agent-session"],
        }),
      ]);
    });

    it("returns the raw name for unknown clients", () => {
      expect(clientNameFromMetadata("my-custom-agent")).toBe("my-custom-agent");
      expect(clientNameFromMetadata("unknown-tool-xyz")).toBe(
        "unknown-tool-xyz",
      );
    });
  });
});
