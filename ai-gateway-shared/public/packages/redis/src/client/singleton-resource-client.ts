import { ScopedSingletonResource } from "../codec/resource.js";
import { encodedOrThrow } from "./encode-error.js";
import { DecodeError } from "./plain-resource-client.js";
import { InternalRedisClient } from "./builder.js";

/**
 * Interface matching the public API of SingletonResourceClient.
 * Useful for dependency injection and testing.
 */
export interface SingletonResourceClientI<V> {
  set(value: V): Promise<void>;
  get(): Promise<V | null>;
  del(): Promise<void>;
}

export class SingletonResourceClient<V> implements SingletonResourceClientI<V> {
  constructor(
    private client: InternalRedisClient,
    private resource: ScopedSingletonResource<V>,
  ) {}

  async set(value: V): Promise<void> {
    const encoded = encodedOrThrow({
      result: this.resource.valueCodec.encode(value),
      subject: `value of singleton resource "${this.resource.key}"`,
    });
    await this.client.set(this.resource.key, encoded);
  }

  async get(): Promise<V | null> {
    const raw = await this.client.get(this.resource.key);
    if (raw === null) return null;
    const decoded = this.resource.valueCodec.decode(raw);
    if (decoded._kind === "success") {
      return decoded.value;
    }
    return Promise.reject(
      new DecodeError(
        `Failed to decode singleton value for key "${this.resource.key}"`,
        { cause: decoded.error },
      ),
    );
  }

  async del(): Promise<void> {
    await this.client.del(this.resource.key);
  }
}
