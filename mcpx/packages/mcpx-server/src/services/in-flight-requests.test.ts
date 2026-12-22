import { noOpLogger } from "@aigw/core/logging";
import { InFlightRequests } from "./in-flight-requests.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("InFlightRequests", () => {
  const make = () => new InFlightRequests({ logger: noOpLogger });

  it("drain resolves at once when nothing is in flight", async () => {
    expect(await make().drain({ timeoutMs: 500 })).toEqual({ remaining: 0 });
  });

  it("drain resolves when the last request leaves", async () => {
    const inFlight = make();
    const leaveA = inFlight.enter();
    const leaveB = inFlight.enter();
    setTimeout(leaveA, 20);
    setTimeout(leaveB, 20);
    const started = Date.now();
    const result = await inFlight.drain({ timeoutMs: 1000 });
    expect(result).toEqual({ remaining: 0 });
    expect(Date.now() - started).toBeLessThan(500);
  });

  it("drain resolves at the timeout with the count still running", async () => {
    const inFlight = make();
    inFlight.enter();
    expect(await inFlight.drain({ timeoutMs: 50 })).toEqual({ remaining: 1 });
  });

  it("leave is idempotent", () => {
    const inFlight = make();
    const leave = inFlight.enter();
    leave();
    leave();
    expect(inFlight.count).toBe(0);
  });

  it("a second leave does not release another request", async () => {
    const inFlight = make();
    const leaveA = inFlight.enter();
    inFlight.enter();
    leaveA();
    leaveA();
    expect(inFlight.count).toBe(1);
    await sleep(0);
  });
});
