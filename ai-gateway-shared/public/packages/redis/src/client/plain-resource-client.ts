import { Logger } from "winston";
import { InternalRedisClient } from "./builder.js";
import { encodedItemKey, encodedItemValue } from "./encode-error.js";
import { GetAllResponse, ScopedResource } from "../codec/resource.js";
import type { UnindexedResourceClientI } from "./unindexed-resource-client.js";

export class DecodeError extends Error {}
export class GetAllError extends Error {}

const GET_ALL_CHUNK_SIZE = 100;

/**
 * Interface matching the public API of ResourceRedisClient.
 * Useful for dependency injection and testing.
 */
export interface ResourceRedisClientI<K, V>
  extends UnindexedResourceClientI<K, V> {
  getMany(keys: K[]): Promise<GetAllResponse<K, V>>;
  getAll(): Promise<GetAllResponse<K, V>>;
}

export class ResourceRedisClient<K, V> implements ResourceRedisClientI<K, V> {
  constructor(
    private client: InternalRedisClient,
    private resource: ScopedResource<K, V>,
    private logger: Logger,
  ) {}

  async set(key: K, value: V, options?: { ttlS?: number }): Promise<void> {
    const keyStr = encodedItemKey({ resource: this.resource, key });
    const encodedValue = encodedItemValue({ resource: this.resource, value });
    const setOptions = options?.ttlS != null ? { EX: options.ttlS } : undefined;
    await this.client
      .multi()
      .set(keyStr, encodedValue, setOptions)
      .sAdd(this.idxKey, keyStr)
      .exec();
  }

  async get(key: K): Promise<V | null> {
    const keyStr = encodedItemKey({ resource: this.resource, key });
    const rawString = await this.client.get(keyStr);
    if (rawString === null) {
      await this.cleanStaleItems([keyStr]);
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

  async getMany(keys: K[]): Promise<GetAllResponse<K, V>> {
    if (keys.length === 0) {
      return [];
    }

    const keyStrs = keys.map((k) =>
      encodedItemKey({ resource: this.resource, key: k }),
    );
    const chunkedValues = await this.fetchChunkedValues(keyStrs);

    const result: { key: K; value: V }[] = [];
    const staleIds: string[] = [];

    for (const { rawKey, rawValue } of chunkedValues) {
      if (rawValue === null) {
        staleIds.push(rawKey);
        continue;
      }
      const processed = this.decodeKeyValue({ rawKey, rawValue });
      result.push(processed);
    }

    if (staleIds.length) {
      await this.cleanStaleItems(staleIds);
    }

    return result;
  }

  async getAll(): Promise<GetAllResponse<K, V>> {
    const ids = await this.client.sMembers(this.idxKey);
    const result: { key: K; value: V }[] = [];
    const staleIds: string[] = [];

    const chunkedValues = await this.fetchChunkedValues(ids);

    for (const { rawKey, rawValue } of chunkedValues) {
      if (rawValue === null) {
        staleIds.push(rawKey);
        continue;
      }
      const value = this.resource.valueCodec.decode(rawValue);
      const key = this.resource.decodeItemKey(rawKey);
      if (value._kind === "failure" || key._kind === "failure") {
        // Drop a legacy or corrupt record so one bad value can't fail the scan.
        this.logger.warn(
          "ResourceRedisClient.getAll: skipping undecodable record",
          {
            rawKey,
          },
        );
        staleIds.push(rawKey);
        continue;
      }
      result.push({ key: key.value, value: value.value });
    }

    if (staleIds.length) await this.cleanStaleItems(staleIds);
    return result;
  }

  async expire(key: K, props: { ttlS: number }): Promise<void> {
    const { ttlS } = props;
    const keyStr = encodedItemKey({ resource: this.resource, key });
    await this.client.expire(keyStr, ttlS);
  }

  async del(key: K): Promise<void> {
    const keyStr = encodedItemKey({ resource: this.resource, key });
    await this.client.multi().sRem(this.idxKey, keyStr).del(keyStr).exec();
  }

  private async fetchChunkedValues(
    ids: string[],
  ): Promise<{ rawKey: string; rawValue: string | null }[]> {
    const results: Array<{ rawKey: string; rawValue: string | null }> = [];

    for (let i = 0; i < ids.length; i += GET_ALL_CHUNK_SIZE) {
      const keys = ids.slice(i, i + GET_ALL_CHUNK_SIZE);
      const values = await this.client.mGet(keys);

      values.forEach((val, index) => {
        const rawKey = keys[index];
        if (!rawKey) {
          throw new GetAllError(
            `Key zipping mismatch (${keys.length} keys, ${values.length} values)`,
          );
        }
        results.push({ rawKey, rawValue: val });
      });
    }

    return results;
  }

  private decodeKeyValue(params: { rawKey: string; rawValue: string }): {
    key: K;
    value: V;
  } {
    const { rawKey, rawValue } = params;
    const decodedValue = this.resource.valueCodec.decode(rawValue);
    if (decodedValue._kind === "failure") {
      throw new DecodeError(`Failed to decode value for key "${rawKey}"`, {
        cause: decodedValue.error,
      });
    }

    const decodedKey = this.resource.decodeItemKey(rawKey);
    if (decodedKey._kind === "failure") {
      throw new DecodeError(`Failed to decode key "${rawKey}"`, {
        cause: decodedKey.error,
      });
    }

    return { key: decodedKey.value, value: decodedValue.value };
  }

  private async cleanStaleItems(keys: string[]): Promise<void> {
    await this.client.sRem(this.idxKey, keys);
  }

  private get idxKey(): string {
    return this.resource.indexKey;
  }
}
