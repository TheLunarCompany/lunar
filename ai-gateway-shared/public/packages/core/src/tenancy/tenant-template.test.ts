import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  compileTenantTemplate,
  isHostTemplate,
  isTenantHostname,
  toAccountDnsLabel,
} from "./tenant-template.js";

const TEMPLATE = "https://auth-{tenant}.example.com/callback";
const ACME = TEMPLATE.replace("{tenant}", "acme");

describe("toAccountDnsLabel", () => {
  it.each([
    ["acme_sales_team-A1B2C3", "acme-sales-team-a1b2c3"],
    ["zenith-D4E5F6", "zenith-d4e5f6"],
    ["acme", "acme"],
  ])("writes %s as %s", (accountId, label) => {
    expect(toAccountDnsLabel(accountId)).toBe(label);
  });
});

describe("compileTenantTemplate", () => {
  const pattern = compileTenantTemplate(TEMPLATE);

  it("captures the account id in place of {tenant}", () => {
    expect(pattern.exec(ACME)?.[1]).toBe("acme");
  });

  it.each([
    { case: "two labels", text: TEMPLATE.replace("{tenant}", "a.b") },
    { case: "an empty label", text: TEMPLATE.replace("{tenant}", "") },
    { case: "a trailing dash", text: TEMPLATE.replace("{tenant}", "acme-") },
    { case: "uppercase", text: ACME.toUpperCase() },
    { case: "a longer text", text: `${ACME}/evil` },
    {
      case: "any char where the template has a dot",
      text: ACME.replace(".example", "xexample"),
    },
  ])("rejects $case", ({ text }) => {
    expect(pattern.test(text)).toBe(false);
  });

  it("matches a template without {tenant} only as itself", () => {
    const exact = compileTenantTemplate(ACME);
    expect(exact.test(ACME)).toBe(true);
    expect(exact.test(`${ACME}x`)).toBe(false);
  });

  it("matches a second {tenant} literally", () => {
    const twice = compileTenantTemplate("{tenant}-{tenant}.example.com");
    expect(twice.test("acme-{tenant}.example.com")).toBe(true);
    expect(twice.test("acme-acme.example.com")).toBe(false);
  });
});

describe("isHostTemplate", () => {
  it.each([
    ["a prefixed first label", "admin-{tenant}.aigateway.example.com"],
    ["{tenant} as the whole first label", "{tenant}.aigateway.example.com"],
    ["{tenant} in a later label", "auth.{tenant}.example.com"],
    ["a DNS root dot", "admin-{tenant}.example.com."],
  ])("accepts a template with %s", (_name, template) => {
    expect(isHostTemplate(template)).toBe(true);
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
    expect(isHostTemplate(template)).toBe(false);
  });
});

describe("isTenantHostname", () => {
  it("accepts a hostname of two or more labels", () => {
    expect(isTenantHostname("acme.aigateway.example.com")).toBe(true);
  });

  it.each([
    ["a single label", "localhost"],
    ["an IPv4 address", "10.0.0.1"],
    ["a shortened IPv4 address", "192.0.513"],
    ["a hexadecimal IPv4 address", "0xc0.0.2.1"],
    ["an empty label", "acme..example.com"],
    ["a label ending with a dash", "acme-.example.com"],
    ["an underscore", "ac_me.example.com"],
    ["an uppercase letter", "Acme.example.com"],
    ["a trailing root dot", "acme.example.com."],
  ])("refuses %s", (_name, hostname) => {
    expect(isTenantHostname(hostname)).toBe(false);
  });
});

// *************************************************************************
// * If this test fails, a file in src/tenancy imports something other     *
// * than zod or its own files. The MCPX UIs bundle this subpath for the   *
// * browser (through @mcpx/toolkit-core/tenancy), and Vite only warns on  *
// * a Node import, so the UI would break at runtime with nothing red in   *
// * CI.                                                                   *
// *                                                                       *
// * Keep Node and server code out of src/tenancy.                         *
// *************************************************************************
describe("@aigw/core/tenancy", () => {
  it("imports nothing but zod and its own files", () => {
    // Jest runs these tests as CommonJS, where import.meta is not available.
    const dir = __dirname;
    const sources = readdirSync(dir).filter(
      (file) => file.endsWith(".ts") && !file.endsWith(".test.ts"),
    );
    const outside = sources.flatMap((file) =>
      [
        ...readFileSync(join(dir, file), "utf8").matchAll(
          /(?:^|\s)(?:import|export)\s[^;]*?from\s+"([^"]+)"/g,
        ),
      ]
        .map((match) => match[1])
        .filter(
          (specifier) => specifier !== "zod/v4" && !specifier?.startsWith("./"),
        )
        .map((specifier) => `${file}: ${specifier}`),
    );
    expect(outside).toEqual([]);
  });
});
