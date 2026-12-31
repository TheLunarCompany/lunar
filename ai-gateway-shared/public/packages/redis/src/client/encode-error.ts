import { EncodeResult } from "../codec/codec.js";
import { ScopedResource } from "../codec/resource.js";

// A key, value or message could not be encoded, so nothing was sent to Redis.
// The subject names what was being encoded, never its content.
export class EncodeError extends Error {
  constructor(params: { subject: string; cause: Error }) {
    super(`Failed to encode ${params.subject}`, { cause: params.cause });
    this.name = "EncodeError";
  }
}

// Sync on purpose: awaiting here would let un-awaited calls reach Redis out of order.
export function encodedOrThrow(params: {
  result: EncodeResult<string>;
  subject: string;
}): string {
  const { result, subject } = params;
  if (result._kind === "success") return result.value;
  throw new EncodeError({ subject, cause: result.error });
}

export function encodedItemKey<K, V>(params: {
  resource: ScopedResource<K, V>;
  key: K;
}): string {
  const { resource, key } = params;
  return encodedOrThrow({
    result: resource.encodeItemKey(key),
    subject: `key of resource "${resource.name}"`,
  });
}

export function encodedItemValue<K, V>(params: {
  resource: ScopedResource<K, V>;
  value: V;
}): string {
  const { resource, value } = params;
  return encodedOrThrow({
    result: resource.valueCodec.encode(value),
    subject: `value of resource "${resource.name}"`,
  });
}
