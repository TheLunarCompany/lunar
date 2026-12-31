import { Logger } from "winston";
import path from "path";
import { systemClock } from "@aigw/core/time";
import { FileConfigStore } from "../config.js";
import { env } from "../env.js";
import { FileAuditLogPersistence } from "./audit-log/audit-log-persistence.js";
import { DiskTokenStore } from "./disk-token-store.js";
import { FileServerConfigManager } from "./server-config-manager.js";

export type PersonalResources = {
  configStore: FileConfigStore;
  tokenStore: DiskTokenStore;
  serverConfigManager: FileServerConfigManager;
  auditLogPersistence: FileAuditLogPersistence;
};

export function buildPersonalResources(
  logger: Logger,
): PersonalResources | undefined {
  if (env.IS_ENTERPRISE) return undefined;
  return {
    configStore: new FileConfigStore(env.APP_CONFIG_PATH),
    tokenStore: new DiskTokenStore(
      path.join(process.cwd(), ".mcpx", "tokens"),
      logger,
    ),
    serverConfigManager: new FileServerConfigManager(
      path.resolve(env.SERVERS_CONFIG_PATH),
      logger,
    ),
    auditLogPersistence: new FileAuditLogPersistence(
      env.AUDIT_LOG_DIR,
      env.AUDIT_LOG_RETENTION_HOURS,
      systemClock,
      logger.child({ component: "AuditLogPersistence" }),
    ),
  };
}
