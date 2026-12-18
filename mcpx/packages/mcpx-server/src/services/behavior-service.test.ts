import { noOpLogger } from "@aigw/core/logging";
import { describe, it, expect, beforeEach } from "@jest/globals";
import {
  BehaviorService,
  McpxBehavior,
  McpxBehaviorFeatureFlags,
  McpxBehaviorPolicies,
} from "./behavior-service.js";
import { noOpAuditLogService } from "./audit-log/audit-log-service.stub.js";
import { AuditLogService } from "./audit-log/audit-log-service.js";
import { AuditLogEvent } from "../model/audit-log-type.js";
import { systemClock } from "@aigw/core/time";
import { behaviorDefaults } from "./behavior-service.stub.js";

// ===================== Helpers ==========================
// Keeps every logged event in memory instead of buffering it for persistence.
class RecordingAuditLogService extends AuditLogService {
  readonly events: AuditLogEvent[] = [];
  constructor() {
    super(
      systemClock,
      noOpLogger,
      {
        initialize: async () => {},
        persist: async () => {},
        persistFinal: async () => {},
        read: async () => [],
      },
      60_000,
    );
  }
  override log(event: AuditLogEvent): void {
    this.events.push(event);
  }
}

function initialValuesFrom(
  initialOverrides: Partial<
    McpxBehaviorFeatureFlags & McpxBehaviorPolicies
  > = {},
): McpxBehavior {
  const flat = { ...behaviorDefaults, ...initialOverrides };
  return {
    featureFlags: {
      strictnessRequired: flat.strictnessRequired,
      enableResourceCapability: flat.enableResourceCapability,
      enablePromptCapability: flat.enablePromptCapability,
      enableSkillScoping: flat.enableSkillScoping,
    },
    policies: {
      logLevel: flat.logLevel,
      stdioServersEnabled: flat.stdioServersEnabled,
      dockerInDockerEnabled: flat.dockerInDockerEnabled,
    },
  };
}

function createBehaviorService(
  initialOverrides: Partial<
    McpxBehaviorFeatureFlags & McpxBehaviorPolicies
  > = {},
): BehaviorService {
  return new BehaviorService(
    noOpAuditLogService,
    initialValuesFrom(initialOverrides),
    noOpLogger,
  );
}

// ===================== Tests ==========================
describe("BehaviorService", () => {
  describe("get", () => {
    it("returns the initial value for a given setting", () => {
      const service = createBehaviorService({ stdioServersEnabled: false });

      expect(service.get("stdioServersEnabled")).toBe(false);
    });

    it("returns the updated value after applyBehaviorSettings", () => {
      const service = createBehaviorService({
        enableResourceCapability: false,
      });

      service.applyBehaviorSettings({
        newValues: {
          featureFlags: {
            enableResourceCapability: true,
          },
          policies: { stdioServersEnabled: true, dockerInDockerEnabled: true },
        },
        timestamp: 1,
      });

      expect(service.get("enableResourceCapability")).toBe(true);
    });
  });

  describe("applyBehaviorSettings", () => {
    let behaviorService: BehaviorService;

    beforeEach(() => {
      behaviorService = createBehaviorService();
    });

    it("applies hub values over the initial values", () => {
      const applied = behaviorService.applyBehaviorSettings({
        newValues: {
          featureFlags: {
            enableResourceCapability: false,
          },
          policies: {
            stdioServersEnabled: false,
            dockerInDockerEnabled: false,
          },
        },
        timestamp: 1,
      });

      expect(applied).toBe(true);
      expect(behaviorService.get("stdioServersEnabled")).toBe(false);
      expect(behaviorService.get("dockerInDockerEnabled")).toBe(false);
    });

    it("drops a snapshot with a stale timestamp", () => {
      behaviorService.applyBehaviorSettings({
        newValues: {
          featureFlags: {
            enableResourceCapability: true,
          },
          policies: { stdioServersEnabled: true, dockerInDockerEnabled: true },
        },
        timestamp: 100,
      });

      const applied = behaviorService.applyBehaviorSettings({
        newValues: {
          featureFlags: {
            enableResourceCapability: false,
          },
          policies: {
            stdioServersEnabled: false,
            dockerInDockerEnabled: false,
          },
        },
        timestamp: 50,
      });

      expect(applied).toBe(false);
      expect(behaviorService.get("enableResourceCapability")).toBe(true);
    });

    it("accepts a snapshot with a newer timestamp", () => {
      behaviorService.applyBehaviorSettings({
        newValues: {
          featureFlags: {
            enableResourceCapability: true,
          },
          policies: { stdioServersEnabled: true, dockerInDockerEnabled: true },
        },
        timestamp: 100,
      });

      const applied = behaviorService.applyBehaviorSettings({
        newValues: {
          featureFlags: {
            enableResourceCapability: false,
          },
          policies: { stdioServersEnabled: true, dockerInDockerEnabled: true },
        },
        timestamp: 200,
      });

      expect(applied).toBe(true);
      expect(behaviorService.get("enableResourceCapability")).toBe(false);
    });
  });

  describe("behavior_updated audit row", () => {
    const changed = {
      featureFlags: { enableResourceCapability: true },
      policies: { stdioServersEnabled: true, dockerInDockerEnabled: true },
    };

    it("records nothing at construction", () => {
      const auditLog = new RecordingAuditLogService();

      new BehaviorService(auditLog, initialValuesFrom(), noOpLogger);

      expect(auditLog.events).toEqual([]);
    });

    it("records a snapshot that changes a setting, then not the same snapshot again", () => {
      const auditLog = new RecordingAuditLogService();
      const service = new BehaviorService(
        auditLog,
        initialValuesFrom(),
        noOpLogger,
      );

      service.applyBehaviorSettings({ newValues: changed, timestamp: 1 });
      expect(auditLog.events.map((e) => e.eventType)).toEqual([
        "behavior_updated",
      ]);

      const applied = service.applyBehaviorSettings({
        newValues: changed,
        timestamp: 2,
      });
      expect(applied).toBe(true);
      expect(auditLog.events).toHaveLength(1);
    });

    it("records nothing for a snapshot equal to the initial values", () => {
      const auditLog = new RecordingAuditLogService();
      const service = new BehaviorService(
        auditLog,
        initialValuesFrom({ enableResourceCapability: true }),
        noOpLogger,
      );

      const applied = service.applyBehaviorSettings({
        newValues: changed,
        timestamp: 1,
      });

      expect(applied).toBe(true);
      expect(auditLog.events).toEqual([]);
    });
  });
});
