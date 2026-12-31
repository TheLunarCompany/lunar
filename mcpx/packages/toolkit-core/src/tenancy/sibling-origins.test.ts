import { buildHostScheme, HostTemplates } from "./host-scheme.js";
import { siblingOrigins } from "./sibling-origins.js";

// As deployed on the shared GCP sandbox (mcpx-mt).
const GCP_SANDBOX_TEMPLATES: HostTemplates = {
  admin: "mcpx-admin-{tenant}.lunar.dev",
  app: "mcpx-webserver-{tenant}.lunar.dev",
  auth: "mcpx-auth-{tenant}.lunar.dev",
  ui: "mcpx-ui-{tenant}.lunar.dev",
  router: "mcpx-{tenant}.lunar.dev",
};

const scheme = buildHostScheme(GCP_SANDBOX_TEMPLATES);

// What any page of tenant mt2 should get, Admin UI or MCPX UI alike.
const MT2_ORIGINS = {
  admin: "https://mcpx-admin-mt2.lunar.dev",
  app: "https://mcpx-webserver-mt2.lunar.dev",
  auth: "https://mcpx-auth-mt2.lunar.dev",
  ui: "https://mcpx-ui-mt2.lunar.dev",
  router: "https://mcpx-mt2.lunar.dev",
};

describe("siblingOrigins", () => {
  // A user opens the Admin UI at https://mcpx-admin-mt2.lunar.dev. The host
  // matches the `admin` template with tenant mt2, so the page gets mt2's
  // webserver, sign-in, MCPX UI and router addresses.
  it("renders every surface of the Admin UI page's tenant", () => {
    expect(
      siblingOrigins({
        scheme,
        pageSurface: "admin",
        page: { protocol: "https:", host: "mcpx-admin-mt2.lunar.dev" },
      }),
    ).toEqual({ kind: "tenant", accountDnsLabel: "mt2", origins: MT2_ORIGINS });
  });

  // A user opens the MCPX UI at https://mcpx-ui-mt2.lunar.dev. Same tenant,
  // read from the `ui` template this time, so the same five addresses.
  it("renders every surface of the MCPX UI page's tenant", () => {
    expect(
      siblingOrigins({
        scheme,
        pageSurface: "ui",
        page: { protocol: "https:", host: "mcpx-ui-mt2.lunar.dev" },
      }),
    ).toEqual({ kind: "tenant", accountDnsLabel: "mt2", origins: MT2_ORIGINS });
  });

  // A page on plain http with a port, e.g. a local test setup. Its sibling
  // addresses stay on http, and the port, which belongs to this page only,
  // is not copied to them.
  it("keeps the page's protocol and drops its port", () => {
    const result = siblingOrigins({
      scheme,
      pageSurface: "admin",
      page: { protocol: "http:", host: "mcpx-admin-mt1.lunar.dev:8080" },
    });
    expect(result).toMatchObject({
      kind: "tenant",
      accountDnsLabel: "mt1",
      origins: { app: "http://mcpx-webserver-mt1.lunar.dev" },
    });
  });

  // Host names are case-insensitive, and a user may type one in capitals.
  // The tenant and the addresses come out lowercase either way.
  it("reads the account id in lowercase", () => {
    expect(
      siblingOrigins({
        scheme,
        pageSurface: "admin",
        page: { protocol: "https:", host: "MCPX-ADMIN-MT2.lunar.dev" },
      }),
    ).toEqual({ kind: "tenant", accountDnsLabel: "mt2", origins: MT2_ORIGINS });
  });

  // The Admin UI opened at an address that is not an Admin UI address of any
  // tenant. The page must not guess a tenant or fall back to fixed URLs,
  // which could belong to someone else, so it gets `unknown-page-host`.
  it.each([
    // Tenant mt2, but the webserver's and the router's hosts.
    ["another surface's host", "mcpx-webserver-mt2.lunar.dev"],
    ["the router's host", "mcpx-mt2.lunar.dev"],
    // Hosts that match no template at all.
    ["localhost", "localhost:3001"],
    ["an IP", "10.0.0.1"],
    ["another domain", "mcpx-admin-mt2.example.com"],
  ])("refuses %s for an Admin UI page", (_label, host) => {
    expect(
      siblingOrigins({
        scheme,
        pageSurface: "admin",
        page: { protocol: "https:", host },
      }),
    ).toEqual({ kind: "unknown-page-host", host });
  });
});
