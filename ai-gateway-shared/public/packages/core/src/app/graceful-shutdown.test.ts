import { ShutdownRunner } from "./graceful-shutdown.js";

describe("ShutdownRunner", () => {
  const buildRunner = (): { runner: ShutdownRunner; exitCodes: number[] } => {
    const exitCodes: number[] = [];
    const runner = new ShutdownRunner({
      exit: (code) => {
        exitCodes.push(code);
      },
      log: { info: () => {}, error: () => {} },
    });
    return { runner, exitCodes };
  };

  it("runs the remaining cleanups after one fails and exits 1", async () => {
    const { runner, exitCodes } = buildRunner();
    const ran: string[] = [];
    runner.registerCleanup("last", () => {
      ran.push("last");
    });
    runner.registerCleanup("failing", () => {
      ran.push("failing");
      throw new Error("boom");
    });
    runner.registerCleanup("first", async () => {
      ran.push("first");
    });

    await runner.shutdown();

    expect(ran).toEqual(["first", "failing", "last"]);
    expect(exitCodes).toEqual([1]);
  });

  it("exits 0 when every cleanup succeeds", async () => {
    const { runner, exitCodes } = buildRunner();
    runner.registerCleanup("only", () => undefined);

    await runner.shutdown();

    expect(exitCodes).toEqual([0]);
  });

  it("runs the cleanups once when shutdown is called twice", async () => {
    const { runner, exitCodes } = buildRunner();
    const runs: string[] = [];
    runner.registerCleanup("counted", async () => {
      runs.push("counted");
    });

    await Promise.all([runner.shutdown(), runner.shutdown()]);

    expect(runs).toEqual(["counted"]);
    expect(exitCodes).toEqual([0]);
  });
});
