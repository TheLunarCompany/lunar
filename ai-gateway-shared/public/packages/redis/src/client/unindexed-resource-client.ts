import { InternalRedisClient } from "./builder.js";
import { ScopedResource } from "../codec/resource.js";
import { DecodeError } from "./plain-resource-client.js";

export interface UnindexedResourceClientI<K, V> {
  set(key: K, value: V, options?: { ttlS?: number }): Promise<void>;
  get(key: K): Promise<V | null>;
  expire(key: K, props: { ttlS: number }): Promise<void>;
  del(key: K): Promise<void>;
}

// A resource's items without the index set: for short-lived items nobody
// lists, so an item that expires leaves nothing behind. No getAll.
// Same item keys as ResourceRedisClient.
export class UnindexedResourceClient<K, V>
  implements UnindexedResourceClientI<K, V>
{
  constructor(
    private client: InternalRedisClient,
    private resource: ScopedResource<K, V>,
  ) {}

  async set(key: K, value: V, options?: { ttlS?: number }): Promise<void> {
    const setOptions = options?.ttlS != null ? { EX: options.ttlS } : undefined;
    await this.client.set(
      this.resource.encodeItemKey(key),
      this.resource.valueCodec.encode(value),
      setOptions,
    );
  }

  async get(key: K): Promise<V | null> {
    const keyStr = this.resource.encodeItemKey(key);
    const rawString = await this.client.get(keyStr);
    if (rawString === null) {
      return null;
    }
    const decoded = this.resource.valueCodec.decode(rawString);
    if (decoded._kind === "success") {
      return decoded.value;
    }
    return Promise.reject(
      new DecodeError(`Failed to decode JSON value for key "${keyStr}"`, {
        cause: decoded.error,
      }),
    );
  }

  async expire(key: K, props: { ttlS: number }): Promise<void> {
    await this.client.expire(this.resource.encodeItemKey(key), props.ttlS);
  }

  async del(key: K): Promise<void> {
    await this.client.del(this.resource.encodeItemKey(key));
  }
}
