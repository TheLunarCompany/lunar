import { z } from "zod/v4";

// The customer's account id in its own system: the id services and products share, while a tenant id stays inside one product.
// Lowercased, since account ids are unique regardless of case.
export const accountIdSchema = z
  .string()
  .min(1)
  .max(255)
  .toLowerCase()
  .brand<"AccountId">();

export type AccountId = z.infer<typeof accountIdSchema>;

// Sentinel account id of the default tenant, which has no real account. It is
// reserved: onboarding refuses it for a real one.
const defaultTenantAccountId = accountIdSchema.safeParse("default");
if (!defaultTenantAccountId.success) {
  throw new Error("DEFAULT_TENANT_ACCOUNT_ID is not an account id");
}
export const DEFAULT_TENANT_ACCOUNT_ID: AccountId = defaultTenantAccountId.data;

// The header a call between services names the customer's account in.
export const ACCOUNT_ID_HEADER = "x-aigw-account-id";
