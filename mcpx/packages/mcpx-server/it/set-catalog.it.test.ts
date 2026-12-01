import { v7 as uuidv7 } from "uuid";
import { backendDefaultServers } from "../src/server/constants-servers.js";
import { resetEnv } from "../src/env.js";
import {
  getTestHarness,
  stdioCatalogItems,
  oauthCatalogItem,
  echoTargetServer,
  calculatorTargetServer,
  echoCatalogItem,
  calculatorCatalogItem,
  allCatalogItems,
  MCPX_BASE_URL,
} from "./utils.js";
import { CatalogMCPServerItem, CatalogMCPServerList } from "@mcpx/shared-model";

async function getCatalogServers() {
  return await fetch(`${MCPX_BASE_URL}/catalog/mcp-servers`, {
    method: "GET",
    headers: { "Content-Type": "application/json" },
  });
}

function checkReturnedCatalog(
  returnedCatalog: CatalogMCPServerItem[],
  expectedCatalog: CatalogMCPServerItem[],
) {
  expect(returnedCatalog).toHaveLength(expectedCatalog.length);
  if (returnedCatalog.length > 0) {
    expect(returnedCatalog.map((s) => s.name).sort()).toEqual(
      expectedCatalog.map((s) => s.name).sort(),
    );
  }
}

describe("set-catalog integration test", () => {
  describe("non-enterprise mode (no Hub)", () => {
    let originalInstanceKey: string | undefined;
    let harness: ReturnType<typeof getTestHarness>;

    beforeAll(async () => {
      originalInstanceKey = process.env["INSTANCE_KEY"];
      delete process.env["INSTANCE_KEY"];
      resetEnv();

      harness = getTestHarness();
      await harness.initialize("StreamableHTTP");
    });

    afterAll(async () => {
      await harness.shutdown();

      if (originalInstanceKey !== undefined) {
        process.env["INSTANCE_KEY"] = originalInstanceKey;
      }
      resetEnv();
    });

    it("returns backendDefaultServers when not in enterprise mode", async () => {
      const response = await getCatalogServers();
      expect(response.status).toBe(200);

      const catalogRes = await response.json();
      checkReturnedCatalog(catalogRes, backendDefaultServers);
    });
  });

  describe("strict agent connector space", () => {
    let harness: ReturnType<typeof getTestHarness>;

    beforeAll(async () => {
      process.env["STRICTNESS_REQUIRED"] = "true";
      resetEnv();
      harness = getTestHarness();
      await harness.initialize("StreamableHTTP");
    });

    afterAll(async () => {
      await harness.shutdown();
      delete process.env["STRICTNESS_REQUIRED"];
      resetEnv();
    });

    it("lists only approved tools for an agent connector space", async () => {
      harness.emitIdentity({
        entityType: "space",
        spaceKind: "AGENT_CONNECTOR",
      });

      const catalogUpdated = new Promise<void>((resolve) => {
        const unsubscribe = harness.services.catalogManager.subscribe(() => {
          unsubscribe();
          resolve();
        });
      });
      harness.emitCatalog({
        items: [
          { server: echoCatalogItem, adminConfig: { approvedTools: [] } },
          {
            server: calculatorCatalogItem,
            adminConfig: { approvedTools: ["add"] },
          },
        ],
      });
      await catalogUpdated;

      const { tools } = await harness.client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual([
        "calculator-service__add",
      ]);
    });
  });

  describe("enterprise mode (with Hub)", () => {
    const harness = getTestHarness();

    beforeAll(async () => {
      await harness.initialize("StreamableHTTP");
    });

    afterAll(async () => {
      await harness.shutdown();
    });

    it("returns initial catalog from Hub after connection", async () => {
      const response = await getCatalogServers();
      expect(response.status).toBe(200);

      const catalogRes = await response.json();
      // Hub sends stdioCatalogItems (echo-service, calculator-service)
      checkReturnedCatalog(catalogRes, stdioCatalogItems);
    });

    it("updates catalog when Hub sends new set-catalog", async () => {
      const mockHubServerList: CatalogMCPServerList = [
        {
          id: uuidv7(),
          name: "test-server",
          displayName: "Testing",
          description:
            "If you're seeing this server in the catalog it means the test has passed",
          config: {
            type: "streamable-http",
            url: "https://test-url/mcp-server/mcp",
          },
        },
      ];

      harness.emitCatalog({
        items: mockHubServerList.map((server) => ({ server })),
      });

      await new Promise((resolve) => setTimeout(resolve, 200));

      const response = await getCatalogServers();
      expect(response.status).toBe(200);
      const serversRes = await response.json();

      checkReturnedCatalog(serversRes, mockHubServerList);
    });

    it("protects secret prefilled literals — API returns fromEnv, not the literal value", async () => {
      const serverName = "secret-test-server";
      const envVarName = "API_KEY";
      const secretValue = "super-secret-value-123";

      harness.emitCatalog({
        items: [
          {
            server: {
              id: uuidv7(),
              name: serverName,
              displayName: "Secret Test Server",
              config: {
                type: "stdio",
                command: "node" as const,
                args: [],
                env: {
                  [envVarName]: {
                    kind: "fixed" as const,
                    prefilled: secretValue,
                    isSecret: true,
                  },
                },
              },
            },
          },
        ],
      });

      await new Promise((resolve) => setTimeout(resolve, 200));

      const response = await getCatalogServers();
      expect(response.status).toBe(200);
      const servers: CatalogMCPServerList = await response.json();

      const server = servers.find((s) => s.name === serverName);
      expect(server).toBeDefined();
      expect(server!.config.type).toBe("stdio");

      if (server!.config.type !== "stdio") return;
      const requirement = server!.config.env![envVarName]!;

      // The literal secret must NOT appear in the API response
      expect(requirement.prefilled).not.toBe(secretValue);
      // Instead it should be a fromEnv reference with the MCPX_ prefixed key
      const expectedKey = "MCPX_SECRET_TEST_SERVER_API_KEY_PREFILLED";
      expect(requirement.prefilled).toEqual({ fromEnv: expectedKey });
      // And the actual value is resolvable via EnvVarManager
      expect(
        harness.services.envVarManager.resolveTargetServerEnv(expectedKey),
      ).toBe(secretValue);
    });
  });

  describe("server disconnection on catalog change", () => {
    async function getConnectedServerNames(): Promise<string[]> {
      const response = await fetch(`${MCPX_BASE_URL}/system-state`);
      const systemState = await response.json();
      return systemState.targetServers.map((s: { name: string }) => s.name);
    }

    async function getServerState(
      name: string,
    ): Promise<{ type: string; reason?: string } | undefined> {
      const response = await fetch(`${MCPX_BASE_URL}/system-state`);
      const systemState = await response.json();
      return systemState.targetServers.find(
        (s: { name: string }) => s.name === name,
      )?.state;
    }

    function buildCatalogPayload(serverNames: string[]) {
      return {
        items: serverNames.map((name) => ({
          server: {
            id: uuidv7(),
            name,
            displayName: name,
            config: {
              type: "stdio" as const,
              command: "node" as const,
              args: [] as string[],
            },
          },
        })),
      };
    }

    describe("non-strict mode (sandbox analysis identity)", () => {
      const harness = getTestHarness({
        targetServers: [
          echoTargetServer,
          {
            ...calculatorTargetServer,
            catalogItemId: calculatorCatalogItem.id,
          },
        ],
      });

      beforeAll(async () => {
        await harness.initialize("StreamableHTTP");
        // Sandbox analysis bypasses catalog strictness.
        harness.emitIdentity({
          entityType: "space",
          spaceKind: "SANDBOX_ANALYSIS",
        });
      });

      afterAll(async () => {
        await harness.shutdown();
      });

      it("blocks servers explicitly removed from catalog (even in non-strict mode)", async () => {
        // Verify both servers are connected initially
        const initialServers = await getConnectedServerNames();
        expect(initialServers).toContain(echoTargetServer.name);
        expect(initialServers).toContain(calculatorTargetServer.name);

        // Send catalog update that removes calculator-service
        harness.emitCatalog(buildCatalogPayload([echoTargetServer.name]));
        await new Promise((resolve) => setTimeout(resolve, 300));

        // calculator-service stays listed but blocked (explicitly removed from catalog)
        // echo-service should still be connected (still in catalog)
        const serversAfter = await getConnectedServerNames();
        expect(serversAfter).toContain(echoTargetServer.name);
        expect(await getServerState(calculatorTargetServer.name)).toMatchObject(
          { type: "connection-failed", reason: "blocked-by-admin" },
        );
      });
    });

    describe("strict mode (member identity)", () => {
      const harness = getTestHarness({
        targetServers: [
          echoTargetServer,
          {
            ...calculatorTargetServer,
            catalogItemId: calculatorCatalogItem.id,
          },
        ],
      });

      beforeAll(async () => {
        await harness.initialize("StreamableHTTP");
        // Note: strict mode is default (mock hub sends user/member identity)
      });

      afterAll(async () => {
        await harness.shutdown();
      });

      it("blocks servers when removed from catalog (members restricted to catalog)", async () => {
        // Verify both servers are connected initially
        const initialServers = await getConnectedServerNames();
        expect(initialServers).toContain(echoTargetServer.name);
        expect(initialServers).toContain(calculatorTargetServer.name);

        // Send catalog update that removes calculator-service
        harness.emitCatalog(buildCatalogPayload([echoTargetServer.name]));
        await new Promise((resolve) => setTimeout(resolve, 300));

        // echo-service should still be connected (still in catalog)
        // calculator-service stays listed but blocked (removed from catalog in strict mode)
        const serversAfter = await getConnectedServerNames();
        expect(serversAfter).toContain(echoTargetServer.name);
        expect(await getServerState(calculatorTargetServer.name)).toMatchObject(
          { type: "connection-failed", reason: "blocked-by-admin" },
        );
      });
    });
  });

  describe("filter STDIO servers based on stdioServersEnabled flag", () => {
    const visibilityHarness = getTestHarness();

    beforeAll(async () => {
      await visibilityHarness.initialize("StreamableHTTP");
    });

    afterAll(async () => {
      await visibilityHarness.shutdown();
    });

    it("when stdioServersEnabled flag is OFF - hide stdio servers while retaining non-stdio servers", async () => {
      visibilityHarness.emitCatalog({
        items: allCatalogItems.map((server) => ({ server })),
      });
      const socketId =
        visibilityHarness.mockHubServer.getConnectedClients()[0]!;
      await visibilityHarness.mockHubServer.emitBehaviorWithAck(socketId, {
        mcpxBehaviorSettings: {
          featureFlags: { enableResourceCapability: false },
          policies: {
            stdioServersEnabled: false,
            dockerInDockerEnabled: false,
          },
        },
        timestamp: 1001,
      });
      const response = await getCatalogServers();
      const catalogRes = await response.json();
      checkReturnedCatalog(catalogRes, [oauthCatalogItem]);
    });

    it("when stdioServersEnabled flag is ON -  show stdio servers", async () => {
      visibilityHarness.emitCatalog({
        items: allCatalogItems.map((server) => ({ server })),
      });
      const socketId =
        visibilityHarness.mockHubServer.getConnectedClients()[0]!;
      await visibilityHarness.mockHubServer.emitBehaviorWithAck(socketId, {
        mcpxBehaviorSettings: {
          featureFlags: { enableResourceCapability: false },
          policies: {
            stdioServersEnabled: true,
            dockerInDockerEnabled: false,
          },
        },
        timestamp: 1001,
      });

      const response = await getCatalogServers();
      const catalogRes = await response.json();
      checkReturnedCatalog(catalogRes, allCatalogItems);
    });
  });
});
