import { CatalogMCPServerItem } from "@mcpx/shared-model";
import { v7 as uuidv7 } from "uuid";
import { TargetServer } from "../src/model/target-servers.js";
import { TESTKIT_SERVER_PAGINATED } from "../src/testkit/root.js";
import { getTestHarness, transportTypes } from "./utils.js";

// The testkit upstream serves 101 tools in pages of 50, 50 and 1.
const paginatedTargetServer: TargetServer = {
  type: "stdio",
  name: "paginated",
  command: "node",
  args: [TESTKIT_SERVER_PAGINATED],
  env: {},
};

const paginatedCatalogItem: CatalogMCPServerItem = {
  id: uuidv7(),
  name: "paginated",
  displayName: "Paginated",
  config: {
    type: "stdio",
    command: "node",
    args: [TESTKIT_SERVER_PAGINATED],
  },
};

describe.each(transportTypes)("%s paginated upstream", (transportType) => {
  const testHarness = getTestHarness({
    targetServers: [paginatedTargetServer],
    catalogItems: [paginatedCatalogItem],
  });
  const client = testHarness.client;

  beforeAll(async () => {
    await testHarness.initialize(transportType);
  });

  afterAll(async () => {
    await testHarness.shutdown();
  });

  it("exposes every upstream tool downstream", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name);

    expect(names.filter((name) => name.startsWith("paginated__"))).toHaveLength(
      101,
    );
    expect(names).toContain("paginated__tool-100");
  });

  it("calls a later-page tool through MCPX", async () => {
    const result = await client.callTool({
      name: "paginated__tool-100",
      arguments: {},
    });

    expect(result.structuredContent).toEqual({ value: "ok" });
  });

  it("still rejects invalid output from a page-1 tool", async () => {
    const outcome = await client
      .callTool({ name: "paginated__typed-tool", arguments: {} })
      .then(
        (result) => JSON.stringify(result),
        (error: unknown) => String(error),
      );

    expect(outcome).toMatch(/does not match the tool's output schema/i);
  });
});
