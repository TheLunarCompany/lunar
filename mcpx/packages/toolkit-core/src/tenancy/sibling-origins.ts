import { HostScheme, TenantSurface } from "./host-scheme.js";

// Browser-safe, like host-scheme.ts: the UIs bundle this module.
//
// What this is for
// ----------------
// On a multi-tenant install one copy of each UI serves every tenant, and the
// tenant is told apart by the address the page is opened at. So a UI page
// cannot be handed fixed service addresses: it works them out from its own
// address, using the install's host templates (MULTI_TENANCY_HOST_TEMPLATES).
//
// Example, with the templates of the GCP sandbox:
//
//   admin:  "mcpx-admin-{tenant}.lunar.dev"      (Admin UI)
//   app:    "mcpx-webserver-{tenant}.lunar.dev"  (webserver, the Admin UI's API)
//   auth:   "mcpx-auth-{tenant}.lunar.dev"       (sign-in service)
//   ui:     "mcpx-ui-{tenant}.lunar.dev"         (MCPX UI)
//   router: "mcpx-{tenant}.lunar.dev"            (the way in to MCPX)
//
// A user opens the Admin UI at https://mcpx-admin-mt2.lunar.dev.
//   1. The page's host, "mcpx-admin-mt2.lunar.dev", matches the `admin`
//      template with "mt2" in the {tenant} slot, so the tenant is "mt2".
//   2. "mt2" is filled into every template, and the page's own protocol
//      ("https:") is put in front:
//        app    -> https://mcpx-webserver-mt2.lunar.dev
//        auth   -> https://mcpx-auth-mt2.lunar.dev
//        ui     -> https://mcpx-ui-mt2.lunar.dev
//        ...and so on for every surface.
//   3. The Admin UI then calls https://mcpx-webserver-mt2.lunar.dev for its
//      API, and never another tenant's webserver.
//
// The MCPX UI does the same from https://mcpx-ui-mt2.lunar.dev, with `ui`
// as its own surface, and gets the same five addresses.

// One origin (protocol + host, no path) per surface, e.g.
// `app` -> `https://mcpx-webserver-mt2.lunar.dev`.
export type SiblingOrigins = Record<TenantSurface, string>;

export type SiblingOriginsResult =
  | { kind: "tenant"; accountDnsLabel: string; origins: SiblingOrigins }
  // The page's host is not the page's own surface of any tenant, e.g. the
  // Admin UI opened at `localhost:3001` or at `mcpx-auth-mt2.lunar.dev`.
  | { kind: "unknown-page-host"; host: string };

export interface SiblingOriginsInput {
  scheme: Pick<HostScheme, "parse" | "render">;
  // The surface the page itself is served on: `admin` for the Admin UI,
  // `ui` for the MCPX UI. The page's host must match this surface's
  // template.
  pageSurface: TenantSurface;
  // `window.location`, or the same two fields, e.g.
  // `{ protocol: "https:", host: "mcpx-admin-mt2.lunar.dev" }`.
  page: { protocol: string; host: string };
}

/**
 * Pure function - no I/O.
 *
 * For a UI page on a multi-tenant install: reads the account's DNS label off
 * the page's host, and returns the origin of every surface of that tenant.
 *
 * The page's host must be `pageSurface` of some tenant. Any other host gives
 * `unknown-page-host`, so a UI never guesses a tenant. For an Admin UI page
 * (`pageSurface: "admin"`), these are all refused:
 * - `localhost:3001` or `10.0.0.1`: matches no template.
 * - `mcpx-admin-mt2.example.com`: another domain, matches no template.
 * - `mcpx-auth-mt2.lunar.dev`: tenant mt2, but the sign-in service's host,
 *   not the Admin UI's.
 *
 * Each origin takes the page's protocol and has no port, because the
 * templates name hostnames only. A page at
 * `http://mcpx-admin-mt1.lunar.dev:8080` gets
 * `http://mcpx-webserver-mt1.lunar.dev` for `app`.
 */
export function siblingOrigins(
  input: SiblingOriginsInput,
): SiblingOriginsResult {
  const { scheme, pageSurface, page } = input;

  // "mcpx-admin-mt2.lunar.dev" -> { kind: "tenant", surface: "admin",
  // accountDnsLabel: "mt2" }. `parse` ignores a port and lower-cases the host.
  const parsed = scheme.parse(page.host);

  // Refuse a host that names no tenant, or names a tenant on another surface:
  // the Admin UI opened at "mcpx-auth-mt2.lunar.dev" is not a page we serve.
  if (parsed.kind !== "tenant" || parsed.surface !== pageSurface) {
    return { kind: "unknown-page-host", host: page.host };
  }
  const { accountDnsLabel } = parsed;

  const originOf = (surface: TenantSurface): string =>
    `${page.protocol}//${scheme.render({ surface, accountId: accountDnsLabel })}`;

  return {
    kind: "tenant",
    accountDnsLabel,
    origins: {
      admin: originOf("admin"),
      app: originOf("app"),
      auth: originOf("auth"),
      ui: originOf("ui"),
      router: originOf("router"),
    },
  };
}
