import z from "zod/v4";
import { TenantId, tenantIdSchema } from "@aigw/core/tenancy";
import {
  DecodeResult,
  EncodeResult,
  StringCodec,
  zodValueCodec,
} from "./codec.js";
import { KeyScope } from "./keyspace.js";

// Build time: declared once in toolkit-redis and handed to the builder.
// The scope says whose events the channel carries: one tenant's (each message
// travels with its tenant), or the whole install's.
export class PubSub<V, C extends object | null, S extends KeyScope> {
  public channel: Channel<C>;
  public scope: S;
  public messageCodec: StringCodec<V>;

  constructor(props: {
    channel: Channel<C>;
    scope: S;
    messageCodec: StringCodec<V>;
  }) {
    this.channel = props.channel;
    this.scope = props.scope;
    this.messageCodec = props.messageCodec;
  }
}

export interface Channel<C> {
  build(params: C): string;
}

// A channel with one name and no params.
export function fixedChannel(name: string): Channel<null> {
  return { build: (): string => name };
}

export interface TenantEnvelope<V> {
  tenantId: TenantId;
  message: V;
}

const envelopeCodec = zodValueCodec(
  z.object({ tenantId: tenantIdSchema, message: z.string() }),
);

// The wire shape of a tenant channel: the tenant beside the message, which the
// message's own codec encodes as before, e.g. {"tenantId":"<id>","message":"{\"setupOwnerIds\":[\"o1\"]}"}
export function tenantEnvelopeCodec<V>(
  messageCodec: StringCodec<V>,
): StringCodec<TenantEnvelope<V>> {
  return {
    encode: ({ tenantId, message }): EncodeResult<string> => {
      const encoded = messageCodec.encode(message);
      if (encoded._kind === "failure") return encoded;
      return envelopeCodec.encode({ tenantId, message: encoded.value });
    },
    decode: (encoded): DecodeResult<TenantEnvelope<V>> => {
      const envelope = envelopeCodec.decode(encoded);
      if (envelope._kind === "failure") return envelope;
      const { tenantId, message } = envelope.value;
      const decoded = messageCodec.decode(message);
      if (decoded._kind === "failure") return decoded;
      return { _kind: "success", value: { tenantId, message: decoded.value } };
    },
  };
}
