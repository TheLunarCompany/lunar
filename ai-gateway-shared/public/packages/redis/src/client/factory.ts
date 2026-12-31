import { createClient, createCluster } from "redis";
import { Logger } from "winston";

export type RedisClient =
  | ReturnType<typeof createClient>
  | ReturnType<typeof createCluster>;

export interface RedisConnectionOptions {
  // Fail commands while disconnected instead of queueing them until the connection is back.
  disableOfflineQueue?: boolean;
  commandsQueueMaxLength?: number;
  socket?: {
    reconnectStrategy?: (
      retries: number,
      cause: Error,
    ) => number | false | Error;
  };
  // Optional per-client throttle; existing callers retain their logging behavior.
  errorLogIntervalMs?: number;
}

// For a caller that connects on its own schedule, for example in the background behind a readiness check.
export function buildRedisClient(
  redisUrl: string,
  isCluster: boolean,
  logger: Logger,
  options: RedisConnectionOptions = {},
): RedisClient {
  const { errorLogIntervalMs = 0, ...clientOptions } = options;
  const diagnostic = { nextErrorLogAt: 0 };
  const redisClient: RedisClient = isCluster
    ? createCluster({ rootNodes: [{ url: redisUrl }], defaults: clientOptions })
    : createClient({ url: redisUrl, ...clientOptions });

  redisClient.on("error", (err) => {
    const now = Date.now();
    if (now >= diagnostic.nextErrorLogAt) {
      diagnostic.nextErrorLogAt = now + errorLogIntervalMs;
      logger.error("Redis Client Error", err);
    }
  });
  redisClient.on("ready", () => {
    logger.info("Redis client connected", { isCluster });
  });

  return redisClient;
}

export async function createRedisClient(
  redisUrl: string,
  isCluster: boolean,
  logger: Logger,
): Promise<RedisClient> {
  const redisClient = buildRedisClient(redisUrl, isCluster, logger);
  await redisClient.connect();
  return redisClient;
}
