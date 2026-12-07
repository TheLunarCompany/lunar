import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildHostScheme,
  HostTemplates,
  hostTemplatesSchema,
  SURFACES,
  TenantSurface,
} from "./host-scheme.js";

const EXAMPLE_TEMPLATES: HostTemplates = {
  admin: "admin-{tenant}.aigateway.example.com",
  app: "app-{tenant}.aigateway.example.com",
  auth: "auth-{tenant}.aigateway.example.com",
  ui: "ui-{tenant}.aigateway.example.com",
  router: "{tenant}.aigateway.example.com",
};

// As deployed on the shared GCP sandbox (mcpx-mt).
const GCP_SANDBOX_TEMPLATES: HostTemplates = {
  admin: "mcpx-admin-{tenant}.lunar.dev",
  app: "mcpx-webserver-{tenant}.lunar.dev",
  auth: "mcpx-auth-{tenant}.lunar.dev",
  ui: "mcpx-ui-{tenant}.lunar.dev",
  router: "mcpx-{tenant}.lunar.dev",
};

// The layout of a Boomi install.
const BOOMI_TEMPLATES: HostTemplates = {
  admin: "admin-{tenant}.aigateway.lunar-pipeline.boomi.com",
  app: "app-{tenant}.aigateway.lunar-pipeline.boomi.com",
  auth: "auth-{tenant}.aigateway.lunar-pipeline.boomi.com",
  ui: "ui-{tenant}.aigateway.lunar-pipeline.boomi.com",
  router: "{tenant}.aigateway.lunar-pipeline.boomi.com",
};

describe("a scheme with a prefix per surface", () => {
  const scheme = buildHostScheme(EXAMPLE_TEMPLATES);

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
      });
    });

    it("treats an unprefixed label as the router's, with the whole label as account id", () => {
      expect(scheme.parse("acme.aigateway.example.com")).toEqual({
        kind: "tenant",
        surface: "router",
        accountId: "acme",
      });
    });

    it("keeps the dashes of an account id", () => {
      expect(scheme.parse("admin-acme-eu-1.aigateway.example.com")).toEqual({
        kind: "tenant",
        surface: "admin",
        accountId: "acme-eu-1",
      });
      expect(scheme.parse("acme-eu-1.aigateway.example.com")).toEqual({
        kind: "tenant",
        surface: "router",
        accountId: "acme-eu-1",
      });
    });

    it("lowercases the host and drops the port", () => {
      expect(
        scheme.parse("Admin-FlowAutomation-ZQCHDQ.AIGateway.Example.com:8443"),
      ).toEqual({
        kind: "tenant",
        surface: "admin",
        accountId: "flowautomation-zqchdq",
      });
    });

    it.each([
      "admin-acme.aigateway.example.com.",
      "Admin-Acme.AIGateway.Example.com.:8443",
    ])("ignores the DNS root dot in %s", (host) => {
      expect(scheme.parse(host)).toEqual({
        kind: "tenant",
        surface: "admin",
        accountId: "acme",
      });
    });

    it("does not take a label that merely starts like a prefix", () => {
      expect(scheme.parse("application.aigateway.example.com")).toEqual({
        kind: "tenant",
        surface: "router",
        accountId: "application",
      });
    });

    it("reads a prefix followed by a dash as a plain router label", () => {
      expect(scheme.parse("admin--acme.aigateway.example.com")).toEqual({
        kind: "tenant",
        surface: "router",
        accountId: "admin--acme",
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
      ["a host on another domain", "admin-acme.example.com"],
      ["a host one label deeper", "acme.eu.aigateway.example.com"],
      ["the install's domain itself", "aigateway.example.com"],
      ["a prefix with nothing after it", "admin-.aigateway.example.com"],
      ["an empty first label", ".aigateway.example.com"],
      ["a label that starts with a dash", "-acme.aigateway.example.com"],
      ["a label that ends with a dash", "acme-.aigateway.example.com"],
      ["a label with an underscore", "ac_me.aigateway.example.com"],
      ["userinfo after the domain", "acme.aigateway.example.com@evil.com"],
      ["a path after the domain", "acme.aigateway.example.com/x"],
      ["a fragment after the domain", "acme.aigateway.example.com#"],
      ["two trailing dots", "acme.aigateway.example.com.."],
    ])("returns unknown for %s", (_name, host) => {
      expect(scheme.parse(host)).toEqual({ kind: "unknown" });
    });
  });

  describe("render", () => {
    it("puts the account id into the surface's template", () => {
      expect(scheme.render({ surface: "admin", accountId: "acme" })).toBe(
        "admin-acme.aigateway.example.com",
      );
      expect(scheme.render({ surface: "router", accountId: "acme" })).toBe(
        "acme.aigateway.example.com",
      );
    });

    it("returns a lowercase hostname", () => {
      expect(
        scheme.render({ surface: "auth", accountId: "FlowAutomation-ZQCHDQ" }),
      ).toBe("auth-flowautomation-zqchdq.aigateway.example.com");
    });

    it("fills the template for an id the scheme cannot address, without reading it back", () => {
      const host = scheme.render({
        surface: "router",
        accountId: "admin-acme",
      });
      expect(host).toBe("admin-acme.aigateway.example.com");
      expect(scheme.parse(host)).toEqual({
        kind: "tenant",
        surface: "admin",
        accountId: "acme",
      });
    });
  });

  describe("isAddressableAccountId", () => {
    it.each(["admin-acme", "app-acme", "auth-acme", "ui-acme", "ADMIN-acme"])(
      "refuses %s, which would be read as a surface",
      (accountId) => {
        expect(scheme.isAddressableAccountId(accountId)).toBe(false);
      },
    );

    it.each(["ac_me", "-acme", "acme-", "", "acme.eu", "acme@evil.com"])(
      "refuses %j, which is no valid host label",
      (accountId) => {
        expect(scheme.isAddressableAccountId(accountId)).toBe(false);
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
      expect(scheme.isAddressableAccountId(accountId)).toBe(true);
    });
  });
});

it("reads back a host rendered from a template ending in a DNS root dot", () => {
  const scheme = buildHostScheme(
    hostTemplatesSchema.parse({
      ...EXAMPLE_TEMPLATES,
      admin: "admin-{tenant}.aigateway.example.com.",
    }),
  );
  const host = scheme.render({ surface: "admin", accountId: "acme" });
  expect(host).toBe("admin-acme.aigateway.example.com.");
  expect(scheme.parse(host)).toEqual({
    kind: "tenant",
    surface: "admin",
    accountId: "acme",
  });
});

it("refuses an id whose host the browser would use as an IP", () => {
  const scheme = buildHostScheme({
    ...EXAMPLE_TEMPLATES,
    router: "router.{tenant}",
  });
  expect(scheme.render({ surface: "router", accountId: "192" })).toBe(
    "router.192",
  );
  expect(scheme.parse("router.192")).toEqual({ kind: "unknown" });
  expect(scheme.isAddressableAccountId("192")).toBe(false);
  expect(scheme.isAddressableAccountId("acme")).toBe(true);
});

describe("a nested scheme (surface as a label after the tenant)", () => {
  // This reflects our ability to react to a different addressing strategy, in case we need to
  const scheme = buildHostScheme({
    admin: "{tenant}.admin.example.com",
    app: "{tenant}.app.example.com",
    auth: "{tenant}.auth.example.com",
    ui: "{tenant}.ui.example.com",
    router: "{tenant}.example.com",
  });

  it("reads the surface and account id off the configured layout", () => {
    expect(scheme.parse("acme.admin.example.com")).toEqual({
      kind: "tenant",
      surface: "admin",
      accountId: "acme",
    });
    expect(scheme.parse("acme.example.com")).toEqual({
      kind: "tenant",
      surface: "router",
      accountId: "acme",
    });
  });

  it("no longer reads a dash prefix as a surface", () => {
    // An alleged gotcha, watch out
    expect(scheme.parse("admin-acme.example.com")).toEqual({
      kind: "tenant",
      surface: "router",
      accountId: "admin-acme",
    });
  });

  it("refuses what this layout cannot address, and no more", () => {
    expect(scheme.isAddressableAccountId("admin-acme")).toBe(true);
    expect(scheme.isAddressableAccountId("admin")).toBe(true);
    expect(scheme.isAddressableAccountId("ac_me")).toBe(false);
  });
});

describe("a surface whose host can read as another surface's", () => {
  // `ops-admin-acme` is the admin surface's host for `acme`, and the ui
  // surface's host for `admin-acme`.
  const scheme = buildHostScheme({
    admin: "ops-admin-{tenant}.example.com",
    app: "ops-app-{tenant}.example.com",
    auth: "ops-auth-{tenant}.example.com",
    ui: "ops-{tenant}.example.com",
    router: "{tenant}.example.com",
  });

  it("refuses an id that only the router could address", () => {
    expect(
      scheme.parse(
        scheme.render({ surface: "router", accountId: "admin-acme" }),
      ),
    ).toEqual({ kind: "tenant", surface: "router", accountId: "admin-acme" });
    expect(
      scheme.parse(scheme.render({ surface: "ui", accountId: "admin-acme" })),
    ).toEqual({ kind: "tenant", surface: "admin", accountId: "acme" });
    expect(scheme.isAddressableAccountId("admin-acme")).toBe(false);
  });
});

describe("an environment prefix joined with a dash", () => {
  const scheme = buildHostScheme({
    admin: "sandbox-admin-{tenant}.example.com",
    app: "sandbox-app-{tenant}.example.com",
    auth: "sandbox-auth-{tenant}.example.com",
    ui: "sandbox-ui-{tenant}.example.com",
    router: "sandbox-{tenant}.example.com",
  });

  it("reads the surface and account id behind the environment prefix", () => {
    expect(scheme.parse("sandbox-admin-acme.example.com")).toEqual({
      kind: "tenant",
      surface: "admin",
      accountId: "acme",
    });
    expect(scheme.parse("sandbox-acme.example.com")).toEqual({
      kind: "tenant",
      surface: "router",
      accountId: "acme",
    });
  });

  it("keeps the dashes of an account id", () => {
    expect(scheme.parse("sandbox-acme-eu-1.example.com")).toEqual({
      kind: "tenant",
      surface: "router",
      accountId: "acme-eu-1",
    });
  });

  it("does not read a host outside the environment as a tenant", () => {
    expect(scheme.parse("acme.example.com")).toEqual({ kind: "unknown" });
    expect(scheme.parse("admin-acme.example.com")).toEqual({
      kind: "unknown",
    });
  });

  it("refuses an account id the router host would confuse with a surface", () => {
    expect(scheme.isAddressableAccountId("admin-acme")).toBe(false);
    expect(scheme.isAddressableAccountId("acme")).toBe(true);
  });
});

describe("the GCP sandbox scheme", () => {
  const scheme = buildHostScheme(GCP_SANDBOX_TEMPLATES);

  it("reads the webserver prefix as the app surface", () => {
    expect(scheme.parse("mcpx-webserver-mt1.lunar.dev")).toEqual({
      kind: "tenant",
      surface: "app",
      accountId: "mt1",
    });
  });

  it("reads each sandbox tenant's router host", () => {
    expect(scheme.parse("mcpx-mt1.lunar.dev")).toEqual({
      kind: "tenant",
      surface: "router",
      accountId: "mt1",
    });
    expect(scheme.parse("mcpx-mt2.lunar.dev")).toEqual({
      kind: "tenant",
      surface: "router",
      accountId: "mt2",
    });
  });

  it.each(["webserver-acme", "admin-acme", "auth-acme", "ui-acme"])(
    "refuses %s, whose router host would be read as another surface",
    (accountId) => {
      expect(scheme.isAddressableAccountId(accountId)).toBe(false);
    },
  );

  it.each(["acme", "app-acme", "webserver"])("allows %s", (accountId) => {
    expect(scheme.isAddressableAccountId(accountId)).toBe(true);
  });
});

describe("the Boomi scheme", () => {
  const scheme = buildHostScheme(BOOMI_TEMPLATES);

  it("reads the surface and account id under the install's domain", () => {
    expect(
      scheme.parse("admin-acme.aigateway.lunar-pipeline.boomi.com"),
    ).toEqual({ kind: "tenant", surface: "admin", accountId: "acme" });
    expect(scheme.parse("acme.aigateway.lunar-pipeline.boomi.com")).toEqual({
      kind: "tenant",
      surface: "router",
      accountId: "acme",
    });
  });

  it("does not read a host under another Boomi domain", () => {
    expect(scheme.parse("admin-acme.aigateway.boomi.com")).toEqual({
      kind: "unknown",
    });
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
    ["the GCP sandbox", GCP_SANDBOX_TEMPLATES],
    ["a Boomi install", BOOMI_TEMPLATES],
  ])("with %s", (_name, templates) => {
    const scheme = buildHostScheme(templates);
    const addressable = ACCOUNT_IDS.filter((accountId) =>
      scheme.isAddressableAccountId(accountId),
    );

    it("addresses every sample id", () => {
      expect(addressable).toEqual(ACCOUNT_IDS);
    });

    it.each(
      SURFACES.flatMap((surface) =>
        addressable.map((id): [TenantSurface, string] => [surface, id]),
      ),
    )("parse(render(x)) gives back %s for %s", (surface, accountId) => {
      const host = scheme.render({ surface, accountId });
      expect(scheme.parse(host)).toEqual({
        kind: "tenant",
        surface,
        accountId: accountId.toLowerCase(),
      });
    });
  });
});

describe("hostTemplatesSchema", () => {
  it.each([
    ["example templates", EXAMPLE_TEMPLATES],
    ["the GCP sandbox templates", GCP_SANDBOX_TEMPLATES],
    ["the Boomi templates", BOOMI_TEMPLATES],
  ])("accepts %s", (_name, templates) => {
    expect(hostTemplatesSchema.safeParse(templates).success).toBe(true);
  });

  it("accepts a template ending in a DNS root dot", () => {
    expect(
      hostTemplatesSchema.safeParse({
        ...EXAMPLE_TEMPLATES,
        admin: "admin-{tenant}.example.com.",
      }).success,
    ).toBe(true);
  });

  it("requires every surface", () => {
    const { router: _router, ...withoutRouter } = EXAMPLE_TEMPLATES;
    expect(hostTemplatesSchema.safeParse(withoutRouter).success).toBe(false);
  });

  it("refuses an unknown surface", () => {
    expect(
      hostTemplatesSchema.safeParse({
        ...EXAMPLE_TEMPLATES,
        extra: "x-{tenant}.example.com",
      }).success,
    ).toBe(false);
  });

  it.each([
    ["a single label", "{tenant}"],
    ["a single label followed by a root dot", "{tenant}."],
    ["an empty label", "{tenant}..example.com"],
    ["a leading dot", ".admin-{tenant}.example.com"],
    ["no {tenant}", "admin.example.com"],
    ["two {tenant}", "{tenant}.{tenant}.example.com"],
    ["a '*' for the domain", "admin-{tenant}.*"],
    ["a '*' before {tenant}", "*.{tenant}.example.com"],
    ["a '*' inside a label", "admin-{tenant}.x*y.com"],
    ["a label starting with a dash", "-{tenant}.example.com"],
    ["a label ending with a dash", "{tenant}-.example.com"],
    ["a last label starting with a digit", "admin-{tenant}.example.1"],
    ["an uppercase letter", "Admin-{tenant}.example.com"],
    ["a space", "admin {tenant}.example.com"],
    ["a slash", "admin-{tenant}.example.com/x"],
    ["a port", "admin-{tenant}.example.com:8443"],
  ])("refuses a template with %s", (_name, template) => {
    expect(
      hostTemplatesSchema.safeParse({ ...EXAMPLE_TEMPLATES, admin: template })
        .success,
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
