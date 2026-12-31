import type { TenantId, TenantScoped } from "@aigw/core/tenancy";
import { encodedItemKey, encodedItemValue } from "../client/encode-error.js";
import { ResourceRedisClientI } from "../client/plain-resource-client.js";
import { Keyspace } from "../codec/keyspace.js";
import { GetAllResponse, Resource, ScopedResource } from "../codec/resource.js";

export type ResourceClientCall<K, V> =
  | { op: "get"; key: K }
  | { op: "getMany"; keys: K[] }
  | { op: "getAll" }
  | { op: "set"; key: K; value: V; ttlS?: number }
  | { op: "expire"; key: K; ttlS: number }
  | { op: "del"; key: K };

export type ResourceClientOp = ResourceClientCall<unknown, unknown>["op"];

interface Entry {
  encodedValue: string;
  ttlS?: number;
}

// A resource client backed by a Map, for unit tests. Keys and values go through
// the resource's own codecs, so two keys are equal exactly when Redis would
// see the same key. TTLs are recorded, never elapse. Every call is logged in
// `calls`; ops listed in `failing` throw like a lost connection.
export class InMemoryResourceClient<K, V>
  implements ResourceRedisClientI<K, V>
{
  readonly calls: ResourceClientCall<K, V>[] = [];
  readonly failing = new Set<ResourceClientOp>();
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly resource: ScopedResource<K, V>) {}

  static forInstallWide<K, V>(
    resource: Resource<K, V, "installWide">,
  ): InMemoryResourceClient<K, V> {
    return new InMemoryResourceClient(resource.at(Keyspace.installWide()));
  }

  async get(key: K): Promise<V | null> {
    this.record({ op: "get", key });
    const entry = this.entries.get(
      encodedItemKey({ resource: this.resource, key }),
    );
    return entry ? this.decodeValue(entry) : null;
  }

  async getMany(keys: K[]): Promise<GetAllResponse<K, V>> {
    this.record({ op: "getMany", keys });
    return keys.flatMap((key) => {
      const entry = this.entries.get(
        encodedItemKey({ resource: this.resource, key }),
      );
      return entry ? [{ key, value: this.decodeValue(entry) }] : [];
    });
  }

  async getAll(): Promise<GetAllResponse<K, V>> {
    this.record({ op: "getAll" });
    return [...this.entries].map(([rawKey, entry]) => ({
      key: this.decodeKey(rawKey),
      value: this.decodeValue(entry),
    }));
  }

  async set(key: K, value: V, options?: { ttlS?: number }): Promise<void> {
    const ttlS = options?.ttlS;
    this.record({ op: "set", key, value, ...(ttlS != null ? { ttlS } : {}) });
    this.entries.set(encodedItemKey({ resource: this.resource, key }), {
      encodedValue: encodedItemValue({ resource: this.resource, value }),
      ttlS,
    });
  }

  async expire(key: K, props: { ttlS: number }): Promise<void> {
    this.record({ op: "expire", key, ttlS: props.ttlS });
    const rawKey = encodedItemKey({ resource: this.resource, key });
    const entry = this.entries.get(rawKey);
    if (entry) {
      this.entries.set(rawKey, { ...entry, ttlS: props.ttlS });
    }
  }

  async del(key: K): Promise<void> {
    this.record({ op: "del", key });
    this.entries.delete(encodedItemKey({ resource: this.resource, key }));
  }

  // Arranges state before the code under test runs: stored like set, not logged.
  seed(key: K, value: V, options?: { ttlS?: number }): void {
    this.entries.set(encodedItemKey({ resource: this.resource, key }), {
      encodedValue: encodedItemValue({ resource: this.resource, value }),
      ttlS: options?.ttlS,
    });
  }

  // The TTL the item was last stored with; undefined when absent or stored without one.
  ttlOf(key: K): number | undefined {
    return this.entries.get(encodedItemKey({ resource: this.resource, key }))
      ?.ttlS;
  }

  private record(call: ResourceClientCall<K, V>): void {
    this.calls.push(call);
    if (this.failing.has(call.op)) {
      throw new Error(`redis: connection lost (${call.op})`);
    }
  }

  private decodeValue(entry: Entry): V {
    const decoded = this.resource.valueCodec.decode(entry.encodedValue);
    if (decoded._kind === "failure") {
      throw decoded.error;
    }
    return decoded.value;
  }

  private decodeKey(rawKey: string): K {
    const decoded = this.resource.decodeItemKey(rawKey);
    if (decoded._kind === "failure") {
      throw decoded.error;
    }
    return decoded.value;
  }
}

// A tenant resource's in-memory clients: naming a tenant again returns the same
// client, so a test can seed one tenant and inspect what the code wrote there.
export class InMemoryTenantResourceClients<K, V>
  implements TenantScoped<InMemoryResourceClient<K, V>>
{
  private readonly byTenant = new Map<TenantId, InMemoryResourceClient<K, V>>();

  constructor(private readonly resource: Resource<K, V, "tenant">) {}

  forTenant(tenantId: TenantId): InMemoryResourceClient<K, V> {
    const existing = this.byTenant.get(tenantId);
    if (existing) return existing;
    const created = new InMemoryResourceClient(
      this.resource.at(Keyspace.tenant(tenantId)),
    );
    this.byTenant.set(tenantId, created);
    return created;
  }
}
