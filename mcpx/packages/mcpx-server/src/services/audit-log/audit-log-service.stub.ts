import { systemClock } from "@aigw/core/time";
import { AuditLogEvent } from "../../model/audit-log-type.js";
import { AuditLogPersistence } from "./audit-log-persistence.js";
import { AuditLogService } from "./audit-log-service.js";
import { noOpLogger } from "@aigw/core/logging";

// ====================== noOp stub for tests ======================
const _noOpPersistence: AuditLogPersistence = {
  initialize: async () => {},
  persist: async () => {},
  persistFinal: async () => {},
  read: async () => [],
};

class NoOpAuditLogService extends AuditLogService {
  override log(_event: AuditLogEvent): void {}
}

export const noOpAuditLogService: AuditLogService = new NoOpAuditLogService(
  systemClock,
  noOpLogger,
  _noOpPersistence,
  24 * 60 * 60 * 1000,
);
