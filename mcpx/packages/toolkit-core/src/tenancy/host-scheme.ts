import { z } from "zod";

// Browser-safe: the UIs bundle this module, so it imports nothing but zod.

// Order matters: the first template that matches a host wins, so the router's
// catch-all comes last.
export const SURFACES = ["admin", "app", "auth", "ui", "router"] as const;

export type TenantSurface = (typeof SURFACES)[number];

// What a host names. `accountId` is in lowercase, as it appears in the host.
// `wildcard` is the text the template's `*` matched, absent when the template
// has no `*`.
export type ParsedHost =
  | {
      kind: "tenant";
      surface: TenantSurface;
      accountId: string;
      wildcard?: string;
    }
  | { kind: "unknown" };

export interface AccountHostInput {
  accountId: string;
  // Required when checking a template with `*`, ignored by fixed templates.
  wildcard?: string;
}

export interface RenderHostInput extends AccountHostInput {
  surface: TenantSurface;
}

const TENANT_TOKEN = "{tenant}";
const WILDCARD = "*";

// A template is a hostname with one `{tenant}` (the account id, a DNS label)
// and at most one `*` (one or more DNS labels), e.g. `admin-{tenant}.*`. The `*` is a
// label of its own: written next to other text, as in `*-{tenant}.x.com`, it
// could swallow part of the account id (`sandbox-acme-eu` is `eu` behind
// `sandbox-acme`). One `*` keeps `render` able to put back exactly the value
// `parse` read.
const hostTemplateSchema = z.string().refine(isValidTemplate, {
  message:
    "must have at least two non-empty labels, exactly one {tenant}, at most one '*' as a label of its own, and otherwise only a-z, 0-9, '-' and '.'",
});

// Every surface must be given: a scheme is either the default or fully defined.
export const hostTemplatesSchema = z.strictObject({
  admin: hostTemplateSchema,
  app: hostTemplateSchema,
  auth: hostTemplateSchema,
  ui: hostTemplateSchema,
  router: hostTemplateSchema,
});

export type HostTemplates = z.infer<typeof hostTemplatesSchema>;

export const DEFAULT_HOST_TEMPLATES: HostTemplates = {
  admin: "admin-{tenant}.*",
  app: "app-{tenant}.*",
  auth: "auth-{tenant}.*",
  ui: "ui-{tenant}.*",
  router: "{tenant}.*",
};

export interface HostScheme {
  parse(host: string): ParsedHost;
  render(input: RenderHostInput): string;
  isAddressableAccountId(input: AccountHostInput): boolean;
}

// A DNS label: no dots, and no dash at either end.
const DNS_LABEL = "[a-z0-9](?:[a-z0-9-]*[a-z0-9])?";
const TENANT_LABEL = `(${DNS_LABEL})`;
// Two or more labels, the last one starting with a letter. A browser reads a
// host whose last label starts with a digit as an IPv4 address (`10.0.0.1`,
// `192.0.513`, `0xc0.0.2.1`), and no top-level domain does.
const TENANT_HOSTNAME = new RegExp(
  `^(?:${DNS_LABEL}\\.)+[a-z](?:[a-z0-9-]*[a-z0-9])?$`,
);
// `*` is one or more DNS labels joined by dots, so a host must have a parent
// domain, and a wildcard can't carry `@`, `/`, `#` or other text that would
// make a URL built from the host point somewhere else.
const WILDCARD_PATTERN = `(${DNS_LABEL}(?:\\.${DNS_LABEL})*)`;

interface Matcher {
  surface: TenantSurface;
  pattern: RegExp;
  // Capture group index of the account id and of the `*` match, if any.
  accountIdGroup: number;
  wildcardGroup: number | undefined;
}

/**
 * Pure function - no I/O.
 *
 * Builds the reader and writer of how a tenant is addressed from the host
 * templates. `parse` returns the surface, the account id (lowercase) and the
 * wildcard text a host names, or `unknown` for IPs, single-label hosts, and
 * anything no template matches. `render` returns a lowercase hostname, with
 * no scheme or port, and requires it to read back as the requested surface,
 * account id and wildcard. `isAddressableAccountId` checks that every surface
 * reads back with the supplied wildcard. A scheme with a `*` requires that
 * wildcard for the check.
 */
export function buildHostScheme(templates: HostTemplates): HostScheme {
  const matchers = SURFACES.map((surface) =>
    compileTemplate(surface, templates[surface]),
  );
  const requiresWildcard = matchers.some(
    ({ wildcardGroup }) => wildcardGroup !== undefined,
  );

  function parse(host: string): ParsedHost {
    // Match lowercase hostnames without a port or a trailing DNS root dot.
    const [hostWithoutPort = ""] = host.toLowerCase().split(":");
    const hostname = hostWithoutPort.replace(/\.$/, "");
    if (!TENANT_HOSTNAME.test(hostname)) {
      return { kind: "unknown" };
    }
    for (const matcher of matchers) {
      const match = matcher.pattern.exec(hostname);
      const accountId = match?.[matcher.accountIdGroup];
      if (!match || !accountId) {
        continue;
      }
      const wildcard =
        matcher.wildcardGroup === undefined
          ? undefined
          : match[matcher.wildcardGroup];
      return wildcard === undefined
        ? { kind: "tenant", surface: matcher.surface, accountId }
        : { kind: "tenant", surface: matcher.surface, accountId, wildcard };
    }
    return { kind: "unknown" };
  }

  // Puts the account id and wildcard into the template, without checking
  // that the host reads back as them.
  function fill({ surface, accountId, wildcard }: RenderHostInput): string {
    const template = templates[surface];
    const withTenant = template.replace(TENANT_TOKEN, accountId);
    if (!template.includes(WILDCARD)) {
      return withTenant.toLowerCase();
    }
    if (!wildcard) {
      throw new Error(
        `The ${surface} host template "${template}" has a '*', so render needs a wildcard`,
      );
    }
    return withTenant.replace(WILDCARD, wildcard).toLowerCase();
  }

  // True when `parse` reads the host back as exactly this surface, account id
  // and wildcard.
  function readsBackAs(host: string, input: RenderHostInput): boolean {
    const parsed = parse(host);
    const wildcard = templates[input.surface].includes(WILDCARD)
      ? input.wildcard?.toLowerCase()
      : undefined;
    return (
      parsed.kind === "tenant" &&
      parsed.surface === input.surface &&
      parsed.accountId === input.accountId.toLowerCase() &&
      parsed.wildcard === wildcard
    );
  }

  function render(input: RenderHostInput): string {
    const host = fill(input);
    if (!readsBackAs(host, input)) {
      throw new Error(
        `"${host}" does not read back as account id "${input.accountId}" on the ${input.surface} surface, so render refuses it`,
      );
    }
    return host;
  }

  function isAddressableAccountId({
    accountId,
    wildcard,
  }: AccountHostInput): boolean {
    if (requiresWildcard && !wildcard) {
      return false;
    }
    return SURFACES.every((surface) => {
      const input = { surface, accountId, wildcard };
      return readsBackAs(fill(input), input);
    });
  }

  return { parse, render, isAddressableAccountId };
}

// Lowercase only: hosts are lowercased before matching, so an uppercase
// template could never match.
function isValidTemplate(template: string): boolean {
  const labels = template.replace(/\.$/, "").split(".");
  return (
    labels.length >= 2 &&
    template.split(TENANT_TOKEN).length === 2 &&
    template.split(WILDCARD).length <= 2 &&
    labels.every(
      (label) =>
        label !== "" && (label === WILDCARD || !label.includes(WILDCARD)),
    ) &&
    /^[a-z0-9.*-]*$/.test(template.replace(TENANT_TOKEN, ""))
  );
}

// Matches the whole hostname, with the account id and the `*` match (when the
// template has one) as capture groups, in the order they appear.
function compileTemplate(surface: TenantSurface, template: string): Matcher {
  const [before = "", after = ""] = template
    .replace(/\.$/, "")
    .split(TENANT_TOKEN);
  const pattern = new RegExp(
    `^${toPattern(before)}${TENANT_LABEL}${toPattern(after)}$`,
  );
  if (before.includes(WILDCARD)) {
    return { surface, pattern, accountIdGroup: 2, wildcardGroup: 1 };
  }
  if (after.includes(WILDCARD)) {
    return { surface, pattern, accountIdGroup: 1, wildcardGroup: 2 };
  }
  return { surface, pattern, accountIdGroup: 1, wildcardGroup: undefined };
}

function toPattern(part: string): string {
  return part.replaceAll(".", "\\.").replaceAll(WILDCARD, WILDCARD_PATTERN);
}
