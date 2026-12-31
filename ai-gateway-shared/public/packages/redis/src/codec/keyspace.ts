import type { TenantId } from "@aigw/core/tenancy";

// Every definition (resource, ring buffer, lock, gate) declares whose data its
// keys hold: one tenant's, or the whole install's (no tenant's).
export type KeyScope = "tenant" | "installWide";

// Build time: only the builder places definitions; app code names a tenant with forTenant.
// Where a definition's keys live: the install-wide keyspace, or one tenant's.
export class Keyspace {
  private constructor(private readonly tagPrefix: string) {}

  static installWide(): Keyspace {
    return new Keyspace("");
  }

  static tenant(tenantId: TenantId): Keyspace {
    return new Keyspace(`${tenantId}:`);
  }

  // The hash tag every key of a definition starts with. Redis Cluster places a
  // key by its tag, so one definition's keys of one tenant share a slot, and a
  // whole tenant doesn't become one hot slot.
  hashTag(name: string): string {
    return `{${this.tagPrefix}${name}}`;
  }
}
