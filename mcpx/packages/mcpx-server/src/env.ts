import { createEnv } from "@aigw/core/config";
import { stripTrailingSlash } from "@mcpx/toolkit-core/oauth";
import dotenv from "dotenv";
import path from "path";
import { z } from "zod/v4";

// Only load .env outside tests. Jest sets JEST_WORKER_ID; IT runs preload via
// dotenv-cli. Loading here would leak .env into tests and override their setup.
if (process.env["NODE_ENV"] !== "test" && !process.env["JEST_WORKER_ID"]) {
  dotenv.config();
}

/*
 * Enum of allowed tags for log hiding
 * Users can specify these tags in the LOG_HIDE_TAGS env variable to hide specific logs
 * However the usage of these tags is determined by the application logic.
 * NOTE: Candidate should be chosen carefully to avoid accidental hiding of important logs.
 * Generally, these should be repetitive logs that can clutter log files.
 * They are probably already in debug level, if not, that is a flag.
 */
export enum AllowedLogHideTagsEnum {
  CLIENT_ACCESS_LOG = "client-access-log",
  AUDIT_LOG_PERSISTENCE = "audit-log-persistence",
  DETAILED_TOOL_LISTINGS = "detailed-tool-listings",
}

// Based on Tiktoken's supported encodings
export enum TokenizerEncoding {
  CL100K_BASE = "cl100k_base",
  O200K_BASE = "o200k_base",
  P50K_BASE = "p50k_base",
  P50K_EDIT = "p50k_edit",
  R50K_BASE = "r50k_base",
}
export const DEFAULT_TOKENIZER_ENCODING = TokenizerEncoding.CL100K_BASE;

/*
 * == HELPER FUNCTIONS ==
 */
const parseToArray = (s: string): string[] => {
  const trimmed = s.trim();
  if (!trimmed) return [];
  return trimmed.split(/[,\s]+/).filter(Boolean);
};

const commaSeparatedStringArraySchema = z
  .string()
  .optional()
  .transform((val) => (val === undefined ? undefined : parseToArray(val)))
  .refine(
    (arr) => arr === undefined || arr.every((v) => typeof v === "string"),
    "Values must be strings",
  );

export const logLevelSchema = z.enum([
  "error",
  "warn",
  "info",
  "http",
  "verbose",
  "debug",
  "silly",
]);

// Server configs can name any env var to read (fromEnv); these never reach a target server.
export const ENV_VARS_HIDDEN_FROM_TARGET_SERVERS: ReadonlySet<string> = new Set(
  ["MCPX_RUNTIME_CREDENTIAL"],
);

/*
 * == ENV SCHEMA DEFINITION ===
 */
const envSchema = z
  .object({
    NODE_ENV: z
      .enum(["development", "production", "test"])
      .default("development"),
    LOG_LEVEL: logLevelSchema.default("info"),
    ACCESS_LOG_LEVEL: logLevelSchema.default("debug"),
    LOG_HIDE_TAGS: commaSeparatedStringArraySchema.transform((array) =>
      z.array(z.enum(AllowedLogHideTagsEnum)).parse(array || []),
    ),
    AUTH_KEY: z.string().optional(),
    MCPX_PORT: z.coerce.number().default(9523),
    // 65s keeps a gateway called ~once a minute on one socket (Node's 5s reconnected every call).
    HTTP_KEEP_ALIVE_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(65_000),
    // Kill switch for the cached DNS lookups on outbound fetch.
    ENABLE_UPSTREAM_DNS_CACHE: z.stringbool().default(true),
    PING_INTERVAL_MS: z.coerce.number().default(5000),
    // How long a dropped notification stream may stay down before the session
    // is flagged unresponsive. Covers the SDK's two reconnect attempts
    // (1s + 1.5s) plus network slack. 0 disables the grace period.
    NOTIFICATION_STREAM_RECONNECT_GRACE_MS: z.coerce.number().default(15_000),
    DOWNSTREAM_KEEPALIVE_INTERVAL_MS: z.coerce.number().default(25000),
    PROBE_CLIENTS_GRACE_LIVENESS_PERIOD_MS: z.coerce.number().default(10000),
    AGENT_SESSION_TTL_MIN: z.coerce.number().default(30),
    KEEPALIVE_SWEEP_INTERVAL_MIN: z.coerce.number().default(1),
    // Consecutive missed pings before a session is reaped.
    PING_MAX_CONSECUTIVE_TIMEOUTS: z.coerce.number().default(3),
    // Minutes an offline agent shows on the dashboard before aging out.
    AGENT_DISCONNECTED_RETENTION_MIN: z.coerce.number().default(60),
    ENABLE_CONTROL_PLANE_STREAMING: z.stringbool().default(true),
    ENABLE_CONTROL_PLANE_REST: z.stringbool().default(true),
    HUB_WS_URL: z.string().default("ws://127.0.0.1:3030"),
    ENABLE_METRICS: z.stringbool().default(true),
    SERVE_METRICS_PORT: z.coerce.number().default(3000),
    UI_PORT: z.coerce.number().optional().default(5173),
    UI_URL: z.string().optional().default("http://127.0.0.1:5173"),
    APP_CONFIG_PATH: z.string().default("config/app.yaml"),
    SERVERS_CONFIG_PATH: z.string().default("config/mcp.json"),
    READ_TARGET_SERVERS_FROM_FILE: z.stringbool().default(true),
    OAUTH_DISCOVERY_TIMEOUT_MILLIS: z.coerce.number().default(3000),
    // Off → DCR even when the AS supports CIMD (AS can't reach MCPX_SERVER_URL).
    CIMD_ENABLED: z.stringbool().default(true),
    DIND_ENABLED: z.stringbool().default(false),
    LOKI_HOST: z.string().default("log-collector-dev.lunar.dev"),
    LOKI_USER: z.string().default(""),
    LOKI_PASSWORD: z.string().default(""),
    VERSION: z.string(),
    INSTANCE_ID: z.string(),
    // Proves the pod's tenant to the Hub; set on multi-tenant installs only.
    MCPX_RUNTIME_CREDENTIAL: z.string().optional(),
    MCPX_MODE: z.enum(["personal", "owner-pinned"]).default("personal"),
    INSTANCE_KEY: z.string().optional(), // setupOwnerId of this pod in owner-pinned mode
    INSTANCE_NAME: z.string().optional(), // In enterprise mode, this would be filled in with the user's full name
    LUNAR_TELEMETRY: z.stringbool().default(true),
    LUNAR_API_KEY: z.string().default(""),
    AUDIT_LOG_FLUSH_INTERVAL_IN_SEC: z.coerce.number().default(5),
    AUDIT_LOG_DIR: z.string().default(path.join(process.cwd(), "audit-logs")),
    AUDIT_LOG_RETENTION_HOURS: z.coerce.number().default(336),
    ENABLE_AUDIT_LOG: z.stringbool().default(true),
    ALLOWED_IP_RANGES: commaSeparatedStringArraySchema,
    CORS_ORIGINS: commaSeparatedStringArraySchema.optional(),
    OAUTH_CALLBACK_BASE_URL: z.string().optional(),
    ENFORCE_HUB_CONNECTION: z.stringbool().default(false),
    USAGE_STATS_INTERVAL_MS: z.coerce.number().default(60000),
    TOOL_CALL_BATCH_INTERVAL_MS: z.coerce.number().default(10000),
    MCPX_SHUTDOWN_GRACE_SECONDS: z.coerce
      .number()
      .int()
      .min(20)
      .max(55)
      .default(30),
    CONNECTION_TIMEOUT_MS: z.coerce.number().default(180000),
    // Per-attempt connection timeout for the Hub socket.
    HUB_CONNECTION_TIMEOUT_MS: z.coerce.number().default(20000),
    // Max delay between reconnect attempts; caps the jittered backoff.
    HUB_RECONNECT_DELAY_MAX_MS: z.coerce.number().default(10000),
    // Cap for the same backoff when the Hub drops us after connect but before the handshake completes.
    HUB_HANDSHAKE_RETRY_DELAY_MAX_MS: z.coerce.number().default(300000),
    UPSTREAM_PING_INTERVAL_MS: z.coerce.number().default(30_000),
    UPSTREAM_PING_TIMEOUT_MS: z.coerce.number().default(10_000),
    // Consecutive failures (pings and tool calls) before a server is declared unreachable.
    UPSTREAM_PING_FAILURE_THRESHOLD: z.coerce.number().int().min(1).default(3),
    UPSTREAM_RECONNECT_BASE_DELAY_MS: z.coerce.number().default(30_000),
    STDIO_INHERIT_PROCESS_ENV: z.stringbool().default(false),
    // Policy gate: when false, stdio MCP servers are not allowed (UI add is
    // rejected and spawning is blocked). Default false.
    ENABLE_STDIO_MCP_SERVERS: z.stringbool().default(false),
    TOKENIZER_ENCODING: z
      .enum(TokenizerEncoding)
      .default(DEFAULT_TOKENIZER_ENCODING),
    // Only sandbox-analysis pods load the tokenizer; other instances skip it.
    IS_SANDBOX_ANALYSIS: z.stringbool().default(false),
    STRICTNESS_REQUIRED: z.stringbool().default(false),
    ENABLE_PROMPT_CAPABILITY: z.stringbool().default(false),
    ENABLE_RESOURCE_CAPABILITY: z.stringbool().default(false),
    // Capability scoping via enabled skills instead of permissions+toolGroups.
    ENABLE_SKILL_SCOPING: z.stringbool().default(false),
    LOG_REDACT_KEYS: commaSeparatedStringArraySchema.default(["env"]),
    LLM_REQUEST_TIMEOUT_MS: z.coerce.number().default(20000),
    // Trailing slash stripped so consumers can safely append a path.
    MCPX_SERVER_URL: z
      .string()
      .default("http://127.0.0.1:9523")
      .transform(stripTrailingSlash),
    MCPX_AUTH_JWKS_URI: z
      .string()
      .optional()
      .describe(
        "JWKS endpoint injected into hosted MCP server child processes",
      ),
    MCPX_AUTH_JWT_ISSUER: z
      .string()
      .optional()
      .describe("JWT issuer injected into hosted MCP server child processes"),
    MCPX_AUTH_JWT_AUDIENCE: z
      .string()
      .optional()
      .describe("JWT audience injected into hosted MCP server child processes"),
  })
  .refine(
    (parsed) =>
      parsed.MCPX_MODE !== "owner-pinned" ||
      Boolean(parsed.INSTANCE_KEY?.trim()),
    {
      path: ["INSTANCE_KEY"],
      message: "owner-pinned mode requires INSTANCE_KEY (setupOwnerId)",
    },
  )
  .transform((parsed) => ({
    ...parsed,
    IS_ENTERPRISE: parsed.MCPX_MODE !== "personal",
  }));

const NON_SECRET_KEYS = [
  "LOG_LEVEL",
  "ACCESS_LOG_LEVEL",
  "LOG_HIDE_TAGS",
  "MCPX_PORT",
  "PING_INTERVAL_MS",
  "NOTIFICATION_STREAM_RECONNECT_GRACE_MS",
  "DOWNSTREAM_KEEPALIVE_INTERVAL_MS",
  "PROBE_CLIENTS_GRACE_LIVENESS_PERIOD_MS",
  "AGENT_SESSION_TTL_MIN",
  "KEEPALIVE_SWEEP_INTERVAL_MIN",
  "PING_MAX_CONSECUTIVE_TIMEOUTS",
  "AGENT_DISCONNECTED_RETENTION_MIN",
  "ENABLE_CONTROL_PLANE_STREAMING",
  "ENABLE_CONTROL_PLANE_REST",
  "HUB_WS_URL",
  "DIND_ENABLED",
  "ENABLE_METRICS",
  "SERVE_METRICS_PORT",
  "UI_PORT",
  "UI_URL",
  "APP_CONFIG_PATH",
  "SERVERS_CONFIG_PATH",
  "READ_TARGET_SERVERS_FROM_FILE",
  "OAUTH_DISCOVERY_TIMEOUT_MILLIS",
  "CIMD_ENABLED",
  "VERSION",
  "INSTANCE_ID",
  "MCPX_MODE",
  "INSTANCE_KEY",
  "INSTANCE_NAME",
  "LUNAR_TELEMETRY",
  "AUDIT_LOG_FLUSH_INTERVAL_IN_SEC",
  "AUDIT_LOG_DIR",
  "AUDIT_LOG_RETENTION_HOURS",
  "ENABLE_AUDIT_LOG",
  "ALLOWED_IP_RANGES",
  "CORS_ORIGINS",
  "OAUTH_CALLBACK_BASE_URL",
  "ENFORCE_HUB_CONNECTION",
  "USAGE_STATS_INTERVAL_MS",
  "TOOL_CALL_BATCH_INTERVAL_MS",
  "MCPX_SHUTDOWN_GRACE_SECONDS",
  "CONNECTION_TIMEOUT_MS",
  "HUB_CONNECTION_TIMEOUT_MS",
  "HUB_RECONNECT_DELAY_MAX_MS",
  "HUB_HANDSHAKE_RETRY_DELAY_MAX_MS",
  "UPSTREAM_PING_INTERVAL_MS",
  "UPSTREAM_PING_TIMEOUT_MS",
  "UPSTREAM_PING_FAILURE_THRESHOLD",
  "UPSTREAM_RECONNECT_BASE_DELAY_MS",
  "STDIO_INHERIT_PROCESS_ENV",
  "ENABLE_STDIO_MCP_SERVERS",
  "TOKENIZER_ENCODING",
  "IS_SANDBOX_ANALYSIS",
  "IS_ENTERPRISE",
  "STRICTNESS_REQUIRED",
  "ENABLE_PROMPT_CAPABILITY",
  "ENABLE_RESOURCE_CAPABILITY",
  "ENABLE_SKILL_SCOPING",
  "LOG_REDACT_KEYS",
  "LLM_REQUEST_TIMEOUT_MS",
  "MCPX_SERVER_URL",
  "MCPX_AUTH_JWKS_URI",
  "MCPX_AUTH_JWT_ISSUER",
  "MCPX_AUTH_JWT_AUDIENCE",
  "HTTP_KEEP_ALIVE_TIMEOUT_MS",
  "ENABLE_UPSTREAM_DNS_CACHE",
] as const;

export const { env, getEnv, resetEnv, redactEnv } = createEnv(
  envSchema,
  NON_SECRET_KEYS,
);
