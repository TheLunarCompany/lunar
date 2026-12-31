import { makeError } from "@aigw/core/data";
import type { TenantId } from "@aigw/core/tenancy";
import {
  PubSub,
  TenantEnvelope,
  tenantEnvelopeCodec,
} from "../codec/message.js";
import { KeyScope } from "../codec/keyspace.js";
import { encodedOrThrow } from "./encode-error.js";
import { InternalRedisClient } from "./builder.js";

export interface PubSubFailureCallbacks {
  onDecodeError?: (error: Error) => void;
  onCallbackError?: (error: Error) => void;
}

/**
 * Interface matching the public API of PubSubRedisClient.
 * Useful for dependency injection and testing.
 */
export interface PubSubRedisClientI<V, C extends object | null = null> {
  publish(message: V, channelParams: C): Promise<void>;
  subscribe(
    callback: (message: V) => Promise<void>,
    channelParams: C,
    failureCallbacks?: PubSubFailureCallbacks,
  ): Promise<void>;
  unsubscribe(channelParams: C): Promise<void>;
}

// A tenant channel. forTenant(t) is the tenant's view: it publishes for t and
// hears only t's messages. subscribeAllTenants is the cross-tenant view, for
// fan-out listeners that route each message by its tenant.
export interface TenantPubSubRedisClientI<V, C extends object | null = null> {
  forTenant(tenantId: TenantId): TenantChannel<V, C>;
  subscribeAllTenants(
    callback: (tenantId: TenantId, message: V) => Promise<void>,
    channelParams: C,
    failureCallbacks?: PubSubFailureCallbacks,
  ): Promise<void>;
  // Drops every listener this process has on the channel, of any tenant.
  unsubscribe(channelParams: C): Promise<void>;
}

export interface TenantChannel<V, C extends object | null = null> {
  publish(message: V, channelParams: C): Promise<void>;
  subscribe(
    callback: (message: V) => Promise<void>,
    channelParams: C,
    failureCallbacks?: PubSubFailureCallbacks,
  ): Promise<void>;
}

export class PubSubRedisClient<V, C extends object | null = null>
  implements PubSubRedisClientI<V, C>
{
  constructor(
    private client: InternalRedisClient,
    private subscriberClient: InternalRedisClient,
    private message: PubSub<V, C, KeyScope>,
  ) {}

  async publish(message: V, channelParams: C): Promise<void> {
    const encodedMessage = encodedOrThrow({
      result: this.message.messageCodec.encode(message),
      subject: "pub/sub message",
    });
    return await this.client
      .publish(this.message.channel.build(channelParams), encodedMessage)
      .then(() => {});
  }

  async subscribe(
    callback: (message: V) => Promise<void>,
    channelParams: C,
    failureCallbacks?: PubSubFailureCallbacks,
  ): Promise<void> {
    return await this.subscriberClient.subscribe(
      this.message.channel.build(channelParams),
      async (message) => {
        const decoded = this.message.messageCodec.decode(message);
        if (decoded._kind === "failure") {
          return failureCallbacks?.onDecodeError?.(decoded.error);
        }
        try {
          await callback(decoded.value);
        } catch (e) {
          const onCallbackError = failureCallbacks?.onCallbackError;
          if (!onCallbackError) return;
          const error = makeError(e);
          onCallbackError(error);
        }
      },
    );
  }

  async unsubscribe(channelParams: C): Promise<void> {
    return await this.subscriberClient.unsubscribe(
      this.message.channel.build(channelParams),
    );
  }
}

export class TenantPubSubRedisClient<V, C extends object | null = null>
  implements TenantPubSubRedisClientI<V, C>
{
  private readonly enveloped: PubSubRedisClient<TenantEnvelope<V>, C>;

  constructor(
    connections: {
      client: InternalRedisClient;
      subscriberClient: InternalRedisClient;
    },
    pubSub: PubSub<V, C, "tenant">,
  ) {
    this.enveloped = new PubSubRedisClient(
      connections.client,
      connections.subscriberClient,
      new PubSub({
        channel: pubSub.channel,
        scope: pubSub.scope,
        messageCodec: tenantEnvelopeCodec(pubSub.messageCodec),
      }),
    );
  }

  forTenant(tenantId: TenantId): TenantChannel<V, C> {
    return {
      publish: (message, channelParams) =>
        this.enveloped.publish({ tenantId, message }, channelParams),
      subscribe: (callback, channelParams, failureCallbacks) =>
        this.enveloped.subscribe(
          async (envelope) => {
            if (envelope.tenantId !== tenantId) return;
            await callback(envelope.message);
          },
          channelParams,
          failureCallbacks,
        ),
    };
  }

  async subscribeAllTenants(
    callback: (tenantId: TenantId, message: V) => Promise<void>,
    channelParams: C,
    failureCallbacks?: PubSubFailureCallbacks,
  ): Promise<void> {
    return await this.enveloped.subscribe(
      ({ tenantId, message }) => callback(tenantId, message),
      channelParams,
      failureCallbacks,
    );
  }

  async unsubscribe(channelParams: C): Promise<void> {
    return await this.enveloped.unsubscribe(channelParams);
  }
}
