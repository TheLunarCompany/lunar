import { Logger } from "winston";
import { backendDefaultServers } from "../server/constants-servers.js";
import z from "zod/v4";
import {
  mcpxBoundPayloads,
  CatalogItemWire,
} from "@mcpx/webapp-protocol/messages";
import { normalizeServerName } from "@mcpx/toolkit-core/data";
import { stringifyEq } from "@aigw/core/data";
import {
  ClientCredentialsOauthProvider,
  EnvRequirement,
} from "@mcpx/shared-model";
import { EnvVarManager } from "./env-var-manager.js";
import { IdentityServiceI } from "./identity-service.js";
import { CapabilityKind } from "./capability-registry.js";

type ClassifiedEnvEntry = {
  protectedEntry: [string, EnvRequirement];
  literal: [string, string] | null;
};

const DEFAULT_CATALOG_BY_NAME = new Map(
  backendDefaultServers.map((server) => [
    normalizeServerName(server.name),
    { server },
  ]),
);

type SetCatalogPayload = z.infer<typeof mcpxBoundPayloads.setCatalog>;

// Single accessor for both capability kinds: tools and prompts are stored
// symmetrically on adminConfig, so one kind-parameterized getter avoids the
// parallel tool/prompt code paths that previously drifted out of sync.
function getApprovedNames(
  item: CatalogItemWire,
  kind: CapabilityKind,
): string[] | undefined {
  return kind === "tools"
    ? item.adminConfig?.approvedTools
    : item.adminConfig?.approvedPrompts;
}

// See unit tests for normalization logic (with edge cases)
export function toProcessEnvKey(props: {
  serverName: string;
  envVarName: string;
}): string {
  const { serverName, envVarName } = props;
  return `MCPX_${serverName}_${envVarName}_PREFILLED`
    .toUpperCase()
    .replace(/[^A-Z0-9_]/g, "_")
    .replace(/_{2,}/g, "_");
}

// One change shape for both kinds. The owning array (approvedToolsChanges /
// approvedPromptsChanges) identifies the capability kind, so the element stays
// kind-agnostic instead of repeating added/removed under kind-suffixed names.
export interface ApprovedNamesChange {
  serverName: string;
  added: string[];
  removed: string[];
}

export interface DisplayNameChange {
  catalogItemId: string;
  serverName: string;
  displayName?: string;
}

export interface CatalogChange {
  addedServers: string[];
  removedServers: string[];
  displayNameChanges: DisplayNameChange[];
  approvedToolsChanges: ApprovedNamesChange[];
  approvedPromptsChanges: ApprovedNamesChange[];
  staticOauthPerServersChange: string[];
  strictnessChanged: boolean;
}

export interface CatalogHostsResolver {
  isHostInCatalog(host: string): boolean;
}

export interface CatalogManagerI {
  setCatalog(payload: SetCatalogPayload): void;
  getCatalog(): CatalogItemWire["server"][];
  isStrict(): boolean;
  setAdminStrictnessOverride(override: boolean): void;
  getAdminStrictnessOverride(): boolean;
  getById(id: string): CatalogItemWire | undefined;
  getDisplayNameById(id: string): string | undefined;
  getDisplayNameByName(name: string): string | undefined;
  getPerCatalogItemOAuth(
    id: string,
  ): ClientCredentialsOauthProvider | undefined;
  isServerApproved(serviceName: string): boolean;
  isServerAvailable(server: { name: string; catalogItemId?: string }): boolean;
  isToolApproved(props: { serverName: string; toolName: string }): boolean;
  isPromptApproved(props: { serverName: string; promptName: string }): boolean;
  isHostInCatalog(host: string): boolean;
  subscribe(callback: (change: CatalogChange) => void): () => void;
}

// CatalogManager interprets identity to derive strictness.
// Personal mode and sandbox analysis spaces: not strict. Other enterprise identities: strict.
// Admin can set override to bypass strictness for debugging.
export class CatalogManager implements CatalogManagerI {
  private catalogByName: Map<string, CatalogItemWire>;
  private hostsInCatalog: Set<string> = new Set<string>();
  private perCatalogItemOAuth: Map<string, ClientCredentialsOauthProvider> =
    new Map();
  private logger: Logger;
  private listeners = new Set<(change: CatalogChange) => void>();
  private identityService: IdentityServiceI;
  private adminStrictnessOverride = false;
  private catalogLoaded: boolean;
  public readonly isStrictnessRequired;

  constructor(
    logger: Logger,
    identityService: IdentityServiceI,
    private envVarManager: EnvVarManager,
    isStrictnessRequired: boolean,
  ) {
    this.logger = logger.child({ component: "CatalogManager" });
    this.identityService = identityService;
    // In enterprise mode, catalog starts empty (Hub controls it)
    // In personal mode, use fallback defaults
    const isEnterprise =
      identityService.getEffectiveIdentity().mode === "enterprise";
    this.catalogByName = isEnterprise
      ? new Map<string, CatalogItemWire>()
      : DEFAULT_CATALOG_BY_NAME;
    this.catalogLoaded = !isEnterprise;
    this.isStrictnessRequired = isStrictnessRequired;
    this.adminStrictnessOverride = !isStrictnessRequired; // admin strictness default match the system strictness
  }

  subscribe(callback: (change: CatalogChange) => void): () => void {
    this.listeners.add(callback);
    return () => this.listeners.delete(callback);
  }

  private notifyListeners(change: CatalogChange): void {
    this.listeners.forEach((cb) => cb(change));
  }

  getCatalog(): CatalogItemWire["server"][] {
    return structuredClone(
      Array.from(this.catalogByName.values()).map((item) => item.server),
    );
  }

  isStrict(): boolean {
    if (!this.isStrictnessRequired) {
      // no strictness required in the system, no need to check further.
      return false;
    }
    if (this.adminStrictnessOverride) {
      return false;
    }
    return this.deriveStrictnessFromIdentity();
  }

  // TODO(MCP-691): Catalog is keyed by name but should be keyed by ID.
  // This is a linear scan - refactor to use catalogById map when ready.
  getById(id: string): CatalogItemWire | undefined {
    for (const item of this.catalogByName.values()) {
      if (item.server.id === id) {
        return structuredClone(item);
      }
    }
    return undefined;
  }

  getDisplayNameById(id: string): string | undefined {
    for (const item of this.catalogByName.values()) {
      if (item.server.id === id) return item.server.displayName;
    }
    return undefined;
  }

  getDisplayNameByName(name: string): string | undefined {
    return this.catalogByName.get(normalizeServerName(name))?.server
      .displayName;
  }

  getPerCatalogItemOAuth(
    id: string,
  ): ClientCredentialsOauthProvider | undefined {
    return this.perCatalogItemOAuth.get(id);
  }

  private deriveStrictnessFromIdentity(): boolean {
    const identity = this.identityService.getEffectiveIdentity();
    if (identity.mode === "personal") {
      return false;
    }
    if (identity.entity.entityType === "user") {
      return true;
    }
    return identity.entity.spaceKind !== "SANDBOX_ANALYSIS";
  }

  setAdminStrictnessOverride(override: boolean): void {
    this.adminStrictnessOverride = override;
    this.logger.info("Admin strictness override set", {
      override,
      effectiveStrict: this.isStrict(),
    });
    this.notifyListeners({
      addedServers: [],
      removedServers: [],
      displayNameChanges: [],
      approvedToolsChanges: [],
      approvedPromptsChanges: [],
      staticOauthPerServersChange: [],
      strictnessChanged: true,
    });
  }

  getAdminStrictnessOverride(): boolean {
    return this.adminStrictnessOverride;
  }

  setCatalog(payload: SetCatalogPayload): void {
    const normalizedItems = payload.items.map((item) => ({
      ...item,
      server: {
        ...item.server,
        name: normalizeServerName(item.server.name),
      },
    }));
    const protectionResults = normalizedItems.map((item) =>
      this.protectSecretPrefilledLiterals(item),
    );
    const literals = Object.fromEntries(
      protectionResults.flatMap((r) => Object.entries(r.literals)),
    );
    this.envVarManager.setSecretPrefilledLiterals(literals);
    const normalizedPayload = {
      ...payload,
      items: protectionResults.map((r) => r.item),
    };

    this.logger.info("Loading servers catalog from Hub", {
      serverCount: normalizedPayload.items.length,
      serverNames: normalizedPayload.items.map((i) => ({
        name: i.server.name,
        approvedTools: getApprovedNames(i, "tools"),
        approvedPrompts: getApprovedNames(i, "prompts"),
        perCatalogOauth: !!i.adminConfig?.staticOauthConfig,
      })),
    });
    // rebuild the oauth per item map
    this.perCatalogItemOAuth = new Map();
    normalizedPayload.items.forEach((item) => {
      if (item.adminConfig?.staticOauthConfig) {
        this.perCatalogItemOAuth.set(
          item.server.id,
          item.adminConfig.staticOauthConfig,
        );
      }
    });
    this.logger.debug(
      `Got ${this.perCatalogItemOAuth.size} item with per catalog items oauth`,
    );
    const change = this.computeChange(normalizedPayload);
    this.catalogByName = new Map(
      normalizedPayload.items.map((item) => [item.server.name, item]),
    );
    this.catalogLoaded = true;
    this.hostsInCatalog = new Set<string>();
    normalizedPayload.items.forEach((item) => {
      if (!(item.server.config.type === "stdio")) {
        try {
          this.hostsInCatalog.add(new URL(item.server.config.url).hostname);
        } catch {
          // A malformed catalog URL should not prevent catalog lookup.
        }
      }
    });

    this.notifyListeners(change);
  }

  isHostInCatalog(host: string): boolean {
    return this.hostsInCatalog.has(host);
  }

  isServerApproved(serviceName: string): boolean {
    if (!this.isStrict()) {
      return true;
    }
    return this.catalogByName.has(normalizeServerName(serviceName));
  }

  isServerAvailable(server: { name: string; catalogItemId?: string }): boolean {
    // An enterprise instance starts empty until the Hub sends its first catalog.
    if (!this.catalogLoaded) return true;
    return (
      this.isServerApproved(server.name) &&
      (!server.catalogItemId ||
        this.getById(server.catalogItemId) !== undefined)
    );
  }

  isToolApproved(props: { serverName: string; toolName: string }): boolean {
    const { serverName, toolName } = props;
    return this.isCapabilityApproved({
      kind: "tools",
      serverName,
      capabilityName: toolName,
    });
  }

  isPromptApproved(props: { serverName: string; promptName: string }): boolean {
    const { serverName, promptName } = props;
    return this.isCapabilityApproved({
      kind: "prompts",
      serverName,
      capabilityName: promptName,
    });
  }

  // Single approval rule for both kinds: non-strict contexts approve everything,
  // an unknown server is denied, a server with no allowlist approves everything,
  // otherwise the name must be on the allowlist. Tools and prompts share this so
  // they cannot diverge (previously prompts skipped the strictness short-circuit).
  private isCapabilityApproved(props: {
    kind: CapabilityKind;
    serverName: string;
    capabilityName: string;
  }): boolean {
    const { kind, serverName, capabilityName } = props;
    if (!this.isStrict()) {
      return true;
    }
    const server = this.catalogByName.get(normalizeServerName(serverName));
    if (!server) {
      return false;
    }
    const approvedNames = getApprovedNames(server, kind);
    if (!approvedNames) {
      return true;
    }
    return approvedNames.includes(capabilityName);
  }

  private computeChange(payload: SetCatalogPayload): CatalogChange {
    const oldNames = new Set(this.catalogByName.keys());
    const newNames = new Set(payload.items.map((i) => i.server.name));

    const addedServers = payload.items
      .filter((item) => !oldNames.has(item.server.name))
      .map((item) => item.server.name);

    const removedServers = Array.from(oldNames).filter(
      (name) => !newNames.has(name),
    );

    // New items are skipped: on boot the first catalog diffs against an empty
    // one, and a reported change here deletes the server's persisted tokens.
    const staticOauthPerServersChange = payload.items
      .filter((item) => {
        const oldItem = this.catalogByName.get(item.server.name);
        return (
          oldItem !== undefined &&
          !stringifyEq(
            oldItem.adminConfig?.staticOauthConfig,
            item.adminConfig?.staticOauthConfig,
          )
        );
      })
      .map((item) => item.server.name);

    return {
      addedServers,
      removedServers,
      displayNameChanges: this.computeDisplayNameChanges(payload),
      approvedToolsChanges: this.computeApprovedChanges(payload, "tools"),
      approvedPromptsChanges: this.computeApprovedChanges(payload, "prompts"),
      strictnessChanged: false,
      staticOauthPerServersChange,
    };
  }

  // computeDisplayNameChanges differs from computeApprovedChanges
  // computeDisplayNameChanges uses catalog ID to find the changed catalog display name
  // computeApprovedChanges uses catalog name to find the changed catalog item
  private computeDisplayNameChanges(
    payload: SetCatalogPayload,
  ): DisplayNameChange[] {
    const oldItemsById = new Map(
      Array.from(this.catalogByName.values()).map((item) => [
        item.server.id,
        item,
      ]),
    );

    return payload.items.flatMap((item) => {
      const oldItem = oldItemsById.get(item.server.id);
      if (!oldItem || oldItem.server.displayName === item.server.displayName) {
        return [];
      }
      return [
        {
          catalogItemId: item.server.id,
          serverName: item.server.name,
          displayName: item.server.displayName,
        },
      ];
    });
  }

  // Diff the approved-name allowlist for one capability kind across the catalog.
  // Runs once per kind so a prompt-only edit produces a change record exactly
  // like a tool edit (previously only tools were diffed, so prompt approval
  // edits silently never triggered a resolver recompute).
  private computeApprovedChanges(
    payload: SetCatalogPayload,
    kind: CapabilityKind,
  ): ApprovedNamesChange[] {
    const changes: ApprovedNamesChange[] = [];
    for (const item of payload.items) {
      const oldItem = this.catalogByName.get(item.server.name);
      if (!oldItem) continue;
      const oldNames = getApprovedNames(oldItem, kind);
      const newNames = getApprovedNames(item, kind);
      if (this.approvedNamesEqual(oldNames, newNames)) continue;
      const oldSet = new Set(oldNames ?? []);
      const newSet = new Set(newNames ?? []);
      changes.push({
        serverName: item.server.name,
        added: [...newSet].filter((n) => !oldSet.has(n)).sort(),
        removed: [...oldSet].filter((n) => !newSet.has(n)).sort(),
      });
    }
    return changes;
  }

  private protectSecretPrefilledLiterals(item: CatalogItemWire): {
    item: CatalogItemWire;
    literals: Record<string, string>;
  } {
    const { config } = item.server;
    if (config.type !== "stdio" || !config.env) {
      return { item, literals: {} };
    }

    const classified = Object.entries(config.env).map(
      ([envVarName, requirement]): ClassifiedEnvEntry => {
        if (!hasProtectableSecretLiteral(requirement)) {
          return {
            protectedEntry: [envVarName, requirement],
            literal: null,
          };
        }
        const processEnvKey = toProcessEnvKey({
          serverName: item.server.name,
          envVarName,
        });
        return {
          protectedEntry: [
            envVarName,
            { ...requirement, prefilled: { fromEnv: processEnvKey } },
          ],
          literal: [processEnvKey, requirement.prefilled],
        };
      },
    );

    const protectedEnv = Object.fromEntries(
      classified.map((c) => c.protectedEntry),
    );
    const literals = Object.fromEntries(
      classified.flatMap((c) => (c.literal ? [c.literal] : [])),
    );

    return {
      item: {
        ...item,
        server: { ...item.server, config: { ...config, env: protectedEnv } },
      },
      literals,
    };
  }

  private approvedNamesEqual(
    a: string[] | undefined,
    b: string[] | undefined,
  ): boolean {
    if (a === undefined && b === undefined) return true;
    if (a === undefined || b === undefined) return false;
    const setA = new Set(a);
    const setB = new Set(b);
    if (setA.size !== setB.size) return false;
    return Array.from(setA).every((val) => setB.has(val));
  }
}

function hasProtectableSecretLiteral(
  requirement: EnvRequirement,
): requirement is EnvRequirement & { prefilled: string } {
  return (
    requirement.isSecret &&
    typeof requirement.prefilled === "string" &&
    requirement.prefilled !== ""
  );
}
