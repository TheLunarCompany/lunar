import { noOpLogger } from "@aigw/core/logging";
import {
  CatalogManager,
  CatalogChange,
  toProcessEnvKey,
} from "./catalog-manager.js";
import { CatalogItemWire } from "@mcpx/webapp-protocol/messages";
import {
  ClientCredentialsOauthProvider,
  EnvRequirements,
  Identity,
} from "@mcpx/shared-model";
import { EnvVarManager } from "./env-var-manager.js";
import {
  IdentityService,
  IdentityServiceI,
  isSpace,
  isAdmin,
} from "./identity-service.js";
import { v7 as uuidv7 } from "uuid";

function createStubIdentityService(identity: Identity): IdentityServiceI {
  return {
    getEffectiveIdentity: () => identity,
    setIdentity: () => {},
    isSpace: () => isSpace(identity),
    isAdmin: () => isAdmin(identity),
    getDisplayName: () => undefined,
  };
}

const personalIdentity: Identity = { mode: "personal" };
const enterpriseUserIdentity: Identity = {
  mode: "enterprise",
  entity: { entityType: "user", role: "member" },
};
const enterpriseSpaceIdentity: Identity = {
  mode: "enterprise",
  entity: { entityType: "space", spaceKind: "SANDBOX_ANALYSIS" },
};

describe("CatalogManager", () => {
  function createCatalogManager(
    identityService: IdentityServiceI = createStubIdentityService(
      enterpriseUserIdentity,
    ),
    isStrictnessRequired = true,
  ): CatalogManager {
    return new CatalogManager(
      noOpLogger,
      identityService,
      new EnvVarManager(noOpLogger),
      isStrictnessRequired,
    );
  }

  function createCatalogItem(
    name: string,
    approvedTools?: string[],
    approvedPrompts?: string[],
  ): CatalogItemWire {
    const adminConfig =
      approvedTools || approvedPrompts
        ? { approvedTools, approvedPrompts }
        : undefined;
    return {
      server: {
        id: uuidv7(),
        name,
        displayName: name,
        config: {
          type: "stdio",
          command: "npx",
          args: ["-y", name],
          env: {},
        },
      },
      adminConfig,
    };
  }

  function makeCatalog(...items: CatalogItemWire[]) {
    return { items };
  }

  it("distinguishes an unloaded catalog from a loaded empty catalog", () => {
    const catalog = createCatalogManager();
    const server = { name: "missing", catalogItemId: uuidv7() };
    expect(catalog.isServerAvailable(server)).toBe(true);
    catalog.setCatalog({ items: [] });
    expect(catalog.isServerAvailable(server)).toBe(false);
  });

  it("matches linked servers by id and keeps custom servers in non-strict mode", () => {
    const catalog = createCatalogManager(
      createStubIdentityService(enterpriseSpaceIdentity),
    );
    const old = createCatalogItem("same-name");
    const replacement = createCatalogItem("same-name");
    catalog.setCatalog(makeCatalog(replacement));
    expect(
      catalog.isServerAvailable({
        name: old.server.name,
        catalogItemId: old.server.id,
      }),
    ).toBe(false);
    expect(
      catalog.isServerAvailable({
        name: replacement.server.name,
        catalogItemId: replacement.server.id,
      }),
    ).toBe(true);
    expect(catalog.isServerAvailable({ name: "custom" })).toBe(true);
  });

  const BASE_CATALOG_OAUTH_CONFIG: ClientCredentialsOauthProvider = {
    authMethod: "client_credentials",
    credentials: {
      clientId: { type: "literal", value: "client-id-123" },
      clientSecret: { type: "literal", value: "secret-abc" },
    },
    scopes: ["read"],
    tokenAuthMethod: "client_secret_basic",
  };

  function createCatalogItemWithOAuth(params: {
    name: string;
    id: string;
    oauthConfig?: ClientCredentialsOauthProvider;
  }): CatalogItemWire {
    const { name, id, oauthConfig = BASE_CATALOG_OAUTH_CONFIG } = params;
    return {
      server: {
        id,
        name,
        displayName: name,
        config: { type: "stdio", command: "npx", args: ["-y", name], env: {} },
      },
      adminConfig: { staticOauthConfig: oauthConfig },
    };
  }

  describe("host lookup", () => {
    it("tracks hosts added and removed by setCatalog", () => {
      const manager = createCatalogManager();
      const item = {
        server: {
          id: uuidv7(),
          name: "github",
          displayName: "github",
          config: { type: "sse" as const, url: "https://github.com/mcp" },
        },
      } satisfies CatalogItemWire;

      manager.setCatalog(makeCatalog(item));
      expect(manager.isHostInCatalog("github.com")).toBe(true);
      expect(manager.isHostInCatalog("gitlab.com")).toBe(false);

      manager.setCatalog(makeCatalog());
      expect(manager.isHostInCatalog("github.com")).toBe(false);
    });
  });

  describe("strictness based on identity", () => {
    describe("personal mode (not strict)", () => {
      it("approves all servers", () => {
        const manager = createCatalogManager(
          createStubIdentityService(personalIdentity),
        );
        expect(manager.isServerApproved("any-server")).toBe(true);
      });

      it("approves all tools", () => {
        const manager = createCatalogManager(
          createStubIdentityService(personalIdentity),
        );
        expect(
          manager.isToolApproved({
            serverName: "any-server",
            toolName: "any-tool",
          }),
        ).toBe(true);
      });
    });

    describe("enterprise user mode (strict)", () => {
      it("rejects servers not in catalog before setCatalog", () => {
        const manager = createCatalogManager(
          createStubIdentityService(enterpriseUserIdentity),
        );
        expect(manager.isServerApproved("unknown-server")).toBe(false);
      });

      it("accepts servers after setCatalog adds them", () => {
        const manager = createCatalogManager(
          createStubIdentityService(enterpriseUserIdentity),
        );
        manager.setCatalog(makeCatalog(createCatalogItem("slack")));
        expect(manager.isServerApproved("slack")).toBe(true);
      });

      it("rejects servers not in catalog", () => {
        const manager = createCatalogManager(
          createStubIdentityService(enterpriseUserIdentity),
        );
        manager.setCatalog(makeCatalog(createCatalogItem("slack")));
        expect(manager.isServerApproved("unknown")).toBe(false);
      });
    });

    it("starts empty and rejects every server until the hub sends the identity", () => {
      const manager = createCatalogManager(
        new IdentityService(noOpLogger, { isEnterprise: true }),
      );
      expect(manager.getCatalog()).toEqual([]);
      expect(manager.isServerApproved("slack")).toBe(false);
    });

    // Undefined covers a space identity whose optional spaceKind was omitted.
    it.each(["AGENT_CONNECTOR", "HOSTED_MCP_SERVER", undefined] as const)(
      "enforces the catalog for %s spaces",
      (spaceKind) => {
        const manager = createCatalogManager(
          createStubIdentityService({
            mode: "enterprise",
            entity: { entityType: "space", spaceKind },
          }),
        );
        manager.setCatalog(makeCatalog(createCatalogItem("slack", ["read"])));
        expect(
          manager.isToolApproved({ serverName: "slack", toolName: "read" }),
        ).toBe(true);
        expect(
          manager.isToolApproved({ serverName: "slack", toolName: "write" }),
        ).toBe(false);
      },
    );

    describe("sandbox analysis space (not strict)", () => {
      it("approves all servers", () => {
        const manager = createCatalogManager(
          createStubIdentityService(enterpriseSpaceIdentity),
        );
        manager.setCatalog(makeCatalog(createCatalogItem("slack")));
        expect(manager.isServerApproved("any-server")).toBe(true);
      });

      it("approves all tools", () => {
        const manager = createCatalogManager(
          createStubIdentityService(enterpriseSpaceIdentity),
        );
        manager.setCatalog(makeCatalog(createCatalogItem("slack", [])));
        expect(
          manager.isToolApproved({ serverName: "slack", toolName: "any-tool" }),
        ).toBe(true);
      });
    });
  });

  describe("enterprise mode - when strictness are disabled ", () => {
    it("should not be strict for enterprise users when strictness disabled", () => {
      const manager = createCatalogManager(
        createStubIdentityService(enterpriseUserIdentity),
        false,
      );
      expect(manager.isStrict()).toBe(false);
    });

    it("should approve all servers when strictness disabled", () => {
      const manager = createCatalogManager(
        createStubIdentityService(enterpriseUserIdentity),
        false,
      );
      manager.setCatalog(makeCatalog(createCatalogItem("slack")));
      expect(manager.isServerApproved("any-server")).toBe(true);
    });

    it("should approve all tools when strictness disabled", () => {
      const manager = createCatalogManager(
        createStubIdentityService(enterpriseUserIdentity),
        false,
      );
      manager.setCatalog(makeCatalog(createCatalogItem("slack", [])));
      expect(
        manager.isToolApproved({ serverName: "slack", toolName: "any-tool" }),
      ).toBe(true);
    });
  });

  describe("#isToolApproved", () => {
    it("returns false for server not in catalog (user-added server)", () => {
      const manager = createCatalogManager();
      manager.setCatalog(makeCatalog());

      expect(
        manager.isToolApproved({
          serverName: "unknown-server",
          toolName: "any-tool",
        }),
      ).toBe(false);
    });

    it("returns true when no approvedTools configured (no restriction)", () => {
      const manager = createCatalogManager();
      manager.setCatalog(makeCatalog(createCatalogItem("slack")));

      expect(
        manager.isToolApproved({ serverName: "slack", toolName: "any-tool" }),
      ).toBe(true);
    });

    it("returns false when approvedTools is empty array", () => {
      const manager = createCatalogManager();
      manager.setCatalog(makeCatalog(createCatalogItem("slack", [])));

      expect(
        manager.isToolApproved({ serverName: "slack", toolName: "any-tool" }),
      ).toBe(false);
    });

    it("returns true when tool is in approved list", () => {
      const manager = createCatalogManager();
      manager.setCatalog(
        makeCatalog(
          createCatalogItem("slack", ["send_message", "read_channel"]),
        ),
      );

      expect(
        manager.isToolApproved({
          serverName: "slack",
          toolName: "send_message",
        }),
      ).toBe(true);
      expect(
        manager.isToolApproved({
          serverName: "slack",
          toolName: "read_channel",
        }),
      ).toBe(true);
    });

    it("returns false when tool is not in approved list", () => {
      const manager = createCatalogManager();
      manager.setCatalog(
        makeCatalog(createCatalogItem("slack", ["send_message"])),
      );

      expect(
        manager.isToolApproved({
          serverName: "slack",
          toolName: "delete_channel",
        }),
      ).toBe(false);
    });

    it("is case-sensitive for tool names", () => {
      const manager = createCatalogManager();
      manager.setCatalog(
        makeCatalog(createCatalogItem("slack", ["SendMessage"])),
      );

      expect(
        manager.isToolApproved({
          serverName: "slack",
          toolName: "SendMessage",
        }),
      ).toBe(true);
      expect(
        manager.isToolApproved({
          serverName: "slack",
          toolName: "sendmessage",
        }),
      ).toBe(false);
    });
  });

  describe("#isPromptApproved", () => {
    it("approves all prompts in non-strict mode (parity with tools)", () => {
      // Regression: prompts previously skipped the strictness short-circuit, so
      // an allowlisted prompt was filtered even where tools were unrestricted.
      const manager = createCatalogManager(
        createStubIdentityService(enterpriseSpaceIdentity),
      );
      manager.setCatalog(
        makeCatalog(createCatalogItem("slack", [], ["greet"])),
      );
      expect(
        manager.isPromptApproved({
          serverName: "slack",
          promptName: "any-prompt",
        }),
      ).toBe(true);
    });

    it("approves all prompts when strictness disabled", () => {
      const manager = createCatalogManager(
        createStubIdentityService(enterpriseUserIdentity),
        false,
      );
      manager.setCatalog(
        makeCatalog(createCatalogItem("slack", [], ["greet"])),
      );
      expect(
        manager.isPromptApproved({
          serverName: "slack",
          promptName: "any-prompt",
        }),
      ).toBe(true);
    });

    it("returns false for server not in catalog when strict", () => {
      const manager = createCatalogManager();
      manager.setCatalog(makeCatalog());

      expect(
        manager.isPromptApproved({
          serverName: "unknown-server",
          promptName: "any-prompt",
        }),
      ).toBe(false);
    });

    it("returns true when no approvedPrompts configured (no restriction)", () => {
      const manager = createCatalogManager();
      manager.setCatalog(makeCatalog(createCatalogItem("slack")));

      expect(
        manager.isPromptApproved({
          serverName: "slack",
          promptName: "any-prompt",
        }),
      ).toBe(true);
    });

    it("returns false when approvedPrompts is empty array", () => {
      const manager = createCatalogManager();
      manager.setCatalog(
        makeCatalog(createCatalogItem("slack", undefined, [])),
      );

      expect(
        manager.isPromptApproved({
          serverName: "slack",
          promptName: "any-prompt",
        }),
      ).toBe(false);
    });

    it("respects the approved prompt allowlist", () => {
      const manager = createCatalogManager();
      manager.setCatalog(
        makeCatalog(createCatalogItem("slack", undefined, ["greet"])),
      );

      expect(
        manager.isPromptApproved({ serverName: "slack", promptName: "greet" }),
      ).toBe(true);
      expect(
        manager.isPromptApproved({
          serverName: "slack",
          promptName: "farewell",
        }),
      ).toBe(false);
    });
  });

  describe("subscribe and change detection", () => {
    it("notifies listener on setCatalog", () => {
      const manager = createCatalogManager();
      const changes: CatalogChange[] = [];
      manager.subscribe((change) => changes.push(change));

      manager.setCatalog(makeCatalog(createCatalogItem("slack")));

      expect(changes).toHaveLength(1);
    });

    it("detects added servers", () => {
      const manager = createCatalogManager();
      manager.setCatalog(makeCatalog());

      const changes: CatalogChange[] = [];
      manager.subscribe((change) => changes.push(change));

      manager.setCatalog(
        makeCatalog(createCatalogItem("slack"), createCatalogItem("github")),
      );

      expect(changes[0]?.addedServers).toContain("slack");
      expect(changes[0]?.addedServers).toContain("github");
      expect(changes[0]?.removedServers).toEqual([]);
    });

    it("detects removed servers", () => {
      const manager = createCatalogManager();
      manager.setCatalog(
        makeCatalog(createCatalogItem("slack"), createCatalogItem("github")),
      );

      const changes: CatalogChange[] = [];
      manager.subscribe((change) => changes.push(change));

      manager.setCatalog(makeCatalog(createCatalogItem("slack")));

      expect(changes[0]?.removedServers).toEqual(["github"]);
      expect(changes[0]?.addedServers).toEqual([]);
    });

    it("detects approved tools changes", () => {
      const manager = createCatalogManager();
      manager.setCatalog(makeCatalog(createCatalogItem("slack", ["tool1"])));

      const changes: CatalogChange[] = [];
      manager.subscribe((change) => changes.push(change));

      manager.setCatalog(
        makeCatalog(createCatalogItem("slack", ["tool1", "tool2"])),
      );

      expect(changes[0]?.approvedToolsChanges).toEqual([
        { serverName: "slack", added: ["tool2"], removed: [] },
      ]);
    });

    it("detects approved prompts changes", () => {
      // Regression: prompt-only approval edits previously produced no change
      // record, so the resolver never recomputed and prompts/list_changed never
      // fired. The change must be detected just like a tool change.
      const manager = createCatalogManager();
      manager.setCatalog(
        makeCatalog(createCatalogItem("slack", undefined, ["greet"])),
      );

      const changes: CatalogChange[] = [];
      manager.subscribe((change) => changes.push(change));

      manager.setCatalog(
        makeCatalog(createCatalogItem("slack", undefined, ["farewell"])),
      );

      expect(changes[0]?.approvedPromptsChanges).toEqual([
        { serverName: "slack", added: ["farewell"], removed: ["greet"] },
      ]);
      expect(changes[0]?.approvedToolsChanges).toEqual([]);
    });

    it("detects display name changes by catalog item ID", () => {
      const manager = createCatalogManager();
      const item = createCatalogItem("atlassin");
      manager.setCatalog(makeCatalog(item));

      const changes: CatalogChange[] = [];
      manager.subscribe((change) => changes.push(change));
      manager.setCatalog(
        makeCatalog({
          ...item,
          server: { ...item.server, displayName: "Atlassin MCP" },
        }),
      );

      expect(changes[0]?.displayNameChanges).toEqual([
        {
          catalogItemId: item.server.id,
          serverName: item.server.name,
          displayName: "Atlassin MCP",
        },
      ]);
    });

    it("does not report an unchanged display name", () => {
      const manager = createCatalogManager();
      const item = createCatalogItem("atlassin");
      manager.setCatalog(makeCatalog(item));

      const changes: CatalogChange[] = [];
      manager.subscribe((change) => changes.push(change));
      manager.setCatalog(makeCatalog(item));

      expect(changes[0]?.displayNameChanges).toEqual([]);
    });

    it("notifies with empty change when approved tools are same but different order", () => {
      const manager = createCatalogManager();
      manager.setCatalog(
        makeCatalog(createCatalogItem("slack", ["tool1", "tool2"])),
      );

      const changes: CatalogChange[] = [];
      manager.subscribe((change) => changes.push(change));

      manager.setCatalog(
        makeCatalog(createCatalogItem("slack", ["tool2", "tool1"])),
      );

      expect(changes).toHaveLength(1);
      expect(changes[0]?.approvedToolsChanges).toEqual([]);
    });

    it("notifies with empty change when setCatalog called with identical data", () => {
      const manager = createCatalogManager();
      manager.setCatalog(
        makeCatalog(
          createCatalogItem("slack", ["tool1", "tool2"]),
          createCatalogItem("github"),
        ),
      );

      const changes: CatalogChange[] = [];
      manager.subscribe((change) => changes.push(change));

      manager.setCatalog(
        makeCatalog(
          createCatalogItem("slack", ["tool1", "tool2"]),
          createCatalogItem("github"),
        ),
      );
      expect(changes).toHaveLength(1);
      expect(changes[0]?.addedServers).toEqual([]);
      expect(changes[0]?.removedServers).toEqual([]);
      expect(changes[0]?.approvedToolsChanges).toEqual([]);
    });

    it("detects change from no restriction to having approved tools", () => {
      const manager = createCatalogManager();
      manager.setCatalog(makeCatalog(createCatalogItem("slack")));

      const changes: CatalogChange[] = [];
      manager.subscribe((change) => changes.push(change));

      manager.setCatalog(makeCatalog(createCatalogItem("slack", ["tool1"])));

      expect(changes[0]?.approvedToolsChanges).toEqual([
        { serverName: "slack", added: ["tool1"], removed: [] },
      ]);
    });

    it("detects change from having approved tools to no restriction", () => {
      const manager = createCatalogManager();
      manager.setCatalog(makeCatalog(createCatalogItem("slack", ["tool1"])));

      const changes: CatalogChange[] = [];
      manager.subscribe((change) => changes.push(change));

      manager.setCatalog(makeCatalog(createCatalogItem("slack")));

      expect(changes[0]?.approvedToolsChanges).toEqual([
        { serverName: "slack", added: [], removed: ["tool1"] },
      ]);
    });

    it("unsubscribe stops notifications", () => {
      const manager = createCatalogManager();
      const changes: CatalogChange[] = [];
      const unsubscribe = manager.subscribe((change) => changes.push(change));

      manager.setCatalog(makeCatalog(createCatalogItem("slack")));
      expect(changes).toHaveLength(1);

      unsubscribe();
      manager.setCatalog(makeCatalog(createCatalogItem("github")));
      expect(changes).toHaveLength(1);
    });

    it("does not report new servers as having changed approved tools", () => {
      const manager = createCatalogManager();
      manager.setCatalog(makeCatalog());

      const changes: CatalogChange[] = [];
      manager.subscribe((change) => changes.push(change));

      manager.setCatalog(makeCatalog(createCatalogItem("slack", ["tool1"])));

      expect(changes[0]?.addedServers).toEqual(["slack"]);
      expect(changes[0]?.approvedToolsChanges).toEqual([]);
    });

    it("does not report new servers as having changed static OAuth", () => {
      // The first catalog after a restart is diffed against an empty catalog;
      // reporting a change here deletes the server's persisted OAuth tokens.
      const manager = createCatalogManager();
      const changes: CatalogChange[] = [];
      manager.subscribe((change) => changes.push(change));

      manager.setCatalog(
        makeCatalog(
          createCatalogItemWithOAuth({ name: "gmail", id: "gmail-id" }),
        ),
      );

      expect(changes[0]?.addedServers).toEqual(["gmail"]);
      expect(changes[0]?.staticOauthPerServersChange).toEqual([]);
    });

    it("detects static OAuth changes on existing servers", () => {
      const manager = createCatalogManager();
      manager.setCatalog(
        makeCatalog(
          createCatalogItemWithOAuth({ name: "gmail", id: "gmail-id" }),
        ),
      );

      const changes: CatalogChange[] = [];
      manager.subscribe((change) => changes.push(change));

      manager.setCatalog(
        makeCatalog(
          createCatalogItemWithOAuth({
            name: "gmail",
            id: "gmail-id",
            oauthConfig: {
              ...BASE_CATALOG_OAUTH_CONFIG,
              credentials: {
                ...BASE_CATALOG_OAUTH_CONFIG.credentials,
                clientId: { type: "literal", value: "client-id-456" },
              },
            },
          }),
        ),
      );

      expect(changes[0]?.staticOauthPerServersChange).toEqual(["gmail"]);
    });
  });

  describe("#getCatalog", () => {
    it("returns catalog items after setCatalog", () => {
      const manager = createCatalogManager();
      manager.setCatalog(
        makeCatalog(
          createCatalogItem("slack", ["tool1"]),
          createCatalogItem("github"),
        ),
      );

      const catalog = manager.getCatalog();

      expect(catalog).toHaveLength(2);
      expect(catalog.map((c) => c.name).sort()).toEqual(["github", "slack"]);
    });

    it("returns a clone (not the original)", () => {
      const manager = createCatalogManager();
      manager.setCatalog(makeCatalog(createCatalogItem("slack")));

      const catalog1 = manager.getCatalog();
      const catalog2 = manager.getCatalog();

      expect(catalog1).not.toBe(catalog2);
      expect(catalog1[0]).not.toBe(catalog2[0]);
    });
  });

  describe("#getDisplayNameById and #getDisplayNameByName", () => {
    it("returns display names without requiring a catalog snapshot", () => {
      const manager = createCatalogManager();
      const item = createCatalogItem("slack");
      item.server.displayName = "Slack MCP";
      manager.setCatalog(makeCatalog(item));

      expect(manager.getDisplayNameById(item.server.id)).toBe("Slack MCP");
      expect(manager.getDisplayNameByName("SLACK")).toBe("Slack MCP");
    });

    it("returns undefined when no matching item exists", () => {
      const manager = createCatalogManager();
      manager.setCatalog(makeCatalog(createCatalogItem("slack")));

      expect(manager.getDisplayNameById("missing-id")).toBeUndefined();
      expect(manager.getDisplayNameByName("missing-server")).toBeUndefined();
    });
  });

  describe("#setCatalog — perCatalogItemOAuth", () => {
    it("populates perCatalogItemOAuth for items that have staticOauthConfig", () => {
      const manager = createCatalogManager();
      const itemId = uuidv7();

      manager.setCatalog(
        makeCatalog(createCatalogItemWithOAuth({ name: "slack", id: itemId })),
      );

      expect(manager.getPerCatalogItemOAuth(itemId)).toEqual(
        BASE_CATALOG_OAUTH_CONFIG,
      );
    });

    it("returns undefined for an id not present in the catalog", () => {
      const manager = createCatalogManager();
      manager.setCatalog(
        makeCatalog(
          createCatalogItemWithOAuth({ name: "slack", id: uuidv7() }),
        ),
      );

      expect(manager.getPerCatalogItemOAuth("non-existent-id")).toBeUndefined();
    });

    it("replaces the map entirely on a second setCatalog — no stale entries survive", () => {
      const manager = createCatalogManager();
      const oldId = uuidv7();
      const newId = uuidv7();

      manager.setCatalog(
        makeCatalog(createCatalogItemWithOAuth({ name: "slack", id: oldId })),
      );
      expect(manager.getPerCatalogItemOAuth(oldId)).toBeDefined();

      manager.setCatalog(
        makeCatalog(createCatalogItemWithOAuth({ name: "github", id: newId })),
      );

      expect(manager.getPerCatalogItemOAuth(oldId)).toBeUndefined();
      expect(manager.getPerCatalogItemOAuth(newId)).toBeDefined();
    });
  });

  describe("secret prefilled literal protection", () => {
    function createCatalogItemWithEnv(
      name: string,
      env: EnvRequirements,
    ): CatalogItemWire {
      return {
        server: {
          id: uuidv7(),
          name,
          displayName: name,
          config: {
            type: "stdio",
            command: "npx",
            args: ["-y", name],
            env,
          },
        },
      };
    }

    it("moves secret prefilled literal to EnvVarManager and replaces with fromEnv", () => {
      const envVarManager = new EnvVarManager(noOpLogger);
      const manager = new CatalogManager(
        noOpLogger,
        createStubIdentityService(enterpriseUserIdentity),
        envVarManager,
        true,
      );
      manager.setCatalog(
        makeCatalog(
          createCatalogItemWithEnv("my-server", {
            API_KEY: {
              kind: "fixed",
              prefilled: "super-secret-value",
              isSecret: true,
            },
          }),
        ),
      );

      const catalog = manager.getCatalog();
      const server = catalog[0];
      expect(server).toBeDefined();
      if (!server) return;
      const config = server.config;
      expect(config.type).toBe("stdio");
      if (config.type !== "stdio") return;

      const requirement = config.env?.["API_KEY"];
      expect(requirement).toBeDefined();
      if (!requirement) return;
      const expectedKey = toProcessEnvKey({
        serverName: "my-server",
        envVarName: "API_KEY",
      });
      expect(requirement.prefilled).toEqual({ fromEnv: expectedKey }); // The original prefilled literal is gone!
      expect(envVarManager.resolveTargetServerEnv(expectedKey)).toBe(
        "super-secret-value",
      ); // But resolvable via EnvVarManager
    });

    it("does not touch non-secret prefilled literals", () => {
      const manager = createCatalogManager();
      manager.setCatalog(
        makeCatalog(
          createCatalogItemWithEnv("my-server", {
            PORT: {
              kind: "fixed",
              prefilled: "8080",
              isSecret: false,
            },
          }),
        ),
      );

      const catalog = manager.getCatalog();
      const server = catalog[0];
      expect(server).toBeDefined();
      if (!server) return;
      const config = server.config;
      if (config.type !== "stdio") return;

      const portReq = config.env?.["PORT"];
      expect(portReq).toBeDefined();
      if (!portReq) return;
      expect(portReq.prefilled).toBe("8080"); // not a secret? prefilled literal is unchanged
    });

    it("does not touch secret prefilled that is already fromEnv", () => {
      const manager = createCatalogManager();
      manager.setCatalog(
        makeCatalog(
          createCatalogItemWithEnv("my-server", {
            API_KEY: {
              kind: "required",
              prefilled: { fromEnv: "EXISTING_ENV_VAR" },
              isSecret: true,
            },
          }),
        ),
      );

      const catalog = manager.getCatalog();
      const server = catalog[0];
      expect(server).toBeDefined();
      if (!server) return;
      const config = server.config;
      if (config.type !== "stdio") return;

      const apiKeyReq = config.env?.["API_KEY"];
      expect(apiKeyReq).toBeDefined();
      if (!apiKeyReq) return;
      expect(apiKeyReq.prefilled).toEqual({ fromEnv: "EXISTING_ENV_VAR" });
    });

    it("does not touch secret env vars without prefilled value", () => {
      const manager = createCatalogManager();
      manager.setCatalog(
        makeCatalog(
          createCatalogItemWithEnv("my-server", {
            API_KEY: {
              kind: "required",
              isSecret: true,
            },
          }),
        ),
      );

      const catalog = manager.getCatalog();
      const server = catalog[0];
      expect(server).toBeDefined();
      if (!server) return;
      const config = server.config;
      if (config.type !== "stdio") return;

      const apiKeyReq = config.env?.["API_KEY"];
      expect(apiKeyReq).toBeDefined();
      if (!apiKeyReq) return;
      expect(apiKeyReq.prefilled).toBeUndefined();
    });

    it("handles multiple env vars, protecting only secret literals", () => {
      const manager = createCatalogManager();
      manager.setCatalog(
        makeCatalog(
          createCatalogItemWithEnv("my-server", {
            SECRET_KEY: {
              kind: "fixed",
              prefilled: "secret-123",
              isSecret: true,
            },
            PUBLIC_PORT: {
              kind: "fixed",
              prefilled: "3000",
              isSecret: false,
            },
            OPTIONAL_SECRET: {
              kind: "optional",
              prefilled: "opt-secret",
              isSecret: true,
            },
          }),
        ),
      );

      const catalog = manager.getCatalog();
      const server = catalog[0];
      expect(server).toBeDefined();
      if (!server) return;
      const config = server.config;
      if (config.type !== "stdio") return;

      const secretKeyReq = config.env?.["SECRET_KEY"];
      const publicPortReq = config.env?.["PUBLIC_PORT"];
      const optionalSecretReq = config.env?.["OPTIONAL_SECRET"];
      expect(secretKeyReq).toBeDefined();
      expect(publicPortReq).toBeDefined();
      expect(optionalSecretReq).toBeDefined();
      if (!secretKeyReq || !publicPortReq || !optionalSecretReq) return;
      expect(secretKeyReq.prefilled).toEqual({
        fromEnv: toProcessEnvKey({
          serverName: "my-server",
          envVarName: "SECRET_KEY",
        }),
      });
      expect(publicPortReq.prefilled).toBe("3000");
      expect(optionalSecretReq.prefilled).toEqual({
        fromEnv: toProcessEnvKey({
          serverName: "my-server",
          envVarName: "OPTIONAL_SECRET",
        }),
      });
    });

    it("skips non-stdio config types", () => {
      const manager = createCatalogManager();
      const sseItem: CatalogItemWire = {
        server: {
          id: uuidv7(),
          name: "sse-server",
          displayName: "sse-server",
          config: {
            type: "sse",
            url: "https://example.com/sse",
          },
        },
      };

      manager.setCatalog(makeCatalog(sseItem));

      const catalog = manager.getCatalog();
      const server = catalog[0];
      expect(server).toBeDefined();
      if (!server) return;
      expect(server.config.type).toBe("sse");
    });
  });
});

describe("toProcessEnvKey", () => {
  it("prefixes with MCPX and uppercases", () => {
    expect(
      toProcessEnvKey({ serverName: "my-server", envVarName: "API_KEY" }),
    ).toBe("MCPX_MY_SERVER_API_KEY_PREFILLED");
  });

  it("replaces non-alphanumeric characters with underscores", () => {
    expect(
      toProcessEnvKey({ serverName: "my.server-v2", envVarName: "api-key" }),
    ).toBe("MCPX_MY_SERVER_V2_API_KEY_PREFILLED");
  });

  it("handles already uppercased input", () => {
    expect(toProcessEnvKey({ serverName: "SLACK", envVarName: "TOKEN" })).toBe(
      "MCPX_SLACK_TOKEN_PREFILLED",
    );
  });

  it("replaces spaces with underscores", () => {
    expect(
      toProcessEnvKey({ serverName: "my server", envVarName: "API KEY" }),
    ).toBe("MCPX_MY_SERVER_API_KEY_PREFILLED");
  });

  it("collapses consecutive special characters into a single underscore", () => {
    expect(
      toProcessEnvKey({ serverName: "my--server", envVarName: "API..KEY" }),
    ).toBe("MCPX_MY_SERVER_API_KEY_PREFILLED");
  });

  it("handles empty server name", () => {
    expect(toProcessEnvKey({ serverName: "", envVarName: "API_KEY" })).toBe(
      "MCPX_API_KEY_PREFILLED",
    );
  });

  it("handles empty env var name", () => {
    expect(toProcessEnvKey({ serverName: "slack", envVarName: "" })).toBe(
      "MCPX_SLACK_PREFILLED",
    );
  });

  it("strips unicode and emoji characters", () => {
    expect(
      toProcessEnvKey({ serverName: "server-🚀", envVarName: "tökén" }),
    ).toBe("MCPX_SERVER_T_K_N_PREFILLED");
  });

  it("handles names with slashes and colons", () => {
    expect(
      toProcessEnvKey({ serverName: "@org/server", envVarName: "ns:key" }),
    ).toBe("MCPX_ORG_SERVER_NS_KEY_PREFILLED");
  });

  it("handles numeric-only names", () => {
    expect(toProcessEnvKey({ serverName: "123", envVarName: "456" })).toBe(
      "MCPX_123_456_PREFILLED",
    );
  });
});
