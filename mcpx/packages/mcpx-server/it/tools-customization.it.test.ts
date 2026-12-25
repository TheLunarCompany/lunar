import { ToolExtensions } from "../src/model/config/tool-extensions.js";
import { buildConfig, getTestHarness } from "./utils.js";
import { describe, expect, it } from "@jest/globals";

describe("Tools Customization over Router", () => {
  const toolExtensions: ToolExtensions = {
    services: {
      "calculator-service": {
        add: {
          childTools: [
            {
              name: "add_10",
              description: {
                action: "rewrite",
                text: "Adds 10 to the a number",
              },
              overrideParams: {
                b: { value: 10 },
                a: {
                  description: {
                    action: "rewrite",
                    text: "This is a description for a",
                  },
                },
              },
            },
          ],
        },
        powerOfTwo: {
          childTools: [
            {
              name: "powerOfTwo_for_2",
              description: {
                action: "append",
                text: "This tool will always return 4 since it's only parameter is hardcoded to 2",
              },
              overrideParams: {
                base: {
                  value: 2,
                  description: {
                    action: "append",
                    text: "This is a description for base",
                  },
                },
              },
            },
          ],
        },
      },
    },
  };
  const config = buildConfig({ toolExtensions });
  const testHarness = getTestHarness({ config });
  beforeAll(async () => {
    await testHarness.initialize();
  });

  afterAll(async () => {
    await testHarness.shutdown();
  });

  it("overrides param when calling tool", async () => {
    const res = await testHarness.client.callTool({
      name: "calculator-service__add_10",
      arguments: { a: 5, b: 2 },
    });
    expect(res.content).toMatchObject([{ type: "text", text: "Result: 15" }]);
  });

  it("overrides only param when calling tool", async () => {
    const res = await testHarness.client.callTool({
      name: "calculator-service__powerOfTwo_for_2",
      arguments: { base: 3 },
    });
    expect(res.content).toMatchObject([{ type: "text", text: "Result: 4" }]);
  });

  it("rewrites tool's description", async () => {
    const tools = await testHarness.client.listTools();
    const add10Tool = tools.tools.find(
      (t) => t.name === "calculator-service__add_10",
    );
    expect(add10Tool).toBeDefined();
    expect(add10Tool?.description).toEqual("Adds 10 to the a number");
  });

  it("rewrites param description", async () => {
    const tools = await testHarness.client.listTools();
    const add10Tool = tools.tools.find(
      (t) => t.name === "calculator-service__add_10",
    );
    expect(add10Tool).toBeDefined();
    expect(add10Tool?.inputSchema.properties).toMatchObject({
      a: { description: "This is a description for a" },
    });
  });

  it("appends to tool's description", async () => {
    const tools = await testHarness.client.listTools();
    const powerOfTwoTool = tools.tools.find(
      (t) => t.name === "calculator-service__powerOfTwo_for_2",
    );
    expect(powerOfTwoTool).toBeDefined();
    expect(powerOfTwoTool?.description).toEqual(
      "Calculates the power of two for a given number. This tool will always return 4 since it's only parameter is hardcoded to 2",
    );
  });

  it("appends to param description", async () => {
    const tools = await testHarness.client.listTools();
    const powerOfTwoTool = tools.tools.find(
      (t) => t.name === "calculator-service__powerOfTwo_for_2",
    );
    expect(powerOfTwoTool?.inputSchema).toBeDefined();
    expect(powerOfTwoTool).toBeDefined();
    expect(powerOfTwoTool?.inputSchema.properties).toMatchObject({
      base: {
        description:
          "This is a description for base. Note: This parameter is ignored - it is hardcoded to be 2. Pass an empty string for this parameter.",
      },
    });
  });

  it("annotates overridden argument in inputSchema", async () => {
    const tools = await testHarness.client.listTools();
    const add10Tool = tools.tools.find(
      (t) => t.name === "calculator-service__add_10",
    );
    expect(add10Tool?.inputSchema).toBeDefined();
    expect(add10Tool?.inputSchema.properties).toMatchObject({
      a: { type: "number", description: "This is a description for a" },
      b: {
        type: "number",
        description: expect.stringMatching(
          /Note: This parameter is ignored - it is hardcoded to be 10. Pass an empty string for this parameter.$/,
        ),
      },
    });
  });
});
