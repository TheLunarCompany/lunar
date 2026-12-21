import { assertEnvConstraints, EnvConstraint } from "./env-constraints.js";

interface TestEnv {
  MODE: "a" | "b";
  NAME?: string;
}

const NAME_RULE = "MODE=b requires NAME";
const NAME_FOR_MODE_B: EnvConstraint<TestEnv> = {
  rule: NAME_RULE,
  holds: (env) => env.MODE !== "b" || env.NAME !== undefined,
};
const ALWAYS_HOLDS: EnvConstraint<TestEnv> = {
  rule: "always holds",
  holds: () => true,
};

describe("assertEnvConstraints", () => {
  it("passes when every constraint holds", () => {
    expect(() =>
      assertEnvConstraints({ MODE: "b", NAME: "x" }, [NAME_FOR_MODE_B]),
    ).not.toThrow();
  });

  it("throws naming the broken constraint", () => {
    expect(() =>
      assertEnvConstraints({ MODE: "b" }, [ALWAYS_HOLDS, NAME_FOR_MODE_B]),
    ).toThrow(NAME_RULE);
  });

  it("leaves constraints that hold out of the error", () => {
    expect(() =>
      assertEnvConstraints({ MODE: "b" }, [ALWAYS_HOLDS, NAME_FOR_MODE_B]),
    ).not.toThrow(ALWAYS_HOLDS.rule);
  });
});
