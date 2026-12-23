import { noOpLogger } from "@aigw/core/logging";
import { runShutdownSequence, ShutdownStep } from "./shutdown-sequence.js";

function recording(params: { name: string; events: string[] }): ShutdownStep {
  return { name: params.name, run: () => void params.events.push(params.name) };
}

function failing(name: string): ShutdownStep {
  return {
    name,
    run: async () => {
      throw new Error(`${name} broke`);
    },
  };
}

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

describe("runShutdownSequence", () => {
  it("runs begin, early send with drain, final send, then teardown", async () => {
    const events: string[] = [];

    await runShutdownSequence({
      logger: noOpLogger,
      begin: [recording({ name: "begin", events })],
      earlySend: recording({ name: "earlySend", events }),
      drain: recording({ name: "drain", events }),
      finalSend: recording({ name: "finalSend", events }),
      teardown: [
        recording({ name: "teardownA", events }),
        recording({ name: "teardownB", events }),
      ],
    });

    expect(events).toEqual([
      "begin",
      "earlySend",
      "drain",
      "finalSend",
      "teardownA",
      "teardownB",
    ]);
  });

  it("keeps draining when the early send rejects", async () => {
    const events: string[] = [];
    let finishDrain!: () => void;
    const drained = new Promise<void>((resolve) => {
      finishDrain = resolve;
    });

    const outcome = runShutdownSequence({
      logger: noOpLogger,
      begin: [],
      earlySend: failing("earlySend"),
      drain: {
        name: "drain",
        run: async () => {
          await drained;
          events.push("drain");
        },
      },
      finalSend: recording({ name: "finalSend", events }),
      teardown: [recording({ name: "teardown", events })],
    }).catch((error: unknown) => error);
    await nextTurn();
    expect(events).toEqual([]);

    finishDrain();
    const error = await outcome;

    expect(events).toEqual(["drain", "finalSend", "teardown"]);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("earlySend");
  });

  it("runs every later step when one throws, then rejects naming it", async () => {
    const events: string[] = [];

    const outcome = runShutdownSequence({
      logger: noOpLogger,
      begin: [failing("listener"), recording({ name: "begin", events })],
      earlySend: recording({ name: "earlySend", events }),
      drain: recording({ name: "drain", events }),
      finalSend: failing("finalSend"),
      teardown: [
        failing("upstreams"),
        recording({ name: "hubDisconnect", events }),
      ],
    });

    await expect(outcome).rejects.toThrow(
      "Shutdown steps failed: listener, finalSend, upstreams",
    );
    expect(events).toEqual(["begin", "earlySend", "drain", "hubDisconnect"]);
  });
});
