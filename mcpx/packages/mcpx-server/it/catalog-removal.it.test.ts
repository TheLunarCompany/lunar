import { v7 as uuidv7 } from "uuid";
import { mcpxBoundPayloads } from "@mcpx/webapp-protocol/messages";
import {
  calculatorCatalogItem,
  calculatorTargetServer,
  catalogItemsToPayload,
  echoCatalogItem,
  echoTargetServer,
  getTestHarness,
  MCPX_BASE_URL,
  stdioCatalogItems,
  TestHarness,
} from "./utils.js";

const linkedCalculator = {
  ...calculatorTargetServer,
  catalogItemId: calculatorCatalogItem.id,
};
const staleSetup = mcpxBoundPayloads.applySetup.parse({
  setupId: "saved-before-unassign",
  targetServers: {
    [echoTargetServer.name]: { initiation: echoTargetServer },
    [linkedCalculator.name]: {
      initiation: linkedCalculator,
      catalogItemId: linkedCalculator.catalogItemId,
    },
  },
  config: {},
});
const harnesses: TestHarness[] = [];

afterEach(async () => {
  for (const harness of harnesses.splice(0)) await harness.shutdown();
});

async function boot(nonStrict: boolean): Promise<TestHarness> {
  const harness = getTestHarness({
    targetServers: [],
    catalogItems: stdioCatalogItems,
  });
  harnesses.push(harness);
  await harness.initialize("StreamableHTTP");
  harness.services.catalogManager.setAdminStrictnessOverride(nonStrict);
  await harness.services.setupManager.applySetup(staleSetup);
  return harness;
}

async function catalog(
  harness: TestHarness,
  items: typeof stdioCatalogItems,
): Promise<void> {
  const result = await harness.mockHubServer.emitCatalogWithAck(
    harness.mockHubServer.getConnectedClients()[0]!,
    catalogItemsToPayload(items),
  );
  expect(result.ok).toBe(true);
}

function calculatorState(harness: TestHarness) {
  return harness.services.controlPlane
    .getSystemState()
    .targetServers.find((server) => server.name === linkedCalculator.name)
    ?.state;
}

async function waitForCalculator(
  harness: TestHarness,
  matches: (state: ReturnType<typeof calculatorState>) => boolean,
): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!matches(calculatorState(harness))) {
    if (Date.now() > deadline)
      throw new Error(
        `Calculator state stayed ${JSON.stringify(calculatorState(harness))}`,
      );
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const isBlocked = (state: ReturnType<typeof calculatorState>) =>
  state?.type === "connection-failed" && state.reason === "blocked-by-admin";
const isConnected = (state: ReturnType<typeof calculatorState>) =>
  state?.type === "connected";

describe.each([
  ["strict", false],
  ["non-strict", true],
] as const)("catalog removal in %s mode", (_label, nonStrict) => {
  it.each(["catalog-first", "setup-first"])(
    "keeps the server blocked after %s ordering and stale echoes, then reconnects it",
    async (order) => {
      const harness = await boot(nonStrict);
      await waitForCalculator(harness, isConnected);
      if (order === "setup-first")
        await harness.services.setupManager.applySetup(staleSetup);
      await catalog(harness, [echoCatalogItem]);
      await waitForCalculator(harness, isBlocked);

      // The echo keeps the blocked server so the Hub does not drop it.
      const echoed = await harness.services.setupManager.applySetup(staleSetup);
      expect(Object.keys(echoed.targetServers).sort()).toEqual(
        [echoTargetServer.name, linkedCalculator.name].sort(),
      );
      expect(isBlocked(calculatorState(harness))).toBe(true);
      const { tools } = await harness.client.listTools();
      expect(
        tools.some((tool) =>
          tool.name.startsWith(`${linkedCalculator.name}__`),
        ),
      ).toBe(false);

      // Reassigning the profile supplies the item again: the server reconnects.
      await catalog(harness, stdioCatalogItems);
      await waitForCalculator(harness, isConnected);
      expect(
        harness.services.upstreamHandler.getTargetServer(linkedCalculator.name)
          ?.catalogItemId,
      ).toBe(calculatorCatalogItem.id);
    },
  );

  it("blocks a server the setup restores while the catalog does not allow it", async () => {
    const harness = await boot(nonStrict);
    await harness.services.setupManager.resetSetup();
    await catalog(harness, [echoCatalogItem]);
    const restored = await harness.services.setupManager.applySetup(staleSetup);
    expect(restored.targetServers).toHaveProperty(linkedCalculator.name);
    expect(isBlocked(calculatorState(harness))).toBe(true);
  });

  it("lets a recreated item with the same name replace the blocked server", async () => {
    const harness = await boot(nonStrict);
    await catalog(harness, [echoCatalogItem]);
    await waitForCalculator(harness, isBlocked);
    const replacement = { ...calculatorCatalogItem, id: uuidv7() };
    await catalog(harness, [echoCatalogItem, replacement]);
    // The old item ID is still gone, so the server stays blocked.
    expect(isBlocked(calculatorState(harness))).toBe(true);

    const response = await fetch(
      `${MCPX_BASE_URL}/catalog-item/${replacement.id}/target-server`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      },
    );
    expect(response.status).toBe(201);
    expect(
      harness.services.upstreamHandler.getTargetServer(linkedCalculator.name)
        ?.catalogItemId,
    ).toBe(replacement.id);
    await waitForCalculator(harness, isConnected);
    expect(
      harness.services.setupManager.getCurrentSetup().targetServers[
        linkedCalculator.name
      ]?.catalogItemId,
    ).toBe(replacement.id);
  });
});
