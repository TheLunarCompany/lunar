import { resetEnv } from "../env.js";
import { shutdownBudget } from "./shutdown-budget.js";

describe("shutdownBudget", () => {
  it.each([
    [30, 15000],
    [20, 5000],
    [55, 40000],
    [10, 0],
  ])("grace %i s gives drainMs %i", (graceSeconds, drainMs) => {
    expect(shutdownBudget(graceSeconds)).toEqual({ drainMs });
  });
});

describe("MCPX_SHUTDOWN_GRACE_SECONDS", () => {
  const original = process.env["MCPX_SHUTDOWN_GRACE_SECONDS"];
  const originalRequired = {
    VERSION: process.env["VERSION"],
    INSTANCE_ID: process.env["INSTANCE_ID"],
  };
  const restore = (key: string, value: string | undefined): void => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };

  // The schema requires these; they are unrelated to the grace setting.
  beforeEach(() => {
    process.env["VERSION"] = "1.0.0";
    process.env["INSTANCE_ID"] = "0";
  });
  const setGrace = (value: string | undefined): void => {
    if (value === undefined) delete process.env["MCPX_SHUTDOWN_GRACE_SECONDS"];
    else process.env["MCPX_SHUTDOWN_GRACE_SECONDS"] = value;
    resetEnv();
  };
  const readGrace = async (): Promise<number> => {
    const { getEnv } = await import("../env.js");
    return getEnv().MCPX_SHUTDOWN_GRACE_SECONDS;
  };

  afterEach(() => {
    restore("MCPX_SHUTDOWN_GRACE_SECONDS", original);
    resetEnv();
    restore("VERSION", originalRequired.VERSION);
    restore("INSTANCE_ID", originalRequired.INSTANCE_ID);
  });

  it("defaults to 30", async () => {
    setGrace(undefined);
    expect(await readGrace()).toBe(30);
  });

  it("accepts the bounds 20 and 55", async () => {
    setGrace("20");
    expect(await readGrace()).toBe(20);
    setGrace("55");
    expect(await readGrace()).toBe(55);
  });

  it.each(["19", "56", "30.5", "abc"])("refuses %s", (value) => {
    expect(() => setGrace(value)).toThrow();
  });
});
