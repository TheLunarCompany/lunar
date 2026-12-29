import { noOpLogger } from "@aigw/core/logging";
import { HubEmitSocketAdapter } from "./saved-setups-client.js";
import { FINAL_ACK_TIMEOUT_MS } from "./shutdown-budget.js";
import {
  createAckedToolCallSend,
  createToolCallBatcher,
  ToolCallEmitTarget,
} from "./tool-call-batcher.js";

type AckBehavior = "success" | "failure" | "reject";

class FakeSocket implements HubEmitSocketAdapter {
  emits: { event: string; envelope: unknown }[] = [];
  ackedEmits: {
    event: string;
    envelope: unknown;
    options?: { timeoutMs?: number };
  }[] = [];

  constructor(private ackBehavior: AckBehavior = "success") {}

  emit(event: string, envelope: unknown): void {
    this.emits.push({ event, envelope });
  }

  async emitWithAck(
    event: string,
    envelope: unknown,
    options?: { timeoutMs?: number },
  ): Promise<unknown> {
    this.ackedEmits.push({ event, envelope, options });
    if (this.ackBehavior === "reject") throw new Error("ack timed out");
    if (this.ackBehavior === "failure") {
      return { success: false, error: "hub refused" };
    }
    return { success: true };
  }
}

const event = {
  timestamp: new Date("2026-01-01T00:00:00Z"),
  serverName: "srv",
  toolName: "tool",
  durationMs: 5,
  errorType: null,
};

function batcherWith(params: {
  emitSocket?: ToolCallEmitTarget;
  ackSocket?: FakeSocket | null;
  waitForAckSocket?: (p: { timeoutMs: number }) => Promise<FakeSocket | null>;
}) {
  const { emitSocket = null, ackSocket = null } = params;
  const batcher = createToolCallBatcher({
    logger: noOpLogger,
    intervalMs: 60_000,
    getEmitTarget: () => emitSocket,
  });
  const sendAcked = createAckedToolCallSend({
    logger: noOpLogger,
    waitForAckSocket: params.waitForAckSocket ?? (async () => ackSocket),
  });
  return { batcher, sendAcked };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("tool-call batcher and its acked send", () => {
  it("periodic flush emits without ack", async () => {
    const socket = new FakeSocket();
    const { batcher } = batcherWith({ emitSocket: socket, ackSocket: socket });
    batcher.add([event]);
    await batcher.shutdown();
    expect(socket.emits.map((e) => e.event)).toEqual(["tool-call-batch"]);
    expect(socket.ackedEmits).toEqual([]);
  });

  it("unacked flush with no raw socket does nothing and does not throw", async () => {
    const { batcher } = batcherWith({});
    batcher.add([event]);
    await expect(batcher.shutdown()).resolves.toBeUndefined();
  });

  it("unacked flush emits on the raw socket even with no ack socket", async () => {
    const socket = new FakeSocket();
    const { batcher } = batcherWith({ emitSocket: socket, ackSocket: null });
    batcher.add([event]);
    await batcher.shutdown();
    expect(socket.emits.map((e) => e.event)).toEqual(["tool-call-batch"]);
  });

  it("a size flush on a socket that won't reconnect keeps its rows instead of emitting them", async () => {
    const { batcher } = batcherWith({ emitSocket: "hold" });
    batcher.add(Array.from({ length: 100 }, () => event));
    await batcher.shutdown();
    expect(batcher.pendingCount).toBe(100);
  });

  it("rows kept on a socket that won't reconnect go out with the final acked send", async () => {
    const socket = new FakeSocket();
    const target: { value: ToolCallEmitTarget } = { value: "hold" };
    const batcher = createToolCallBatcher({
      logger: noOpLogger,
      intervalMs: 60_000,
      getEmitTarget: () => target.value,
    });
    const sendAcked = createAckedToolCallSend({
      logger: noOpLogger,
      waitForAckSocket: async () => socket,
    });
    batcher.add([event]);
    await batcher.shutdown();
    expect(socket.emits).toEqual([]);

    await batcher.flushNow(sendAcked);
    expect(socket.emits).toEqual([]);
    expect(socket.ackedEmits).toHaveLength(1);
    expect(batcher.pendingCount).toBe(0);
  });

  it("acked flush uses emitWithAck with a 5000 ms timeout", async () => {
    const socket = new FakeSocket();
    const { batcher, sendAcked } = batcherWith({
      emitSocket: socket,
      ackSocket: socket,
    });
    batcher.add([event]);
    await batcher.flushNow(sendAcked);
    expect(FINAL_ACK_TIMEOUT_MS).toBe(5000);
    expect(socket.emits).toEqual([]);
    expect(socket.ackedEmits).toHaveLength(1);
    expect(socket.ackedEmits[0]?.event).toBe("tool-call-batch");
    expect(socket.ackedEmits[0]?.options?.timeoutMs).toBeGreaterThan(4_900);
    expect(socket.ackedEmits[0]?.options?.timeoutMs).toBeLessThanOrEqual(5000);
  });

  it("acked flush waits for the Hub to authenticate, then sends with ack", async () => {
    const socket = new FakeSocket();
    const asked: number[] = [];
    const { batcher, sendAcked } = batcherWith({
      emitSocket: socket,
      waitForAckSocket: async ({ timeoutMs }) => {
        asked.push(timeoutMs);
        await delay(150);
        return socket;
      },
    });
    batcher.add([event]);
    await batcher.flushNow(sendAcked);
    expect(asked).toEqual([5000]);
    expect(socket.emits).toEqual([]);
    expect(socket.ackedEmits).toHaveLength(1);
    // The wait and the ack share one 5s budget.
    expect(socket.ackedEmits[0]?.options?.timeoutMs).toBeLessThanOrEqual(4_900);
  });

  it("acked flush keeps the batch when the Hub doesn't come back, for a later send", async () => {
    const socket = new FakeSocket();
    const answers: (FakeSocket | null)[] = [null, socket];
    const { batcher, sendAcked } = batcherWith({
      emitSocket: socket,
      waitForAckSocket: async () => answers.shift() ?? null,
    });
    batcher.add([event]);

    await batcher.flushNow(sendAcked);
    expect(socket.ackedEmits).toEqual([]);

    await batcher.flushNow(sendAcked);
    expect(socket.ackedEmits).toHaveLength(1);
    const sent = socket.ackedEmits[0]?.envelope as {
      payload: { events: unknown[] };
    };
    expect(sent.payload.events).toHaveLength(1);
  });

  it("acked flush sends no plain copy when the Hub doesn't come back", async () => {
    const socket = new FakeSocket();
    const { batcher, sendAcked } = batcherWith({
      emitSocket: socket,
      ackSocket: null,
    });
    batcher.add([event]);
    await expect(batcher.flushNow(sendAcked)).resolves.toBeUndefined();
    expect(socket.emits).toEqual([]);
    expect(socket.ackedEmits).toEqual([]);
  });

  describe("acked flush that cannot be confirmed", () => {
    const cases: { name: string; socket: FakeSocket | null }[] = [
      { name: "no socket", socket: null },
      { name: "a failure ack", socket: new FakeSocket("failure") },
      { name: "a rejected emitWithAck", socket: new FakeSocket("reject") },
    ];
    it.each(cases)("resolves with $name and keeps working", async (c) => {
      const { batcher, sendAcked } = batcherWith({ ackSocket: c.socket });
      batcher.add([event]);
      await expect(batcher.flushNow(sendAcked)).resolves.toBeUndefined();
      batcher.add([event]);
      await expect(batcher.flushNow(sendAcked)).resolves.toBeUndefined();
      if (c.socket) expect(c.socket.ackedEmits).toHaveLength(2);
    });
  });
});
