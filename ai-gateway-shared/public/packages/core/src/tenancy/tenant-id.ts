import { z } from "zod/v4";

// Our own tenant identity (`tenants.id`), a UUIDv7. Not the account id of the
// customer's own system, which is only an attribute of the tenant.
export const tenantIdSchema = z.uuid({ version: "v7" }).brand<"TenantId">();

export type TenantId = z.infer<typeof tenantIdSchema>;

export function isTenantId(value: unknown): value is TenantId {
  return tenantIdSchema.safeParse(value).success;
}

// The tenant every request runs as in single-tenant mode. The same id in every
// install, so a backfill can target a known value.
const defaultTenantId = tenantIdSchema.safeParse(
  "00000000-0000-7000-8000-000000000001",
);
if (!defaultTenantId.success) {
  throw new Error("DEFAULT_TENANT_ID is not a UUIDv7");
}
export const DEFAULT_TENANT_ID: TenantId = defaultTenantId.data;
