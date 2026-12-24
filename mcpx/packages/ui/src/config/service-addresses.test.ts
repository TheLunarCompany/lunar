import { describe, expect, it } from "vitest";
import {
  addressFieldsSchema,
  resolveServiceAddresses,
} from "./service-addresses";

const TEMPLATES = {
  admin: "mcpx-admin-{tenant}.lunar.dev",
  app: "mcpx-webserver-{tenant}.lunar.dev",
  auth: "mcpx-auth-{tenant}.lunar.dev",
  ui: "mcpx-ui-{tenant}.lunar.dev",
  router: "mcpx-{tenant}.lunar.dev",
};

const SINGLE_TENANT_URLS = {
  VITE_MCPX_SERVER_URL: "https://mcpx.example.com",
  VITE_AUTH_BFF_URL: "https://auth.example.com",
  VITE_ADMIN_WEBSERVER_URL: "https://webserver.example.com",
};

const TENANT_PAGE = { protocol: "https:", host: "mcpx-ui-mt2.lunar.dev" };

describe("resolveServiceAddresses", () => {
  it("returns the config.json addresses on a single-tenant install", () => {
    expect(
      resolveServiceAddresses(
        { ...SINGLE_TENANT_URLS, MULTI_TENANCY: "false" },
        TENANT_PAGE,
      ),
    ).toEqual({ kind: "ok", addresses: SINGLE_TENANT_URLS });
  });

  it("treats a config.json without MULTI_TENANCY as single-tenant", () => {
    expect(
      resolveServiceAddresses(SINGLE_TENANT_URLS, {
        protocol: "http:",
        host: "localhost:5173",
      }),
    ).toEqual({ kind: "ok", addresses: SINGLE_TENANT_URLS });
  });

  it("fills the page's tenant into each service's template on a multi-tenant install", () => {
    expect(
      resolveServiceAddresses(
        { MULTI_TENANCY: "true", MULTI_TENANCY_HOST_TEMPLATES: TEMPLATES },
        TENANT_PAGE,
      ),
    ).toEqual({
      kind: "ok",
      addresses: {
        VITE_MCPX_SERVER_URL: "https://mcpx-mt2.lunar.dev",
        VITE_AUTH_BFF_URL: "https://mcpx-auth-mt2.lunar.dev",
        VITE_ADMIN_WEBSERVER_URL: "https://mcpx-webserver-mt2.lunar.dev",
      },
    });
  });

  it.each([
    ["another service's address", "mcpx-webserver-mt2.lunar.dev"],
    ["an address outside the templates", "localhost:5173"],
  ])("refuses %s on a multi-tenant install", (_label, host) => {
    expect(
      resolveServiceAddresses(
        { MULTI_TENANCY: "true", MULTI_TENANCY_HOST_TEMPLATES: TEMPLATES },
        { protocol: "https:", host },
      ),
    ).toEqual({ kind: "unknown-page-host", host });
  });
});

describe("addressFieldsSchema", () => {
  it("drops the config.json fields that are not addresses", () => {
    expect(
      addressFieldsSchema.parse({
        ...SINGLE_TENANT_URLS,
        MULTI_TENANCY: "false",
        VITE_ENABLE_LOGIN: "true",
      }),
    ).toEqual({ ...SINGLE_TENANT_URLS, MULTI_TENANCY: "false" });
  });

  it.each([
    ["missing", undefined],
    ["missing a service", { ...TEMPLATES, router: undefined }],
    ["a template without {tenant}", { ...TEMPLATES, router: "mcpx.lunar.dev" }],
  ])("refuses multi-tenant templates that are %s", (_label, templates) => {
    expect(
      addressFieldsSchema.safeParse({
        MULTI_TENANCY: "true",
        MULTI_TENANCY_HOST_TEMPLATES: templates,
      }).success,
    ).toBe(false);
  });

  it.each([
    ["MULTI_TENANCY that is neither true nor false", { MULTI_TENANCY: "yes" }],
    ["a single-tenant config.json without the router address", {}],
  ])("refuses %s", (_label, file) => {
    expect(addressFieldsSchema.safeParse(file).success).toBe(false);
  });
});
