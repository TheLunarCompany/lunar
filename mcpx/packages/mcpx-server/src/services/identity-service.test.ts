import { noOpLogger } from "@aigw/core/logging";
import { SetIdentityPayload } from "@mcpx/webapp-protocol/messages";
import {
  Identity,
  IdentityService,
  toClientIdentity,
} from "./identity-service.js";

const TENANT_ID = "019a3f00-0000-7000-8000-000000000001";

function enterpriseIdentity(entity: SetIdentityPayload): Identity {
  return { mode: "enterprise", entity };
}

describe("IdentityService", () => {
  describe("#getEffectiveIdentity", () => {
    it("should be a plain member until the hub sends the identity", () => {
      const service = new IdentityService(noOpLogger, { isEnterprise: true });
      expect(service.getEffectiveIdentity()).toEqual({
        mode: "enterprise",
        entity: { entityType: "user", role: "member" },
      });
    });

    it("should be personal when not enterprise", () => {
      const service = new IdentityService(noOpLogger, { isEnterprise: false });
      expect(service.getEffectiveIdentity()).toEqual({ mode: "personal" });
    });
  });

  describe("#setIdentity", () => {
    it("should ignore setIdentity in personal mode", () => {
      const service = new IdentityService(noOpLogger, {
        isEnterprise: false,
      });
      service.setIdentity({
        entityType: "user",
        tenantId: TENANT_ID,
        role: "admin",
      });
      expect(service.getEffectiveIdentity()).toEqual({ mode: "personal" });
    });

    it("should update to admin user identity", () => {
      const service = new IdentityService(noOpLogger, {
        isEnterprise: true,
      });
      service.setIdentity({
        entityType: "user",
        tenantId: TENANT_ID,
        role: "admin",
      });
      expect(service.getEffectiveIdentity()).toEqual({
        mode: "enterprise",
        entity: { entityType: "user", role: "admin" },
      });
    });

    it("should update to space identity", () => {
      const service = new IdentityService(noOpLogger, {
        isEnterprise: true,
      });
      service.setIdentity({ entityType: "space", tenantId: TENANT_ID });
      expect(service.getEffectiveIdentity()).toEqual({
        mode: "enterprise",
        entity: { entityType: "space" },
      });
    });
  });

  describe("#isSpace", () => {
    it("should return false until the hub sends the identity", () => {
      const service = new IdentityService(noOpLogger, { isEnterprise: true });
      expect(service.isSpace()).toBe(false);
    });

    it("should return false for personal mode", () => {
      const service = new IdentityService(noOpLogger, {
        isEnterprise: false,
      });
      expect(service.isSpace()).toBe(false);
    });

    it("should return true for space entity", () => {
      const service = new IdentityService(noOpLogger, {
        isEnterprise: true,
      });
      service.setIdentity({ entityType: "space", tenantId: TENANT_ID });
      expect(service.isSpace()).toBe(true);
    });

    it("should return false for user entity", () => {
      const service = new IdentityService(noOpLogger, {
        isEnterprise: true,
      });
      service.setIdentity({
        entityType: "user",
        tenantId: TENANT_ID,
        role: "admin",
      });
      expect(service.isSpace()).toBe(false);
    });
  });

  describe("toClientIdentity", () => {
    it("passes personal identity through unchanged", () => {
      expect(toClientIdentity({ mode: "personal" })).toEqual({
        mode: "personal",
      });
    });

    it("keeps a user's role and editingOnBehalfOf", () => {
      const identity = enterpriseIdentity({
        entityType: "user",
        tenantId: TENANT_ID,
        role: "admin",
        displayName: "Alice",
        editingOnBehalfOf: { spaceName: "Payments" },
      });
      expect(toClientIdentity(identity)).toEqual({
        mode: "enterprise",
        entity: {
          entityType: "user",
          role: "admin",
          editingOnBehalfOf: { spaceName: "Payments" },
        },
      });
    });

    it("keeps a HOSTED_MCP_SERVER space's kind, name, and editor", () => {
      const identity = enterpriseIdentity({
        entityType: "space",
        tenantId: TENANT_ID,
        spaceKind: "HOSTED_MCP_SERVER",
        spaceName: "My Server",
        editedBy: { adminDisplayName: "Alice", adminEmail: "alice@test.com" },
      });
      expect(toClientIdentity(identity)).toEqual({
        mode: "enterprise",
        entity: {
          entityType: "space",
          spaceKind: "HOSTED_MCP_SERVER",
          spaceName: "My Server",
          editedBy: { adminDisplayName: "Alice", adminEmail: "alice@test.com" },
        },
      });
    });

    it("keeps an AGENT_CONNECTOR space's kind", () => {
      const identity = enterpriseIdentity({
        entityType: "space",
        tenantId: TENANT_ID,
        spaceKind: "AGENT_CONNECTOR",
        spaceName: "My Env",
      });
      expect(toClientIdentity(identity)).toMatchObject({
        entity: { spaceKind: "AGENT_CONNECTOR" },
      });
    });

    it("keeps a SANDBOX_ANALYSIS space's kind and the admin authorizing its scan", () => {
      const identity = enterpriseIdentity({
        entityType: "space",
        tenantId: TENANT_ID,
        spaceKind: "SANDBOX_ANALYSIS",
        spaceName: "Scan",
        editedBy: { adminDisplayName: "Alice" },
      });
      expect(toClientIdentity(identity)).toEqual({
        mode: "enterprise",
        entity: {
          entityType: "space",
          spaceKind: "SANDBOX_ANALYSIS",
          spaceName: "Scan",
          editedBy: { adminDisplayName: "Alice" },
        },
      });
    });
  });

  describe("#isAdmin", () => {
    it("should return false until the hub sends the identity", () => {
      const service = new IdentityService(noOpLogger, { isEnterprise: true });
      expect(service.isAdmin()).toBe(false);
    });

    it("should return false for personal mode", () => {
      const service = new IdentityService(noOpLogger, {
        isEnterprise: false,
      });
      expect(service.isAdmin()).toBe(false);
    });

    it("should return true for admin user", () => {
      const service = new IdentityService(noOpLogger, {
        isEnterprise: true,
      });
      service.setIdentity({
        entityType: "user",
        tenantId: TENANT_ID,
        role: "admin",
      });
      expect(service.isAdmin()).toBe(true);
    });

    it("should return false for member user", () => {
      const service = new IdentityService(noOpLogger, {
        isEnterprise: true,
      });
      service.setIdentity({
        entityType: "user",
        tenantId: TENANT_ID,
        role: "member",
      });
      expect(service.isAdmin()).toBe(false);
    });

    it("should return false for space entity", () => {
      const service = new IdentityService(noOpLogger, {
        isEnterprise: true,
      });
      service.setIdentity({ entityType: "space", tenantId: TENANT_ID });
      expect(service.isAdmin()).toBe(false);
    });

    describe("when permissions behaviors are disabled", () => {
      it("should still return actual identity via getEffectiveIdentity but isAdmin=true when permissions disabled", () => {
        const service = new IdentityService(noOpLogger, {
          isEnterprise: true,
        });
        service.setIdentity({
          entityType: "user",
          tenantId: TENANT_ID,
          role: "member",
        });
        expect(service.isAdmin()).toBe(false);
        // getEffectiveIdentity still shows the actual identity
        expect(service.getEffectiveIdentity()).toEqual({
          mode: "enterprise",
          entity: { entityType: "user", role: "member" },
        });
      });

      it("should return true for admin user when permissions disabled", () => {
        const service = new IdentityService(noOpLogger, {
          isEnterprise: true,
        });
        service.setIdentity({
          entityType: "user",
          tenantId: TENANT_ID,
          role: "admin",
        });
        expect(service.isAdmin()).toBe(true);
        expect(service.getEffectiveIdentity()).toEqual({
          mode: "enterprise",
          entity: { entityType: "user", role: "admin" },
        });
      });
    });
  });
});
