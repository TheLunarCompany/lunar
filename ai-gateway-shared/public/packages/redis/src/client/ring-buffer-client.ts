import { InternalRedisClient } from "./builder.js";
import { ScopedRingBuffer } from "../codec/ring-buffer.js";
import { encodedOrThrow } from "./encode-error.js";
import { DecodeError } from "./plain-resource-client.js";

export interface RingBufferClientI<V> {
  push(values: V[]): Promise<void>;
  getLatest(opts: { limit: number }): Promise<V[]>;
  size(): Promise<number>;
  clear(): Promise<void>;
}

export class RingBufferClient<V> implements RingBufferClientI<V> {
  constructor(
    private client: InternalRedisClient,
    private ringBuffer: ScopedRingBuffer<V>,
  ) {}

  async push(values: V[]): Promise<void> {
    if (values.length === 0) return;
    const encoded = values.map((v) =>
      encodedOrThrow({
        result: this.ringBuffer.valueCodec.encode(v),
        subject: `value of ring buffer "${this.ringBuffer.name}"`,
      }),
    );
    await this.client
      .multi()
      .lPush(this.ringBuffer.key, encoded)
      .lTrim(this.ringBuffer.key, 0, this.ringBuffer.maxLen - 1)
      .exec();
  }

  async getLatest(opts: { limit: number }): Promise<V[]> {
    if (opts.limit <= 0) return [];
    const stop = Math.min(opts.limit, this.ringBuffer.maxLen) - 1;
    const raw = await this.client.lRange(this.ringBuffer.key, 0, stop);
    return raw.map((r) => this.decodeOrThrow(r));
  }

  async size(): Promise<number> {
    return this.client.lLen(this.ringBuffer.key);
  }

  async clear(): Promise<void> {
    await this.client.del(this.ringBuffer.key);
  }

  private decodeOrThrow(rawValue: string): V {
    const decoded = this.ringBuffer.valueCodec.decode(rawValue);
    if (decoded._kind === "success") return decoded.value;
    throw new DecodeError(
      `Failed to decode value for ring buffer "${this.ringBuffer.name}"`,
      { cause: decoded.error },
    );
  }
}
