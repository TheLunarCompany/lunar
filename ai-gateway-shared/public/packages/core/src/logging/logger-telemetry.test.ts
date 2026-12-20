import {
  createServer,
  IncomingMessage,
  Server,
  ServerResponse,
} from "node:http";
import { AddressInfo, Socket } from "node:net";
import LokiTransport from "winston-loki";
import { buildLogger, TelemetryOptions } from "./logger.js";

function telemetryFor(host: string): TelemetryOptions {
  return {
    service: "core-test",
    host,
    user: "",
    password: "",
    labels: { app: "core-test" },
  };
}

// A stand-in for Loki: records each push body, and answers it only when `answer` is set.
async function startLokiStub(params: { answer: boolean }): Promise<{
  host: string;
  bodies: string[];
  stop: () => Promise<void>;
}> {
  const bodies: string[] = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer(
    (req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        bodies.push(Buffer.concat(chunks).toString("utf8"));
        if (params.answer) res.writeHead(204).end();
      });
    },
  );
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    host: `http://127.0.0.1:${port}`,
    bodies,
    stop: async (): Promise<void> => {
      sockets.forEach((socket) => socket.destroy());
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("buildLogger with telemetry", () => {
  it("adds no SIGTERM listener, so a SIGTERM leaves the service's own shutdown in charge", async () => {
    // Nothing listens here; the test never waits for a push to land.
    const telemetry = telemetryFor("http://127.0.0.1:9");
    const before = process.listenerCount("SIGTERM");

    const logger = buildLogger({ logLevel: "info", telemetry });
    const afterLogger = process.listenerCount("SIGTERM");

    // A Loki transport left on its defaults does register one, which is what the logger avoids.
    const defaultTransport = new LokiTransport({
      host: telemetry.host,
      batching: false,
    });
    const afterDefaultTransport = process.listenerCount("SIGTERM");

    logger.close();
    await defaultTransport.close();

    expect(afterLogger).toBe(before);
    expect(afterDefaultTransport).toBeGreaterThan(before);
  });

  it("flushAndClose resolves only after Loki has the lines logged before it", async () => {
    const loki = await startLokiStub({ answer: true });
    const logger = buildLogger({
      logLevel: "info",
      telemetry: telemetryFor(loki.host),
    });

    logger.error("shutdown step failed: last-line-marker");
    await logger.flushAndClose({ timeoutMs: 5_000 });
    const received = loki.bodies.join("\n");
    await loki.stop();

    expect(received).toContain("last-line-marker");
  });

  it("flushAndClose gives up after timeoutMs when Loki does not answer", async () => {
    const loki = await startLokiStub({ answer: false });
    const logger = buildLogger({
      logLevel: "info",
      telemetry: telemetryFor(loki.host),
    });

    logger.error("a line Loki never acknowledges");
    const started = Date.now();
    await logger.flushAndClose({ timeoutMs: 300 });
    const elapsedMs = Date.now() - started;
    await loki.stop();

    expect(elapsedMs).toBeGreaterThanOrEqual(250);
    expect(elapsedMs).toBeLessThan(2_000);
  });

  it("flushAndClose resolves at once for a logger without telemetry", async () => {
    const logger = buildLogger({ logLevel: "info" });

    await expect(
      logger.flushAndClose({ timeoutMs: 5_000 }),
    ).resolves.toBeUndefined();
  });
});
