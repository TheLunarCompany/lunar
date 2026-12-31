import type { TenantId } from "./tenant-id.js";

// A view of one tenant's data (rows, Redis keys, queued jobs): it exists only once a tenant is named.
export interface TenantScoped<TenantView> {
  forTenant(tenantId: TenantId): TenantView;
}

// Opt-in, for something a caller reads or sweeps across tenants: only what those callers use.
export interface WithCrossTenant<CrossTenantView> {
  readonly crossTenant: CrossTenantView;
}

// A narrow dependency on some of a tenant view's methods, so a fake implements only those.
export type PickForTenant<
  Scoped extends TenantScoped<object>,
  Keys extends keyof ReturnType<Scoped["forTenant"]>,
> = TenantScoped<Pick<ReturnType<Scoped["forTenant"]>, Keys>>;

// The same for a cross-tenant view.
export type PickCrossTenant<
  Scoped extends WithCrossTenant<object>,
  Keys extends keyof Scoped["crossTenant"],
> = WithCrossTenant<Pick<Scoped["crossTenant"], Keys>>;
