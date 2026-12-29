import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  addressFieldsSchema,
  resolveServiceAddresses,
} from "./service-addresses";

// The script the MCPX UI container runs at startup to write config.json from
// its env. These tests run it for real and hand what it writes to the same
// parse and resolve steps the browser runs, so a change to either side that
// breaks the other fails here.
const SCRIPT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../../scripts/generate-config.sh",
);

const TEMPLATES = {
  admin: "mcpx-admin-{tenant}.lunar.dev",
  app: "mcpx-webserver-{tenant}.lunar.dev",
  auth: "mcpx-auth-{tenant}.lunar.dev",
  ui: "mcpx-ui-{tenant}.lunar.dev",
  router: "mcpx-{tenant}.lunar.dev",
};

const TENANT_PAGE = { protocol: "https:", host: "mcpx-ui-mt2.lunar.dev" };

const SINGLE_TENANT_URLS = {
  VITE_MCPX_SERVER_URL: "https://mcpx.example.com",
  VITE_AUTH_BFF_URL: "https://auth.example.com",
  VITE_ADMIN_WEBSERVER_URL: "https://webserver.example.com",
};

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "generate-config-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function configPath(): string {
  return join(home, "packages", "ui", "config.json");
}

// Runs the script with only the given env (plus PATH, for node), the way a
// container starts it, with HOME pointing at a fresh folder.
function runScript(env: Record<string, string>): {
  status: number | null;
  stderr: string;
} {
  const result = spawnSync("sh", [SCRIPT], {
    env: {
      PATH: `${dirname(process.execPath)}:${process.env["PATH"] ?? ""}`,
      HOME: home,
      ...env,
    },
    encoding: "utf8",
  });
  return { status: result.status, stderr: result.stderr };
}

function readConfig(): Record<string, unknown> {
  return JSON.parse(readFileSync(configPath(), "utf8"));
}

function resolveAsBrowser(config: Record<string, unknown>) {
  return resolveServiceAddresses(
    addressFieldsSchema.parse(config),
    TENANT_PAGE,
  );
}

describe("generate-config.sh", () => {
  it("writes the env addresses for the browser on a single-tenant install", () => {
    expect(runScript(SINGLE_TENANT_URLS).status).toBe(0);

    const config = readConfig();
    expect(config["MULTI_TENANCY"]).toBe("false");
    expect(config["MULTI_TENANCY_HOST_TEMPLATES"]).toBeNull();
    expect(resolveAsBrowser(config)).toEqual({
      kind: "ok",
      addresses: SINGLE_TENANT_URLS,
    });
  });

  it("writes templates the browser fills with the page's tenant on a multi-tenant install", () => {
    expect(
      runScript({
        MULTI_TENANCY: "true",
        MULTI_TENANCY_HOST_TEMPLATES: JSON.stringify(TEMPLATES),
      }).status,
    ).toBe(0);

    const config = readConfig();
    // An object, not a string holding JSON: the browser refuses a string.
    expect(config["MULTI_TENANCY_HOST_TEMPLATES"]).toEqual(TEMPLATES);
    expect(resolveAsBrowser(config)).toEqual({
      kind: "ok",
      addresses: {
        VITE_MCPX_SERVER_URL: "https://mcpx-mt2.lunar.dev",
        VITE_AUTH_BFF_URL: "https://mcpx-auth-mt2.lunar.dev",
        VITE_ADMIN_WEBSERVER_URL: "https://mcpx-webserver-mt2.lunar.dev",
      },
    });
  });

  it.each(["1", "TRUE", "Yes", "on", "y", "enabled"])(
    'reads MULTI_TENANCY="%s" as on, as the backend does',
    (value) => {
      expect(
        runScript({
          MULTI_TENANCY: value,
          MULTI_TENANCY_HOST_TEMPLATES: JSON.stringify(TEMPLATES),
        }).status,
      ).toBe(0);

      expect(readConfig()["MULTI_TENANCY"]).toBe("true");
    },
  );

  it.each(["0", "FALSE", "No", "off", "n", "disabled"])(
    'reads MULTI_TENANCY="%s" as off, as the backend does',
    (value) => {
      expect(runScript({ MULTI_TENANCY: value }).status).toBe(0);

      expect(readConfig()["MULTI_TENANCY"]).toBe("false");
    },
  );

  it.each([
    ["empty", ""],
    ["an unknown word", "maybe"],
    ["padded with a space", " true"],
  ])("stops when MULTI_TENANCY is %s, as the backend does", (_label, value) => {
    const result = runScript({ MULTI_TENANCY: value });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("MULTI_TENANCY must be true or false");
    expect(existsSync(configPath())).toBe(false);
  });

  it.each([
    ["missing", {}, "MULTI_TENANCY_HOST_TEMPLATES is not set"],
    [
      "not JSON",
      { MULTI_TENANCY_HOST_TEMPLATES: "{router:" },
      "MULTI_TENANCY_HOST_TEMPLATES is not valid JSON",
    ],
  ])(
    "stops on a multi-tenant install when the templates are %s",
    (_label, env, message) => {
      const result = runScript({ MULTI_TENANCY: "true", ...env });

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(message);
      expect(existsSync(configPath())).toBe(false);
    },
  );
});
