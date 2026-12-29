import type { DetachedWindowAPI } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

// The happy-dom test environment (vite.config.ts) adds window.happyDOM, which
// lets a test change the page address. Declared here so only tests see it.
declare global {
  interface Window {
    happyDOM: DetachedWindowAPI;
  }
}

describe("runtime config feature helpers", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.resetModules();
    vi.unstubAllEnvs();
  });

  it("shows MCP Servers when the runtime flag is true", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          VITE_MCPX_SERVER_URL: "http://localhost:9523",
          VITE_SHOW_MCP_SERVERS: "true",
        }),
      ),
    );
    const { isMcpServersShown, loadRuntimeConfig } = await import(
      "./runtime-config"
    );

    await loadRuntimeConfig();

    expect(isMcpServersShown()).toBe(true);
  });

  it("disables Pendo by default", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({ VITE_MCPX_SERVER_URL: "http://localhost:9523" }),
      ),
    );
    const { isPendoEnabled, loadRuntimeConfig } = await import(
      "./runtime-config"
    );

    await loadRuntimeConfig();

    expect(isPendoEnabled()).toBe(false);
  });

  it("enables Pendo only when both runtime gates are true", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          VITE_MCPX_SERVER_URL: "http://localhost:9523",
          VITE_ENABLE_PENDO: "true",
          VITE_IS_BOOMI: "true",
        }),
      ),
    );
    const { isPendoEnabled, loadRuntimeConfig } = await import(
      "./runtime-config"
    );

    await loadRuntimeConfig();

    expect(isPendoEnabled()).toBe(true);
  });

  it("keeps Pendo disabled when the Boomi gate is false", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          VITE_MCPX_SERVER_URL: "http://localhost:9523",
          VITE_ENABLE_PENDO: "true",
          VITE_IS_BOOMI: "false",
        }),
      ),
    );
    const { isPendoEnabled, loadRuntimeConfig } = await import(
      "./runtime-config"
    );

    await loadRuntimeConfig();

    expect(isPendoEnabled()).toBe(false);
  });

  it("hides MCP Servers by default", async () => {
    vi.stubEnv("VITE_SHOW_MCP_SERVERS", "false");
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("missing"));
    const { isMcpServersShown, loadRuntimeConfig } = await import(
      "./runtime-config"
    );

    await loadRuntimeConfig();

    expect(isMcpServersShown()).toBe(false);
  });

  it("enables the sidebar restructure when the runtime flag is true", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          VITE_MCPX_SERVER_URL: "http://localhost:9523",
          VITE_UI_SIDEBAR_RESTRUCTURE: "true",
        }),
      ),
    );
    const { isUiSidebarRestructureEnabled, loadRuntimeConfig } = await import(
      "./runtime-config"
    );

    await loadRuntimeConfig();

    expect(isUiSidebarRestructureEnabled()).toBe(true);
  });

  describe("on a multi-tenant install", () => {
    const pageUrl = window.location.href;
    const templates = {
      admin: "mcpx-admin-{tenant}.lunar.dev",
      app: "mcpx-webserver-{tenant}.lunar.dev",
      auth: "mcpx-auth-{tenant}.lunar.dev",
      ui: "mcpx-ui-{tenant}.lunar.dev",
      router: "mcpx-{tenant}.lunar.dev",
    };

    afterEach(() => {
      window.happyDOM.setURL(pageUrl);
    });

    function serveMultiTenantConfig(hostTemplates: unknown = templates): void {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(
          JSON.stringify({
            VITE_MCPX_SERVER_URL: "",
            VITE_AUTH_BFF_URL: "",
            VITE_ADMIN_WEBSERVER_URL: "",
            MULTI_TENANCY: "true",
            MULTI_TENANCY_HOST_TEMPLATES: hostTemplates,
          }),
        ),
      );
    }

    it("calls the services of the tenant named by the page's address", async () => {
      window.happyDOM.setURL("https://mcpx-ui-mt2.lunar.dev/dashboard");
      serveMultiTenantConfig();
      const { getAuthBffUrl, getRuntimeConfigSync, loadRuntimeConfig } =
        await import("./runtime-config");
      const { getAdminWebserverURL } = await import("./api-config");

      const loaded = await loadRuntimeConfig();

      expect(loaded.kind).toBe("ok");
      expect(getRuntimeConfigSync().VITE_MCPX_SERVER_URL).toBe(
        "https://mcpx-mt2.lunar.dev",
      );
      expect(getAuthBffUrl()).toBe("https://mcpx-auth-mt2.lunar.dev");
      expect(getAdminWebserverURL()).toBe(
        "https://mcpx-webserver-mt2.lunar.dev",
      );
    });

    it("does not start the app at an address that names no tenant", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      window.happyDOM.setURL("https://localhost:5173/");
      serveMultiTenantConfig();
      const { getRuntimeConfig, loadRuntimeConfig } = await import(
        "./runtime-config"
      );

      const loaded = await loadRuntimeConfig();

      expect(loaded).toEqual({
        kind: "unknown-page-host",
        host: "localhost:5173",
      });
      expect(getRuntimeConfig()).toBeNull();
    });

    it("does not fall back to the build-time addresses when the templates are broken", async () => {
      const consoleError = vi
        .spyOn(console, "error")
        .mockImplementation(() => {});
      window.happyDOM.setURL("https://mcpx-ui-mt2.lunar.dev/");
      serveMultiTenantConfig({ ...templates, router: "mcpx.lunar.dev" });
      const { getRuntimeConfig, loadRuntimeConfig } = await import(
        "./runtime-config"
      );

      const loaded = await loadRuntimeConfig();

      expect(loaded.kind).toBe("invalid-config");
      expect(getRuntimeConfig()).toBeNull();
      expect(consoleError).toHaveBeenCalledWith(
        expect.stringContaining("MULTI_TENANCY_HOST_TEMPLATES"),
      );
    });
  });

  it("disables the sidebar restructure by default", async () => {
    vi.stubEnv("VITE_UI_SIDEBAR_RESTRUCTURE", "false");
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("missing"));
    const { isUiSidebarRestructureEnabled, loadRuntimeConfig } = await import(
      "./runtime-config"
    );

    await loadRuntimeConfig();

    expect(isUiSidebarRestructureEnabled()).toBe(false);
  });
});
