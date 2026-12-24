import {
  buildHostScheme,
  hostTemplatesSchema,
  siblingOrigins,
} from "@mcpx/toolkit-core/tenancy";
import { z } from "zod";

// The config.json fields that say where the services are. The script that
// writes config.json is mcpx/scripts/generate-config.sh, and it always writes
// MULTI_TENANCY as "true" or "false".
export const addressFieldsSchema = z.discriminatedUnion("MULTI_TENANCY", [
  // Single-tenant: config.json holds the addresses. A config.json without
  // MULTI_TENANCY is single-tenant too.
  z.object({
    MULTI_TENANCY: z.literal("false").optional(),
    VITE_MCPX_SERVER_URL: z.string(),
    VITE_AUTH_BFF_URL: z.string().optional(),
    VITE_ADMIN_WEBSERVER_URL: z.string().optional(),
  }),
  // Multi-tenant: one host template per service, like
  // { "router": "mcpx-{tenant}.lunar.dev", ... }, and no addresses.
  z.object({
    MULTI_TENANCY: z.literal("true"),
    MULTI_TENANCY_HOST_TEMPLATES: hostTemplatesSchema,
  }),
]);

export type AddressFields = z.infer<typeof addressFieldsSchema>;

export interface ServiceAddresses {
  // The tenant's MCPX, reached through the router.
  VITE_MCPX_SERVER_URL: string;
  // auth-bff: who is signed in.
  VITE_AUTH_BFF_URL?: string;
  // The admin webserver, where routes like /obo live.
  VITE_ADMIN_WEBSERVER_URL?: string;
}

export type ServiceAddressesResult =
  | { kind: "ok"; addresses: ServiceAddresses }
  | { kind: "unknown-page-host"; host: string };

/**
 * Pure function - no I/O.
 *
 * Single-tenant: config.json already holds the addresses, so they are
 * returned as they are.
 *
 * Multi-tenant: config.json holds no addresses, only the host templates.
 * The tenant is read from this page's address and filled into each
 * service's template. Example, with the templates of the GCP install:
 *
 *   page:   https://mcpx-ui-mt2.lunar.dev   matches "mcpx-ui-{tenant}.lunar.dev"
 *   tenant: mt2
 *   VITE_MCPX_SERVER_URL     = https://mcpx-mt2.lunar.dev            (router)
 *   VITE_AUTH_BFF_URL        = https://mcpx-auth-mt2.lunar.dev       (auth)
 *   VITE_ADMIN_WEBSERVER_URL = https://mcpx-webserver-mt2.lunar.dev  (app)
 *
 * A page address that does not match the UI's template names no tenant, so
 * there is nothing to call: the result is "unknown-page-host".
 */
export function resolveServiceAddresses(
  fields: AddressFields,
  page: { protocol: string; host: string },
): ServiceAddressesResult {
  if (fields.MULTI_TENANCY !== "true") {
    return {
      kind: "ok",
      addresses: {
        VITE_MCPX_SERVER_URL: fields.VITE_MCPX_SERVER_URL,
        VITE_AUTH_BFF_URL: fields.VITE_AUTH_BFF_URL,
        VITE_ADMIN_WEBSERVER_URL: fields.VITE_ADMIN_WEBSERVER_URL,
      },
    };
  }

  const siblings = siblingOrigins({
    scheme: buildHostScheme(fields.MULTI_TENANCY_HOST_TEMPLATES),
    pageSurface: "ui",
    page,
  });
  if (siblings.kind === "unknown-page-host") {
    return siblings;
  }
  return {
    kind: "ok",
    addresses: {
      VITE_MCPX_SERVER_URL: siblings.origins.router,
      VITE_AUTH_BFF_URL: siblings.origins.auth,
      VITE_ADMIN_WEBSERVER_URL: siblings.origins.app,
    },
  };
}
