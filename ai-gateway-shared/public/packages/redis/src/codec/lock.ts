import { EncodeResult, StringCodec } from "./codec.js";
import { KeyScope, Keyspace } from "./keyspace.js";
import { KEY_DELIMITER } from "./resource.js";

// Build time: declared once in toolkit-redis and handed to the builder.
// One mutex per keyspace, e.g. "the system-config write lock".
export class Lock<S extends KeyScope> {
  readonly name: string;
  readonly scope: S;

  constructor(props: { name: string; scope: S }) {
    this.name = props.name;
    this.scope = props.scope;
  }

  at(keyspace: Keyspace): string {
    return keyspace.hashTag(this.name);
  }
}

// Build time: declared once in toolkit-redis and handed to the builder.
// A mutex per key within one tenant's keyspace, e.g. "the creation lock of one
// setup owner".
export class KeyedLock<K, S extends KeyScope> {
  readonly name: string;
  readonly scope: S;
  private readonly keyCodec: StringCodec<K>;

  constructor(props: { name: string; scope: S; keyCodec: StringCodec<K> }) {
    this.name = props.name;
    this.scope = props.scope;
    this.keyCodec = props.keyCodec;
  }

  at(keyspace: Keyspace): (key: K) => EncodeResult<string> {
    const tag = keyspace.hashTag(this.name);
    return (key) => {
      const encoded = this.keyCodec.encode(key);
      if (encoded._kind === "failure") return encoded;
      return {
        _kind: "success",
        value: `${tag}${KEY_DELIMITER}${encoded.value}`,
      };
    };
  }
}

// Build time: declared once in toolkit-redis and handed to the builder.
// A "run roughly once per interval" gate, install-wide (see IntervalGate):
// it paces sweeps that loop every tenant.
export class Gate {
  readonly name: string;
  readonly scope: "installWide";

  constructor(props: { name: string; scope: "installWide" }) {
    this.name = props.name;
    this.scope = props.scope;
  }

  at(keyspace: Keyspace): string {
    return keyspace.hashTag(this.name);
  }
}
