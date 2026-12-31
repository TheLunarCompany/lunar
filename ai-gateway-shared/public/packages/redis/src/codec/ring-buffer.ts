import { StringCodec } from "./codec.js";
import { KeyScope, Keyspace } from "./keyspace.js";

// Operation time: the keys a client uses; only the builder makes one, app code never does.
// A ring buffer placed in one keyspace.
export interface ScopedRingBuffer<V> {
  readonly name: string;
  readonly key: string;
  readonly maxLen: number;
  readonly valueCodec: StringCodec<V>;
}

// Build time: declared once in toolkit-redis and handed to the builder.
// Bounded, ordered, append-only collection. New items go at the head; once
// `maxLen` is exceeded the oldest entries are evicted. Read non-destructively
// newest-first via the client's `range`.
//
// Sibling abstraction to `Resource` (keyed CRUD) and `PubSub` (channel
// messaging). Use this when you want "the last N of X".
export class RingBuffer<V, S extends KeyScope> {
  readonly name: string;
  readonly scope: S;
  readonly valueCodec: StringCodec<V>;
  readonly maxLen: number;

  constructor(props: {
    name: string;
    scope: S;
    valueCodec: StringCodec<V>;
    maxLen: number;
  }) {
    this.name = props.name;
    this.scope = props.scope;
    this.valueCodec = props.valueCodec;
    this.maxLen = props.maxLen;
  }

  at(keyspace: Keyspace): ScopedRingBuffer<V> {
    return {
      name: this.name,
      key: keyspace.hashTag(this.name),
      maxLen: this.maxLen,
      valueCodec: this.valueCodec,
    };
  }
}
