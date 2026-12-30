import { v7 as uuidv7 } from "uuid";
import { format, Logger, transports, createLogger } from "winston";
import { Format } from "logform";
import { IncomingHttpHeaders } from "node:http";
import { Middleware } from "../http/middleware.js";

import LokiTransport from "winston-loki";
import { currentLogContext, runWithRequestId } from "./request-context.js";

export type LogLevel =
  | "error"
  | "warn"
  | "info"
  | "http"
  | "verbose"
  | "debug"
  | "silly";

const { combine, timestamp, label, printf, splat, metadata } = format;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

// Collapses "Authorization", "api-key", "API_KEY" to one form for matching.
export function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[-_]/g, "");
}

// Keys redacted by default for every logger, pre-normalized at module load.
// Only protects values under a sensitive *key* — envelopes logged under benign
// keys (`body`, `data`) must be shaped at the call site (loggableHttpError).
export const DEFAULT_REDACT_KEYS: ReadonlySet<string> = new Set(
  [
    "authorization",
    "cookie",
    "set-cookie",
    "token",
    "accessToken",
    "refreshToken",
    "idToken",
    "bearer",
    "apiKey",
    "password",
    "secret",
    "clientSecret",
    "sessionId",
    "session",
    "credential",
    "credentials",
    "privateKey",
    "env",
    "headers",
  ].map(normalizeKey),
);

// Catches unlisted fields like `githubToken` by default. Substrings match
// anywhere; suffixes only at the end, so `tokenCount`/`cacheKey` stay visible.
// Bare `key` is excluded on purpose (too noisy).
const REDACT_KEY_SUBSTRINGS = ["password", "secret", "credential", "creds"].map(
  normalizeKey,
);
const REDACT_KEY_SUFFIXES = ["token", "apikey"].map(normalizeKey);

// Shared matcher: an exact key in `normalizedKeys`, or one carrying a sensitive
// stem (a substring like `secret`, a suffix like `token`). Reused by the audit
// log's sanitizer so the two can't drift on what counts as a secret.
export function isSensitiveKey(
  key: string,
  normalizedKeys: ReadonlySet<string>,
): boolean {
  const nk = normalizeKey(key);
  if (normalizedKeys.has(nk)) {
    return true;
  }
  if (REDACT_KEY_SUBSTRINGS.some((stem) => nk.includes(stem))) {
    return true;
  }
  return REDACT_KEY_SUFFIXES.some((suffix) => nk.endsWith(suffix));
}

// Guards against runaway recursion: `seen` breaks cycles, depth bounds deep
// acyclic structures. Both replace the subtree wholesale, so neither leaks.
const MAX_REDACT_DEPTH = 20;

function redactValue(
  value: unknown,
  normalizedKeys: ReadonlySet<string>,
  seen: WeakSet<object>,
  depth: number,
): unknown {
  const isArray = Array.isArray(value);
  if (isArray || isPlainObject(value)) {
    if (seen.has(value)) {
      return "[Circular]";
    }
    if (depth >= MAX_REDACT_DEPTH) {
      return "[Truncated]";
    }
    if (isArray) {
      seen.add(value);
      const result = value.map((item) =>
        redactValue(item, normalizedKeys, seen, depth + 1),
      );
      seen.delete(value);
      return result;
    }
    return redactObjectInternal(value, normalizedKeys, seen, depth + 1);
  }
  return value;
}

// Recursive core. Assumes `normalizedKeys` is already normalized — only the hot
// path (buildLogger, normalized once) calls this directly.
function redactObjectInternal(
  obj: Record<string, unknown>,
  normalizedKeys: ReadonlySet<string>,
  seen: WeakSet<object>,
  depth: number,
): Record<string, unknown> {
  seen.add(obj);
  const result = Object.fromEntries(
    Object.entries(obj).map(([key, value]) => {
      if (isSensitiveKey(key, normalizedKeys)) {
        if (typeof value === "boolean") {
          return [key, value];
        }
        if (typeof value === "number" && normalizeKey(key).includes("count")) {
          return [key, value];
        }
        return [key, "[REDACTED]"];
      }
      return [key, redactValue(value, normalizedKeys, seen, depth)];
    }),
  );
  seen.delete(obj);
  return result;
}

// Public entry: normalizes the keys itself so it can't be called wrong.
export function redactObject(
  obj: Record<string, unknown>,
  keysToRedact: ReadonlySet<string>,
): Record<string, unknown> {
  const normalizedKeys = new Set([...keysToRedact].map(normalizeKey));
  return redactObjectInternal(obj, normalizedKeys, new WeakSet(), 0);
}

// Stamps the ambient log context (the request id entered by accessLogFor, plus
// any fields a product adds) on every log line emitted within that request's
// async chain. A field passed explicitly in metadata wins over the ambient one.
const injectLogContext: Format = format((info) => {
  const metadata = info["metadata"];
  if (isPlainObject(metadata)) {
    Object.entries(currentLogContext())
      .filter(([key]) => metadata[key] === undefined)
      .forEach(([key, value]) => {
        metadata[key] = value;
      });
  }
  return info;
})();

function redactSensitiveFields(normalizedKeys: ReadonlySet<string>): Format {
  return format((info) => {
    if (isPlainObject(info["metadata"])) {
      info["metadata"] = redactObjectInternal(
        info["metadata"],
        normalizedKeys,
        new WeakSet(),
        0,
      );
    }
    return info;
  })();
}

export interface TelemetryLogger extends Logger {
  get telemetry(): Logger;
  // Closes the logger and waits, up to timeoutMs, for telemetry already logged to reach Loki.
  flushAndClose(params: { timeoutMs: number }): Promise<void>;
}

// Resolves when `work` settles or after timeoutMs, whichever comes first; never rejects.
async function settleWithin(params: {
  work: Promise<unknown>;
  timeoutMs: number;
}): Promise<void> {
  const timers: NodeJS.Timeout[] = [];
  const deadline = new Promise<void>((resolve) => {
    timers.push(setTimeout(resolve, params.timeoutMs));
  });
  await Promise.race([
    params.work.then(
      () => undefined,
      () => undefined,
    ),
    deadline,
  ]);
  timers.forEach((id) => clearTimeout(id));
}

export interface TelemetryOptions {
  service: string;
  host: string;
  user: string;
  password: string;
  labels: Record<string, string>;
  // Optional: minimum log level mirrored from base logger to Loki (inclusive)
  // If not set, buildLogger's minTelemetryMirrorLevel or "error" is used
  minTelemetryMirrorLevel?: LogLevel;
}

// Output shape of the final formatter: human-readable lines for local
// development, JSON objects for production log aggregation.
export type LogFormat = "pretty" | "json";

// Callers pass their own NODE_ENV — toolkit-core never reads process.env.
export function logFormatForEnv(nodeEnv: string): LogFormat {
  return nodeEnv === "production" ? "json" : "pretty";
}

const prettyLogFormat = printf(
  ({ level, message, label, metadata, timestamp }) => {
    const metaString = metadata
      ? Object.entries(metadata)
          .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
          .join(" ")
      : "";
    return `${timestamp} [${label}] ${level.toUpperCase()}: ${message} ${metaString}`;
  },
);

const noOpTelemetryLogger = createLogger({ silent: true });

export const noOpLogger: TelemetryLogger = Object.assign(
  createLogger({ silent: true }),
  {
    telemetry: noOpTelemetryLogger,
    flushAndClose: async (): Promise<void> => {},
  },
);

export function buildLogger(
  props: {
    logLevel: string;
    label?: string;
    telemetry?: TelemetryOptions;
    redactKeys?: Set<string>;
    format?: LogFormat;
  } = { logLevel: "info" },
): TelemetryLogger {
  const { logLevel, label: loggerLabel, redactKeys } = props;
  const outputFormat =
    props.format === "json"
      ? format.json({ deterministic: false })
      : prettyLogFormat;
  // Always on: defaults plus any caller keys, normalized once here.
  const effectiveRedactKeys = new Set(DEFAULT_REDACT_KEYS);
  for (const key of redactKeys ?? []) {
    effectiveRedactKeys.add(normalizeKey(key));
  }
  const formats = [
    label({ label: loggerLabel }),
    timestamp(),
    splat(),
    metadata({ fillExcept: ["message", "level", "timestamp", "label"] }),
    injectLogContext,
    redactSensitiveFields(effectiveRedactKeys),
    outputFormat,
  ];
  const combinedFormat = combine(...formats);

  const baseLogger = createLogger({
    level: logLevel.toLowerCase(),
    format: combinedFormat,
    transports: [new transports.Console()],
  });

  if (!props.telemetry) {
    return Object.assign(baseLogger, {
      telemetry: noOpLogger,
      flushAndClose: async (): Promise<void> => {
        baseLogger.close();
      },
    });
  }

  function buildLokiTransport(
    telemetry: TelemetryOptions,
    componentLabel: string | undefined,
    level?: LogLevel,
  ): LokiTransport {
    return new LokiTransport({
      host: telemetry.host,
      basicAuth: `${telemetry.user}:${telemetry.password}`,
      labels: { ...telemetry.labels, component: componentLabel },
      json: true,
      // Otherwise winston-loki exits the process on SIGTERM once it flushes, cutting the
      // service's own graceful shutdown short; flushAndClose() below waits for Loki instead.
      gracefulShutdown: false,
      // Only set level if provided to avoid overriding defaults
      ...(level ? { level } : {}),
    });
  }

  // Create a Loki transport to mirror logs from the base logger
  // at or above the configured minimum level (default: error), so any logger
  // (including child loggers) sends those to telemetry.
  const mirrorLevel: LogLevel =
    props.telemetry.minTelemetryMirrorLevel ?? "error";
  const mirroringLoki = buildLokiTransport(
    props.telemetry,
    loggerLabel,
    mirrorLevel,
  );

  // Attach the mirroring Loki transport to the base logger's transports
  baseLogger.add(mirroringLoki);

  // Full telemetry logger for explicit structured telemetry logs
  const telemetryLogger = createLogger({
    level: logLevel.toLowerCase(),
    format: combinedFormat,
    transports: [buildLokiTransport(props.telemetry, loggerLabel)],
  });

  const originalClose = baseLogger.close.bind(baseLogger);
  // One close for both entry points; `pushes` are the Loki transports' final sends.
  const closing: { pushes: Promise<unknown> | null } = { pushes: null };
  const closeAll = (): Promise<unknown> => {
    if (closing.pushes) return closing.pushes;
    const pending = [
      ...telemetryLogger.transports,
      ...baseLogger.transports,
    ].map((transport): unknown => transport.close?.());
    telemetryLogger.close();
    originalClose();
    closing.pushes = Promise.allSettled(pending);
    return closing.pushes;
  };

  return Object.assign(baseLogger, {
    telemetry: telemetryLogger,
    close: (): Logger => {
      void closeAll();
      return baseLogger;
    },
    flushAndClose: (params: { timeoutMs: number }): Promise<void> =>
      settleWithin({ work: closeAll(), timeoutMs: params.timeoutMs }),
  });
}

// Redaction only cleans metadata, not message strings — so URLs logged in
// access lines need their own pass for secrets in the query (?access_token=…,
// OAuth ?code=…). `code` isn't caught by the key stems, hence the extra set.
const SENSITIVE_URL_PARAMS = new Set(["code"].map(normalizeKey));

// Nested URLs inspected below the top level. Deeper values that still carry a
// query are redacted whole: unbounded recursion lets a crafted URL overflow the
// stack inside the access log's `finish` handler.
const MAX_NESTED_URL_DEPTH = 2;

export function redactUrl(url: string): string {
  return redactUrlAtDepth({ url, depth: 0 });
}

function redactUrlAtDepth(params: { url: string; depth: number }): string {
  const { url, depth } = params;
  const queryStart = url.indexOf("?");
  if (queryStart === -1) {
    return url;
  }
  const path = url.slice(0, queryStart);
  const entries = [...new URLSearchParams(url.slice(queryStart + 1))].map(
    ([key, value]) => ({
      key,
      value,
      redacted: redactParam({ key, value, depth }),
    }),
  );
  if (entries.every(({ value, redacted }) => value === redacted)) {
    return url;
  }
  const query = new URLSearchParams(
    entries.map(({ key, redacted }) => [key, redacted]),
  );
  return `${path}?${query.toString()}`;
}

// A value can itself be a URL with secrets in its query, e.g. a login
// `redirect_uri` pointing at an OAuth callback that carries `?code=…`.
function redactParam(params: {
  key: string;
  value: string;
  depth: number;
}): string {
  const { key, value, depth } = params;
  if (
    isSensitiveKey(key, DEFAULT_REDACT_KEYS) ||
    SENSITIVE_URL_PARAMS.has(normalizeKey(key))
  ) {
    return "[REDACTED]";
  }
  if (!value.includes("?")) {
    return value;
  }
  if (depth >= MAX_NESTED_URL_DEPTH) {
    return "[REDACTED]";
  }
  return redactUrlAtDepth({ url: value, depth: depth + 1 });
}

export const REQUEST_ID_HEADER = "x-request-id";

export interface AccessLogRequest {
  method: string;
  originalUrl: string;
  headers: IncomingHttpHeaders;
}

export interface AccessLogResponse {
  statusCode: number;
  // eslint-disable-next-line review/no-same-type-params -- mirrors Node's ServerResponse.setHeader, which callers pass in
  setHeader(name: string, value: string): unknown;
  on(event: "finish", listener: () => void): unknown;
}

function extractRequestId(req: AccessLogRequest): string {
  const header = req.headers[REQUEST_ID_HEADER];
  const value = Array.isArray(header) ? header[0] : header;
  return value || uuidv7();
}

// Middleware to log requests and responses
export function accessLogFor(
  logger: Logger,
  ignore: { method: string; path: string }[] = [],
  level: LogLevel = "info",
): Middleware<AccessLogRequest, AccessLogResponse> {
  const primitiveIgnore = new Set(ignore.map((i) => `${i.method}:::${i.path}`));
  return function accessLog(req, res, next): void {
    const { method, originalUrl } = req;
    const requestId = extractRequestId(req);
    res.setHeader(REQUEST_ID_HEADER, requestId);

    // Ignored routes skip only the access-log line — the request id context
    // still wraps them so their downstream logs stay correlated.
    if (primitiveIgnore.has(`${method}:::${originalUrl}`)) {
      return runWithRequestId(requestId, next);
    }

    const start = Date.now();

    res.on("finish", () => {
      const duration = Date.now() - start;
      const requestUri = redactUrl(originalUrl);
      logger[level](
        `${method} ${requestUri} ${res.statusCode} - ${duration}ms`,
        {
          method,
          requestUri,
          responseCode: res.statusCode,
          duration,
          requestId,
        },
      );
    });

    runWithRequestId(requestId, next);
  };
}
