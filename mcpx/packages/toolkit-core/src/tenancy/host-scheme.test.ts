import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildHostScheme,
  DEFAULT_HOST_TEMPLATES,
  HostTemplates,
  hostTemplatesSchema,
  SURFACES,
  TenantSurface,
} from "./host-scheme.js";

// As deployed on the shared GCP sandbox (mcpx-mt).
const GCP_SANDBOX_TEMPLATES: HostTemplates = {
  admin: "mcpx-admin-{tenant}.*",
  app: "mcpx-webserver-{tenant}.*",
  auth: "mcpx-auth-{tenant}.*",
  ui: "mcpx-ui-{tenant}.*",
  router: "mcpx-{tenant}.*",
};

const LEADING_WILDCARD_TEMPLATES: HostTemplates = {
  admin: "*.{tenant}.admin.example.com",
  app: "*.{tenant}.app.example.com",
  auth: "*.{tenant}.auth.example.com",
  ui: "*.{tenant}.ui.example.com",
  router: "*.{tenant}.example.com",
};

describe("default scheme", () => {
  const scheme = buildHostScheme(DEFAULT_HOST_TEMPLATES);

  describe("parse", () => {
    it.each([
      ["admin-acme.aigateway.example.com", "admin"],
      ["app-acme.aigateway.example.com", "app"],
      ["auth-acme.aigateway.example.com", "auth"],
      ["ui-acme.aigateway.example.com", "ui"],
    ])("reads the surface and account id off %s", (host, surface) => {
      expect(scheme.parse(host)).toEqual({
        kind: "tenant",
        surface,
        accountId: "acme",
        wildcard: "aigateway.example.com",
      });
    });

    it("treats an unprefixed label as the router's, with the whole label as account id", () => {
      expect(scheme.parse("acme.aigateway.example.com")).toEqual({
        kind: "tenant",
        surface: "router",
        accountId: "acme",
        wildcard: "aigateway.example.com",
      });
    });

    it("returns the text the * matched as the wildcard", () => {
      expect(
        scheme.parse("admin-acme.aigateway.lunar-pipeline.boomi.com"),
      ).toEqual({
        kind: "tenant",
        surface: "admin",
        accountId: "acme",
        wildcard: "aigateway.lunar-pipeline.boomi.com",
      });
    });

    it("keeps the dashes of an account id", () => {
      expect(scheme.parse("admin-acme-eu-1.aigateway.example.com")).toEqual({
        kind: "tenant",
        surface: "admin",
        accountId: "acme-eu-1",
        wildcard: "aigateway.example.com",
      });
      expect(scheme.parse("acme-eu-1.aigateway.example.com")).toEqual({
        kind: "tenant",
        surface: "router",
        accountId: "acme-eu-1",
        wildcard: "aigateway.example.com",
      });
    });

    it("lowercases the host and drops the port", () => {
      expect(
        scheme.parse("Admin-FlowAutomation-ZQCHDQ.Example.com:8443"),
      ).toEqual({
        kind: "tenant",
        surface: "admin",
        accountId: "flowautomation-zqchdq",
        wildcard: "example.com",
      });
    });

    it.each(["admin-acme.example.com.", "Admin-Acme.Example.com.:8443"])(
      "ignores the DNS root dot in %s",
      (host) => {
        expect(scheme.parse(host)).toEqual({
          kind: "tenant",
          surface: "admin",
          accountId: "acme",
          wildcard: "example.com",
        });
      },
    );

    it("does not take a label that merely starts like a prefix", () => {
      expect(scheme.parse("application.example.com")).toEqual({
        kind: "tenant",
        surface: "router",
        accountId: "application",
        wildcard: "example.com",
      });
    });

    it("reads a prefix followed by a dash as a plain router label", () => {
      expect(scheme.parse("admin--acme.example.com")).toEqual({
        kind: "tenant",
        surface: "router",
        accountId: "admin--acme",
        wildcard: "example.com",
      });
    });

    it.each([
      ["an empty host", ""],
      ["a single-label host", "localhost"],
      ["a single-label host with a port", "localhost:9523"],
      ["an IPv4 address", "10.0.0.1"],
      ["an IPv4 address with a port", "10.0.0.1:8080"],
      ["an IPv4 address with a trailing dot", "10.0.0.1."],
      ["a shortened IPv4 address", "192.0.513"],
      ["a hexadecimal IPv4 address", "0xc0.0.2.1"],
      ["an IPv6 address with a port", "[::1]:8080"],
      ["an IPv6 address", "[2001:db8::1]"],
      ["a prefix with nothing after it", "admin-.example.com"],
      ["an empty first label", ".example.com"],
      ["a label that starts with a dash", "-acme.example.com"],
      ["a label that ends with a dash", "acme-.example.com"],
      ["a label with an underscore", "ac_me.example.com"],
      ["a parent domain with userinfo after it", "acme.x.com@evil.com"],
      ["a parent domain with a path after it", "acme.evil.com/x"],
      ["a parent domain with a fragment after it", "acme.evil.com#"],
      ["a parent domain with a space in it", "acme.a b"],
      ["a parent domain with an empty label", "acme.x..com"],
      ["two trailing dots", "acme.example.com.."],
    ])("returns unknown for %s", (_name, host) => {
      expect(scheme.parse(host)).toEqual({ kind: "unknown" });
    });
  });

  describe("render", () => {
    it("puts the account id and the wildcard back into the template", () => {
      expect(
        scheme.render({
          surface: "admin",
          accountId: "acme",
          wildcard: "aigateway.lunar-pipeline.boomi.com",
        }),
      ).toBe("admin-acme.aigateway.lunar-pipeline.boomi.com");
      expect(
        scheme.render({
          surface: "router",
          accountId: "acme",
          wildcard: "aigateway.example.com",
        }),
      ).toBe("acme.aigateway.example.com");
    });

    it("returns a lowercase hostname", () => {
      expect(
        scheme.render({
          surface: "auth",
          accountId: "FlowAutomation-ZQCHDQ",
          wildcard: "Example.com",
        }),
      ).toBe("auth-flowautomation-zqchdq.example.com");
    });

    it("refuses to render a template with a * when no wildcard is given", () => {
      expect(() => scheme.render({ surface: "ui", accountId: "acme" })).toThrow(
        /needs a wildcard/,
      );
    });

    it.each([
      ["userinfo", "x.com@evil.com"],
      ["a path", "evil.com/x"],
      ["a fragment", "evil.com#"],
      ["a space", "a b"],
      ["an empty label", "x..com"],
      ["a leading dot", ".x.com"],
      ["a trailing dot", "x.com."],
      ["a port", "x.com:8080"],
    ])("refuses a wildcard with %s", (_name, wildcard) => {
      expect(() =>
        scheme.render({ surface: "auth", accountId: "acme", wildcard }),
      ).toThrow(/does not read back/);
    });
  });

  describe("isAddressableAccountId", () => {
    it("requires the wildcard used by the templates", () => {
      expect(scheme.isAddressableAccountId({ accountId: "acme" })).toBe(false);
    });

    it.each(["admin-acme", "app-acme", "auth-acme", "ui-acme", "ADMIN-acme"])(
      "refuses %s, which would be read as a surface",
      (accountId) => {
        expect(
          scheme.isAddressableAccountId({ accountId, wildcard: "example.com" }),
        ).toBe(false);
      },
    );

    it.each(["ac_me", "-acme", "acme-"])(
      "refuses %s, which is no valid host label",
      (accountId) => {
        expect(
          scheme.isAddressableAccountId({ accountId, wildcard: "example.com" }),
        ).toBe(false);
      },
    );

    it.each([
      "acme",
      "flowautomation-ZQCHDQ",
      "application",
      "administrator",
      "default",
      "default-corp",
    ])("allows %s", (accountId) => {
      expect(
        scheme.isAddressableAccountId({ accountId, wildcard: "example.com" }),
      ).toBe(true);
    });
  });
});

describe("a template without a *", () => {
  const scheme = buildHostScheme({
    ...DEFAULT_HOST_TEMPLATES,
    admin: "admin-{tenant}.example.com",
  });

  it("parses without a wildcard", () => {
    expect(scheme.parse("admin-acme.example.com")).toEqual({
      kind: "tenant",
      surface: "admin",
      accountId: "acme",
    });
  });

  it("renders without a wildcard, and ignores one that is given", () => {
    expect(scheme.render({ surface: "admin", accountId: "acme" })).toBe(
      "admin-acme.example.com",
    );
    expect(
      scheme.render({ surface: "admin", accountId: "acme", wildcard: "x.io" }),
    ).toBe("admin-acme.example.com");
  });
});

it("requires a multi-label hostname even when a template can match a single label", () => {
  const scheme = buildHostScheme({
    ...DEFAULT_HOST_TEMPLATES,
    router: "{tenant}",
  });
  expect(scheme.parse("localhost:9523")).toEqual({ kind: "unknown" });
  expect(
    scheme.isAddressableAccountId({
      accountId: "acme",
      wildcard: "example.com",
    }),
  ).toBe(false);
  expect(() => scheme.render({ surface: "router", accountId: "acme" })).toThrow(
    /does not read back/,
  );
});

it("checks a scheme with fixed hostnames without a wildcard", () => {
  const scheme = buildHostScheme({
    admin: "admin-{tenant}.example.com",
    app: "app-{tenant}.example.com",
    auth: "auth-{tenant}.example.com",
    ui: "ui-{tenant}.example.com",
    router: "{tenant}.example.com",
  });
  expect(scheme.isAddressableAccountId({ accountId: "acme" })).toBe(true);
  expect(scheme.isAddressableAccountId({ accountId: "admin-acme" })).toBe(
    false,
  );
});

it("refuses to render a sibling hostname that the browser would use as an IP", () => {
  const scheme = buildHostScheme({
    ...DEFAULT_HOST_TEMPLATES,
    ui: "*.ui-{tenant}.example.com",
  });
  const host = scheme.parse("0.513.ui-192.example.com");
  expect(host).toEqual({
    kind: "tenant",
    surface: "ui",
    accountId: "192",
    wildcard: "0.513",
  });
  expect(
    scheme.isAddressableAccountId({ accountId: "192", wildcard: "0.513" }),
  ).toBe(false);
  expect(() =>
    scheme.render({ surface: "router", accountId: "192", wildcard: "0.513" }),
  ).toThrow(/does not read back/);
});

it("reads back a host rendered from a template ending in a DNS root dot", () => {
  const scheme = buildHostScheme(
    hostTemplatesSchema.parse({
      ...DEFAULT_HOST_TEMPLATES,
      admin: "admin-{tenant}.example.com.",
    }),
  );
  const host = scheme.render({ surface: "admin", accountId: "acme" });
  expect(host).toBe("admin-acme.example.com.");
  expect(scheme.parse(host)).toEqual({
    kind: "tenant",
    surface: "admin",
    accountId: "acme",
  });
});

describe("a nested scheme (surface as a label after the tenant)", () => {
  // This reflects our ability to react to a different addressing strategy, in case we need to
  const scheme = buildHostScheme({
    admin: "{tenant}.admin.*",
    app: "{tenant}.app.*",
    auth: "{tenant}.auth.*",
    ui: "{tenant}.ui.*",
    router: "{tenant}.*",
  });

  it("reads the surface and account id off the configured layout", () => {
    expect(scheme.parse("acme.admin.sandbox.example.com")).toEqual({
      kind: "tenant",
      surface: "admin",
      accountId: "acme",
      wildcard: "sandbox.example.com",
    });
    expect(scheme.parse("acme.sandbox.example.com")).toEqual({
      kind: "tenant",
      surface: "router",
      accountId: "acme",
      wildcard: "sandbox.example.com",
    });
  });

  it("no longer reads a dash prefix as a surface", () => {
    // An alleged gotcha, watch out
    expect(scheme.parse("admin-acme.sandbox.example.com")).toEqual({
      kind: "tenant",
      surface: "router",
      accountId: "admin-acme",
      wildcard: "sandbox.example.com",
    });
  });

  it("refuses what this layout cannot address, and no more", () => {
    expect(
      scheme.isAddressableAccountId({
        accountId: "admin-acme",
        wildcard: "example.com",
      }),
    ).toBe(true);
    expect(
      scheme.isAddressableAccountId({
        accountId: "ac_me",
        wildcard: "example.com",
      }),
    ).toBe(false);
  });

  it("refuses to render a host that the wildcard turns into another surface", () => {
    // `acme.admin.x.com` is the admin surface under `x.com`, not the router
    // under `admin.x.com`.
    expect(
      scheme.isAddressableAccountId({
        accountId: "acme",
        wildcard: "admin.x.com",
      }),
    ).toBe(false);
    expect(() =>
      scheme.render({
        surface: "router",
        accountId: "acme",
        wildcard: "admin.x.com",
      }),
    ).toThrow(/does not read back/);
  });
});

describe("a surface whose host can read as another surface's", () => {
  // `ops-admin-acme` is the admin surface's host for `acme`, and the ui
  // surface's host for `admin-acme`.
  const scheme = buildHostScheme({
    admin: "ops-admin-{tenant}.*",
    app: "ops-app-{tenant}.*",
    auth: "ops-auth-{tenant}.*",
    ui: "ops-{tenant}.*",
    router: "{tenant}.*",
  });

  it("refuses an id that only the router could address", () => {
    expect(
      scheme.parse(
        scheme.render({
          surface: "router",
          accountId: "admin-acme",
          wildcard: "example.com",
        }),
      ),
    ).toEqual({
      kind: "tenant",
      surface: "router",
      accountId: "admin-acme",
      wildcard: "example.com",
    });
    expect(
      scheme.isAddressableAccountId({
        accountId: "admin-acme",
        wildcard: "example.com",
      }),
    ).toBe(false);
  });

  it("refuses to render that id on the surface that would lose it", () => {
    expect(() =>
      scheme.render({
        surface: "ui",
        accountId: "admin-acme",
        wildcard: "example.com",
      }),
    ).toThrow(/does not read back/);
  });
});

it("uses the supplied wildcard for a surface that can collide with a fixed host", () => {
  const scheme = buildHostScheme({
    admin: "{tenant}.admin.example.com",
    app: "{tenant}.admin.*",
    auth: "{tenant}.auth.*",
    ui: "{tenant}.ui.*",
    router: "{tenant}.router.*",
  });
  const input = { surface: "app", accountId: "acme" } as const;

  expect(
    scheme.isAddressableAccountId({
      accountId: input.accountId,
      wildcard: "sandbox.example.net",
    }),
  ).toBe(true);
  expect(
    scheme.isAddressableAccountId({
      accountId: input.accountId,
      wildcard: "example.com",
    }),
  ).toBe(false);
  expect(scheme.render({ ...input, wildcard: "sandbox.example.net" })).toBe(
    "acme.admin.sandbox.example.net",
  );
  expect(() => scheme.render({ ...input, wildcard: "example.com" })).toThrow(
    /does not read back/,
  );
});

it("checks with the actual number of wildcard labels", () => {
  // The router host `a.b.admin.example.com` is the admin host for `b`.
  const scheme = buildHostScheme(LEADING_WILDCARD_TEMPLATES);
  expect(
    scheme.isAddressableAccountId({ accountId: "admin", wildcard: "a.b" }),
  ).toBe(false);
  expect(
    scheme.isAddressableAccountId({ accountId: "admin", wildcard: "sandbox" }),
  ).toBe(true);
  expect(
    scheme.isAddressableAccountId({ accountId: "acme", wildcard: "a.b" }),
  ).toBe(true);
});

describe("an environment prefix joined with a dash", () => {
  const scheme = buildHostScheme({
    admin: "sandbox-admin-{tenant}.*",
    app: "sandbox-app-{tenant}.*",
    auth: "sandbox-auth-{tenant}.*",
    ui: "sandbox-ui-{tenant}.*",
    router: "sandbox-{tenant}.*",
  });

  it("reads the surface and account id behind the environment prefix", () => {
    expect(scheme.parse("sandbox-admin-acme.example.com")).toEqual({
      kind: "tenant",
      surface: "admin",
      accountId: "acme",
      wildcard: "example.com",
    });
    expect(scheme.parse("sandbox-acme.example.com")).toEqual({
      kind: "tenant",
      surface: "router",
      accountId: "acme",
      wildcard: "example.com",
    });
  });

  it("keeps the dashes of an account id", () => {
    expect(scheme.parse("sandbox-acme-eu-1.example.com")).toEqual({
      kind: "tenant",
      surface: "router",
      accountId: "acme-eu-1",
      wildcard: "example.com",
    });
  });

  it("does not read a host outside the environment as a tenant", () => {
    expect(scheme.parse("acme.example.com")).toEqual({ kind: "unknown" });
    expect(scheme.parse("admin-acme.example.com")).toEqual({
      kind: "unknown",
    });
  });

  it("refuses an account id the router host would confuse with a surface", () => {
    expect(
      scheme.isAddressableAccountId({
        accountId: "admin-acme",
        wildcard: "example.com",
      }),
    ).toBe(false);
    expect(
      scheme.isAddressableAccountId({
        accountId: "acme",
        wildcard: "example.com",
      }),
    ).toBe(true);
  });
});

describe("the GCP sandbox scheme", () => {
  const scheme = buildHostScheme(GCP_SANDBOX_TEMPLATES);

  it("reads the webserver prefix as the app surface", () => {
    expect(scheme.parse("mcpx-webserver-acme.sandbox.lunar.dev")).toEqual({
      kind: "tenant",
      surface: "app",
      accountId: "acme",
      wildcard: "sandbox.lunar.dev",
    });
  });

  it.each(["webserver-acme", "admin-acme", "auth-acme", "ui-acme"])(
    "refuses %s, whose router host would be read as another surface",
    (accountId) => {
      expect(
        scheme.isAddressableAccountId({ accountId, wildcard: "lunar.dev" }),
      ).toBe(false);
    },
  );

  it.each(["acme", "app-acme", "webserver"])("allows %s", (accountId) => {
    expect(
      scheme.isAddressableAccountId({ accountId, wildcard: "lunar.dev" }),
    ).toBe(true);
  });
});

describe("an environment label before the tenant", () => {
  const scheme = buildHostScheme(LEADING_WILDCARD_TEMPLATES);

  it("reads the tenant out of the second label, and the labels before it as the wildcard", () => {
    expect(scheme.parse("sandbox.acme.example.com")).toEqual({
      kind: "tenant",
      surface: "router",
      accountId: "acme",
      wildcard: "sandbox",
    });
    expect(scheme.parse("eu.sandbox.acme.admin.example.com")).toEqual({
      kind: "tenant",
      surface: "admin",
      accountId: "acme",
      wildcard: "eu.sandbox",
    });
  });

  it("renders the wildcard in front of the tenant", () => {
    expect(
      scheme.render({ surface: "ui", accountId: "acme", wildcard: "sandbox" }),
    ).toBe("sandbox.acme.ui.example.com");
  });
});

describe("round trip", () => {
  const ACCOUNT_IDS = [
    "acme",
    "Acme",
    "acme-eu-1",
    "flowautomation-ZQCHDQ",
    "application",
    "administrator",
    "a",
    "1",
  ];

  describe.each([
    [
      "the defaults",
      DEFAULT_HOST_TEMPLATES,
      "aigateway.lunar-pipeline.boomi.com",
    ],
    ["the GCP sandbox", GCP_SANDBOX_TEMPLATES, "sandbox.lunar.dev"],
    ["a leading *", LEADING_WILDCARD_TEMPLATES, "eu.sandbox"],
  ])("with %s", (_name, templates, wildcard) => {
    const scheme = buildHostScheme(templates);
    const addressable = ACCOUNT_IDS.filter((accountId) =>
      scheme.isAddressableAccountId({ accountId, wildcard }),
    );

    it("addresses every sample id", () => {
      expect(addressable).toEqual(ACCOUNT_IDS);
    });

    it.each(
      SURFACES.flatMap((surface) =>
        addressable.map((id): [TenantSurface, string] => [surface, id]),
      ),
    )("parse(render(x)) gives back %s for %s", (surface, accountId) => {
      const host = scheme.render({ surface, accountId, wildcard });
      expect(scheme.parse(host)).toEqual({
        kind: "tenant",
        surface,
        accountId: accountId.toLowerCase(),
        wildcard,
      });
    });
  });
});

describe("hostTemplatesSchema", () => {
  it.each([
    ["the default templates", DEFAULT_HOST_TEMPLATES],
    ["the GCP sandbox templates", GCP_SANDBOX_TEMPLATES],
    ["leading * templates", LEADING_WILDCARD_TEMPLATES],
  ])("accepts %s", (_name, templates) => {
    expect(hostTemplatesSchema.safeParse(templates).success).toBe(true);
  });

  it("accepts a template without a *", () => {
    expect(
      hostTemplatesSchema.safeParse({
        ...DEFAULT_HOST_TEMPLATES,
        admin: "admin-{tenant}.example.com",
      }).success,
    ).toBe(true);
  });

  it("requires every surface", () => {
    const { router: _router, ...withoutRouter } = DEFAULT_HOST_TEMPLATES;
    expect(hostTemplatesSchema.safeParse(withoutRouter).success).toBe(false);
  });

  it("refuses an unknown surface", () => {
    expect(
      hostTemplatesSchema.safeParse({ ...DEFAULT_HOST_TEMPLATES, extra: "x" })
        .success,
    ).toBe(false);
  });

  it.each([
    ["a single label", "{tenant}"],
    ["a single label followed by a root dot", "{tenant}."],
    ["an empty label", "{tenant}..example.com"],
    ["no {tenant}", "admin.*"],
    ["two {tenant}", "{tenant}.{tenant}.*"],
    ["two *", "*.admin-{tenant}.*"],
    ["two * on one side", "admin-{tenant}.*.*"],
    ["a * joined to {tenant} with a dash", "*-{tenant}.admin.example.com"],
    ["a * joined to {tenant} directly", "admin-{tenant}*.example.com"],
    ["a * inside a label", "admin-{tenant}.x*y.com"],
    ["an uppercase letter", "Admin-{tenant}.*"],
    ["a space", "admin {tenant}.*"],
    ["a slash", "admin-{tenant}.*/x"],
  ])("refuses a template with %s", (_name, template) => {
    expect(
      hostTemplatesSchema.safeParse({
        ...DEFAULT_HOST_TEMPLATES,
        admin: template,
      }).success,
    ).toBe(false);
  });
});

// *************************************************************************
// * If this test fails, a file in src/tenancy imports something other     *
// * than zod or its own files. The UIs bundle this subpath for the        *
// * browser, and Vite only warns on a Node import, so the UI would break  *
// * at runtime with nothing red in CI.                                    *
// *                                                                       *
// * Keep Node and server code out of src/tenancy: put it in the backend   *
// * package that needs it (toolkit-backend's mapping/tenant-host.ts       *
// * wraps this scheme for server-only rules).                             *
// *************************************************************************
describe("@mcpx/toolkit-core/tenancy", () => {
  it("imports nothing but zod", () => {
    // Jest runs these tests as CommonJS, where import.meta is not available.
    const dir = __dirname;
    const sources = readdirSync(dir).filter(
      (file) => file.endsWith(".ts") && !file.endsWith(".test.ts"),
    );
    const specifiers = sources.flatMap((file) =>
      [
        ...readFileSync(join(dir, file), "utf8").matchAll(
          /(?:^|\s)(?:import|export)\s[^;]*?from\s+"([^"]+)"/g,
        ),
      ].map((match) => match[1]),
    );
    expect(specifiers.length).toBeGreaterThan(0);
    expect(
      specifiers.filter((s) => s !== "zod" && !s?.startsWith("./")),
    ).toEqual([]);
  });
});
