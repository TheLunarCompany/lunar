import { StringCodec, DecodeResult, EncodeResult } from "./codec.js";
import { KeyScope, Keyspace } from "./keyspace.js";

export const KEY_DELIMITER = "::";

// Operation time: the keys a client uses; only the builder makes one, app code never does.
// A resource placed in one keyspace: the exact keys its client reads and writes.
export interface ScopedResource<K, V> {
  readonly name: string;
  readonly valueCodec: StringCodec<V>;
  // The set of item keys getAll reads. Same hash tag as the items, so an item
  // and its index entry are written in one MULTI on one slot.
  readonly indexKey: string;
  encodeItemKey(key: K): EncodeResult<string>;
  decodeItemKey(rawKey: string): DecodeResult<K>;
}

// Build time: declared once in toolkit-redis and handed to the builder.
export class Resource<K, V, S extends KeyScope> {
  readonly name: string;
  readonly scope: S;
  readonly valueCodec: StringCodec<V>;
  private readonly keyCodec: StringCodec<K>;

  constructor(props: {
    name: string;
    scope: S;
    keyCodec: StringCodec<K>;
    valueCodec: StringCodec<V>;
  }) {
    this.name = props.name;
    this.scope = props.scope;
    this.valueCodec = props.valueCodec;
    this.keyCodec = props.keyCodec;
  }

  at(keyspace: Keyspace): ScopedResource<K, V> {
    const tag = keyspace.hashTag(this.name);
    const keyCodec = this.keyCodec;
    return {
      name: this.name,
      valueCodec: this.valueCodec,
      indexKey: `${tag}${KEY_DELIMITER}idx`,
      encodeItemKey: (key): EncodeResult<string> => {
        const encoded = keyCodec.encode(key);
        if (encoded._kind === "failure") return encoded;
        return {
          _kind: "success",
          value: `${tag}${KEY_DELIMITER}${encoded.value}`,
        };
      },
      decodeItemKey: (rawKey): DecodeResult<K> => {
        const [_tag, payload, ..._rest] = rawKey.split(KEY_DELIMITER);
        if (!payload) {
          return {
            _kind: "failure",
            error: new Error(`Invalid key format: ${rawKey}`),
          };
        }
        return keyCodec.decode(payload);
      },
    };
  }
}

export type GetAllResponse<K, V> = { key: K; value: V }[];

// Operation time: the keys a client uses; only the builder makes one, app code never does.
// A singleton resource placed in one keyspace.
export interface ScopedSingletonResource<V> {
  readonly key: string;
  readonly valueCodec: StringCodec<V>;
}

// Build time: declared once in toolkit-redis and handed to the builder.
// A resource with exactly one instance install-wide: one Redis key, no item
// keying, no index set. For "the" snapshot / "the" singleton document.
export class SingletonResource<V> {
  readonly name: string;
  readonly scope: "installWide";
  readonly valueCodec: StringCodec<V>;

  constructor(props: {
    name: string;
    scope: "installWide";
    valueCodec: StringCodec<V>;
  }) {
    this.name = props.name;
    this.scope = props.scope;
    this.valueCodec = props.valueCodec;
  }

  at(keyspace: Keyspace): ScopedSingletonResource<V> {
    return { key: keyspace.hashTag(this.name), valueCodec: this.valueCodec };
  }
}
