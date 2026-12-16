import {
  compileTenantTemplate,
  isHostTemplate,
  isTenantHostname,
  TENANT_TOKEN,
} from "@aigw/core/tenancy";
import { z } from "zod";

// Browser-safe: the UIs bundle this module, so it imports nothing but zod and
// the plain `@aigw/core/tenancy`.

// Order matters: the first template that matches a host wins, so the router's
// catch-all comes last.
export const SURFACES = ["admin", "app", "auth", "ui", "router"] as const;

export type TenantSurface = (typeof SURFACES)[number];

// What a host names. `accountId` is in lowercase, as it appears in the host.
export type ParsedHost =
  | { kind: "tenant"; surface: TenantSurface; accountId: string }
  | { kind: "unknown" };

export interface RenderHostInput {
  surface: TenantSurface;
  accountId: string;
}

// A template is the install's own hostname for a surface, with one `{tenant}`
// where the account id (a DNS label) goes, e.g.
// `admin-{tenant}.aigateway.example.com`.
const hostTemplateSchema = z.string().refine(isHostTemplate, {
  message:
    "must be a lowercase hostname of at least two labels, the last starting with a letter, with exactly one {tenant} and otherwise only a-z, 0-9, '-' and '.'",
});

// Every surface must be given.
export const hostTemplatesSchema = z.strictObject({
  admin: hostTemplateSchema,
  app: hostTemplateSchema,
  auth: hostTemplateSchema,
  ui: hostTemplateSchema,
  router: hostTemplateSchema,
});

export type HostTemplates = z.infer<typeof hostTemplatesSchema>;

export interface HostScheme {
  parse(host: string): ParsedHost;
  render(input: RenderHostInput): string;
  isAddressableAccountId(accountId: string): boolean;
}

interface Matcher {
  surface: TenantSurface;
  // Matches the whole hostname, with the account id as its one capture group.
  pattern: RegExp;
}

/**
 * Pure function - no I/O.
 *
 * Builds the reader and writer of how a tenant is addressed from the host
 * templates. `parse` returns the surface and the account id (lowercase) a
 * host names, or `unknown` for IPs, single-label hosts, and anything no
 * template matches. `render` puts the account id into the surface's template
 * and returns a lowercase hostname, with no scheme or port.
 * `isAddressableAccountId` is true when every surface's host reads back as
 * the account id; `render` only reads back for such an id.
 */
export function buildHostScheme(templates: HostTemplates): HostScheme {
  const matchers = SURFACES.map((surface) =>
    compileTemplate(surface, templates[surface]),
  );

  function parse(host: string): ParsedHost {
    // Match lowercase hostnames without a port or a trailing DNS root dot.
    const [hostWithoutPort = ""] = host.toLowerCase().split(":");
    const hostname = hostWithoutPort.replace(/\.$/, "");
    if (!isTenantHostname(hostname)) {
      return { kind: "unknown" };
    }
    for (const { surface, pattern } of matchers) {
      const accountId = pattern.exec(hostname)?.[1];
      if (accountId) {
        return { kind: "tenant", surface, accountId };
      }
    }
    return { kind: "unknown" };
  }

  function render({ surface, accountId }: RenderHostInput): string {
    return templates[surface].replace(TENANT_TOKEN, accountId).toLowerCase();
  }

  function isAddressableAccountId(accountId: string): boolean {
    return SURFACES.every((surface) => {
      const parsed = parse(render({ surface, accountId }));
      return (
        parsed.kind === "tenant" &&
        parsed.surface === surface &&
        parsed.accountId === accountId.toLowerCase()
      );
    });
  }

  return { parse, render, isAddressableAccountId };
}

function compileTemplate(surface: TenantSurface, template: string): Matcher {
  return {
    surface,
    pattern: compileTenantTemplate(template.replace(/\.$/, "")),
  };
}
