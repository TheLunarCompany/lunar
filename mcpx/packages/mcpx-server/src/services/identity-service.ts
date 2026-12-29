import { Logger } from "winston";
import { SetIdentityPayload } from "@mcpx/webapp-protocol/messages";
import { Identity as ClientIdentity } from "@mcpx/shared-model";

// Identity is a discriminated union: Personal or Enterprise
// Enterprise entity type is derived from protocol's SetIdentityPayload

export interface PersonalIdentity {
  mode: "personal";
}

export interface EnterpriseIdentity {
  mode: "enterprise";
  entity: SetIdentityPayload;
}

export type Identity = PersonalIdentity | EnterpriseIdentity;

export interface IdentityServiceI {
  // The most restricted user until the hub's set-identity arrives.
  getEffectiveIdentity(): ClientIdentity;
  setIdentity(payload: SetIdentityPayload): void;
  isSpace(): boolean;
  isAdmin(): boolean;
  getDisplayName(): string | undefined;
}

const MOST_RESTRICTED_IDENTITY: ClientIdentity = {
  mode: "enterprise",
  entity: { entityType: "user", role: "member" },
};

export class IdentityService implements IdentityServiceI {
  // null until the hub's set-identity arrives.
  private identity: Identity | null;
  private logger: Logger;
  constructor(logger: Logger, config: { isEnterprise: boolean }) {
    this.logger = logger.child({ component: "IdentityService" });

    this.identity = config.isEnterprise ? null : { mode: "personal" };

    this.logger.info("Identity service initialized", {
      mode: config.isEnterprise ? "enterprise" : "personal",
    });
  }

  getEffectiveIdentity(): ClientIdentity {
    return this.identity
      ? toClientIdentity(this.identity)
      : MOST_RESTRICTED_IDENTITY;
  }

  getDisplayName(): string | undefined {
    if (
      this.identity?.mode === "enterprise" &&
      this.identity.entity.entityType === "user"
    ) {
      return this.identity.entity.displayName;
    }
    return undefined;
  }

  setIdentity(payload: SetIdentityPayload): void {
    if (this.identity?.mode === "personal") {
      this.logger.warn(
        "Ignoring set-identity in personal mode - identity is fixed",
      );
      return;
    }

    this.identity = { mode: "enterprise", entity: payload };

    this.logger.info("Identity updated from hub", {
      tenantId: payload.tenantId,
      entityType: payload.entityType,
      role: payload.entityType === "user" ? payload.role : undefined,
    });
  }

  isSpace(): boolean {
    return isSpace(this.getEffectiveIdentity());
  }

  isAdmin(): boolean {
    return isAdmin(this.getEffectiveIdentity());
  }
}

export function isAdmin(identity: ClientIdentity): boolean {
  if (identity.mode === "personal") {
    return false;
  }
  if (identity.entity.entityType === "space") {
    return false;
  }
  return identity.entity.role === "admin";
}

export function isSpace(identity: ClientIdentity): boolean {
  if (identity.mode === "personal") {
    return false;
  }
  return identity.entity.entityType === "space";
}

// Narrows the internal identity to the client contract.
export function toClientIdentity(identity: Identity): ClientIdentity {
  const mode = identity.mode;
  if (mode === "personal") {
    return { mode };
  }
  const entity = identity.entity;
  const entityType = entity.entityType;
  if (entityType === "user") {
    return {
      mode,
      entity: {
        entityType,
        role: entity.role,
        editingOnBehalfOf: entity.editingOnBehalfOf,
      },
    };
  }
  return {
    mode,
    entity: {
      entityType,
      spaceKind: entity.spaceKind,
      spaceName: entity.spaceName,
      editedBy: entity.editedBy,
    },
  };
}
