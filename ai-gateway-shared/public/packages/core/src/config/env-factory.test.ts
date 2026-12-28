import { z } from "zod/v4";
import { createEnv } from "./env-factory.js";

const NAME_RULE = "MODE=b requires NAME";
const NAME = "x";

const schema = z.object({
  MODE: z.enum(["a", "b"]),
  NAME: z.string().optional(),
});

function buildEnv(): ReturnType<typeof createEnv<typeof schema>> {
  return createEnv(
    schema,
    ["MODE"],
    [
      {
        rule: NAME_RULE,
        holds: (env) => env.MODE !== "b" || env.NAME !== undefined,
      },
    ],
  );
}

describe("createEnv", () => {
  it("getEnv refuses an env that breaks a constraint", () => {
    const { getEnv } = buildEnv();
    expect(() => getEnv({ MODE: "b" })).toThrow(NAME_RULE);
  });

  it("resetEnv refuses an env that breaks a constraint", () => {
    const { resetEnv } = buildEnv();
    expect(() => resetEnv({ MODE: "b" })).toThrow(NAME_RULE);
  });

  it("getEnv returns an env that keeps every constraint", () => {
    const { getEnv } = buildEnv();
    expect(getEnv({ MODE: "b", NAME })).toEqual({ MODE: "b", NAME });
  });

  it("getEnv refuses a value its schema rejects", () => {
    const { getEnv } = buildEnv();
    expect(() => getEnv({ MODE: "c", NAME })).toThrow("MODE");
  });

  it("checks only the schema when given no constraints", () => {
    const { getEnv } = createEnv(schema, ["MODE"]);
    expect(getEnv({ MODE: "b" })).toEqual({ MODE: "b" });
  });
});
