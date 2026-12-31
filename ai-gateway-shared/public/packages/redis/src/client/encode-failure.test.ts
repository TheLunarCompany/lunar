import { makeError } from "@aigw/core/data";
import { noOpLogger } from "@aigw/core/logging";
import { tenantIdSchema } from "@aigw/core/tenancy";
import { ClientClosedError } from "redis";
import z from "zod/v4";
import { zodKeyCodec, zodMessageCodec, zodValueCodec } from "../codec/codec.js";
import { Keyspace } from "../codec/keyspace.js";
import { KeyedLock } from "../codec/lock.js";
import { fixedChannel, PubSub } from "../codec/message.js";
import { Resource, SingletonResource } from "../codec/resource.js";
import { RingBuffer } from "../codec/ring-buffer.js";
import { getBuilder, InternalRedisClient } from "./builder.js";
import { EncodeError } from "./encode-error.js";
import { LockClientI } from "./lock.js";
import { ResourceRedisClient } from "./plain-resource-client.js";
import {
  PubSubRedisClient,
  TenantPubSubRedisClient,
} from "./pub-sub-client.js";
import { RingBufferClient } from "./ring-buffer-client.js";
import { SingletonResourceClient } from "./singleton-resource-client.js";
import { UnindexedResourceClient } from "./unindexed-resource-client.js";

type Command = [name: string, ...args: unknown[]];

// Stands in for the Redis connection: an empty store that records each command as it is called.
class RecordingRedisClient {
  readonly commands: Command[] = [];

  async set(...args: unknown[]) {
    this.record("set", args);
    return "OK";
  }

  async get(...args: unknown[]) {
    this.record("get", args);
    return null;
  }

  async mGet(keys: string[]) {
    this.record("mGet", [keys]);
    return keys.map(() => null);
  }

  async sRem(...args: unknown[]) {
    this.record("sRem", args);
  }

  async expire(...args: unknown[]) {
    this.record("expire", args);
  }

  async del(...args: unknown[]) {
    this.record("del", args);
  }

  async publish(...args: unknown[]) {
    this.record("publish", args);
  }

  // Queued commands count as sent only on exec, as in Redis.
  multi() {
    const queued: Command[] = [];
    const queue =
      (name: string) =>
      (...args: unknown[]) => {
        queued.push([name, ...withoutUndefined(args)]);
        return chain;
      };
    const chain = {
      set: queue("set"),
      sAdd: queue("sAdd"),
      sRem: queue("sRem"),
      del: queue("del"),
      lPush: queue("lPush"),
      lTrim: queue("lTrim"),
      exec: async () => {
        this.commands.push(...queued);
      },
    };
    return chain;
  }

  asRedis(): InternalRedisClient {
    return this as unknown as InternalRedisClient;
  }

  private record(name: string, args: unknown[]) {
    this.commands.push([name, ...withoutUndefined(args)]);
  }
}

function withoutUndefined(args: unknown[]): unknown[] {
  return args.filter((arg) => arg !== undefined);
}

const acme = tenantIdSchema.parse("01937f5e-0000-7000-8000-000000000a01");
const zenith = tenantIdSchema.parse("01937f5e-0000-7000-8000-000000000a02");

const lowercase = z.string().regex(/^[a-z]+$/);
const keySchema = z.object({ id: lowercase });
const valueSchema = z.object({ text: lowercase });

const GOOD_KEY = { id: "one" };
const BAD_KEY = { id: "BAD-KEY" };
const GOOD = { text: "hello" };
const BAD_KEY_ENCODED = Buffer.from(JSON.stringify(BAD_KEY)).toString(
  "base64url",
);
const BAD = { text: "BAD-VALUE" };

// Written out by hand: data already in Redis depends on this exact text.
const ITEM_KEY = "{widget}::eyJpZCI6Im9uZSJ9";
const INDEX_KEY = "{widget}::idx";
const STORED = '{"text":"hello"}';
const envelopeOf = (tenantId: string) =>
  `{"tenantId":"${tenantId}","message":"{\\"text\\":\\"hello\\"}"}`;

const widgets = new Resource({
  name: "widget",
  scope: "installWide",
  keyCodec: zodKeyCodec(keySchema),
  valueCodec: zodValueCodec(valueSchema),
}).at(Keyspace.installWide());
const settings = new SingletonResource({
  name: "settings",
  scope: "installWide",
  valueCodec: zodValueCodec(valueSchema),
}).at(Keyspace.installWide());
const recent = new RingBuffer({
  name: "recent",
  scope: "installWide",
  valueCodec: zodValueCodec(valueSchema),
  maxLen: 5,
}).at(Keyspace.installWide());
const events = new PubSub({
  channel: fixedChannel("events"),
  scope: "installWide",
  messageCodec: zodMessageCodec(valueSchema),
});
const tenantEvents = new PubSub({
  channel: fixedChannel("tenant-events"),
  scope: "tenant",
  messageCodec: zodMessageCodec(valueSchema),
});

const resourceClient = (redis: RecordingRedisClient) =>
  new ResourceRedisClient(redis.asRedis(), widgets, noOpLogger);
const unindexedClient = (redis: RecordingRedisClient) =>
  new UnindexedResourceClient(redis.asRedis(), widgets);
const singletonClient = (redis: RecordingRedisClient) =>
  new SingletonResourceClient(redis.asRedis(), settings);
const ringBufferClient = (redis: RecordingRedisClient) =>
  new RingBufferClient(redis.asRedis(), recent);
const pubSubClient = (redis: RecordingRedisClient) =>
  new PubSubRedisClient(redis.asRedis(), redis.asRedis(), events);
const tenantPubSubClient = (redis: RecordingRedisClient) =>
  new TenantPubSubRedisClient(
    { client: redis.asRedis(), subscriberClient: redis.asRedis() },
    tenantEvents,
  );

interface EncodeCase {
  call: string;
  good: (redis: RecordingRedisClient) => Promise<unknown>;
  sends: Command[];
  bad: (redis: RecordingRedisClient) => Promise<unknown>;
  error: string;
}

const cases: EncodeCase[] = [
  {
    call: "ResourceRedisClient.set with a bad key",
    good: (redis) => resourceClient(redis).set(GOOD_KEY, GOOD),
    sends: [
      ["set", ITEM_KEY, STORED],
      ["sAdd", INDEX_KEY, ITEM_KEY],
    ],
    bad: (redis) => resourceClient(redis).set(BAD_KEY, GOOD),
    error: 'Failed to encode key of resource "widget"',
  },
  {
    call: "ResourceRedisClient.set with a bad value",
    good: (redis) => resourceClient(redis).set(GOOD_KEY, GOOD, { ttlS: 60 }),
    sends: [
      ["set", ITEM_KEY, STORED, { EX: 60 }],
      ["sAdd", INDEX_KEY, ITEM_KEY],
    ],
    bad: (redis) => resourceClient(redis).set(GOOD_KEY, BAD, { ttlS: 60 }),
    error: 'Failed to encode value of resource "widget"',
  },
  {
    call: "ResourceRedisClient.get",
    good: (redis) => resourceClient(redis).get(GOOD_KEY),
    sends: [
      ["get", ITEM_KEY],
      ["sRem", INDEX_KEY, [ITEM_KEY]],
    ],
    bad: (redis) => resourceClient(redis).get(BAD_KEY),
    error: 'Failed to encode key of resource "widget"',
  },
  {
    call: "ResourceRedisClient.getMany with one bad key",
    good: (redis) => resourceClient(redis).getMany([GOOD_KEY]),
    sends: [
      ["mGet", [ITEM_KEY]],
      ["sRem", INDEX_KEY, [ITEM_KEY]],
    ],
    bad: (redis) => resourceClient(redis).getMany([GOOD_KEY, BAD_KEY]),
    error: 'Failed to encode key of resource "widget"',
  },
  {
    call: "ResourceRedisClient.expire",
    good: (redis) => resourceClient(redis).expire(GOOD_KEY, { ttlS: 5 }),
    sends: [["expire", ITEM_KEY, 5]],
    bad: (redis) => resourceClient(redis).expire(BAD_KEY, { ttlS: 5 }),
    error: 'Failed to encode key of resource "widget"',
  },
  {
    call: "ResourceRedisClient.del",
    good: (redis) => resourceClient(redis).del(GOOD_KEY),
    sends: [
      ["sRem", INDEX_KEY, ITEM_KEY],
      ["del", ITEM_KEY],
    ],
    bad: (redis) => resourceClient(redis).del(BAD_KEY),
    error: 'Failed to encode key of resource "widget"',
  },
  {
    call: "UnindexedResourceClient.set with a bad key",
    good: (redis) => unindexedClient(redis).set(GOOD_KEY, GOOD),
    sends: [["set", ITEM_KEY, STORED]],
    bad: (redis) => unindexedClient(redis).set(BAD_KEY, GOOD),
    error: 'Failed to encode key of resource "widget"',
  },
  {
    call: "UnindexedResourceClient.set with a bad value",
    good: (redis) => unindexedClient(redis).set(GOOD_KEY, GOOD, { ttlS: 60 }),
    sends: [["set", ITEM_KEY, STORED, { EX: 60 }]],
    bad: (redis) => unindexedClient(redis).set(GOOD_KEY, BAD, { ttlS: 60 }),
    error: 'Failed to encode value of resource "widget"',
  },
  {
    call: "UnindexedResourceClient.get",
    good: (redis) => unindexedClient(redis).get(GOOD_KEY),
    sends: [["get", ITEM_KEY]],
    bad: (redis) => unindexedClient(redis).get(BAD_KEY),
    error: 'Failed to encode key of resource "widget"',
  },
  {
    call: "UnindexedResourceClient.expire",
    good: (redis) => unindexedClient(redis).expire(GOOD_KEY, { ttlS: 5 }),
    sends: [["expire", ITEM_KEY, 5]],
    bad: (redis) => unindexedClient(redis).expire(BAD_KEY, { ttlS: 5 }),
    error: 'Failed to encode key of resource "widget"',
  },
  {
    call: "UnindexedResourceClient.del",
    good: (redis) => unindexedClient(redis).del(GOOD_KEY),
    sends: [["del", ITEM_KEY]],
    bad: (redis) => unindexedClient(redis).del(BAD_KEY),
    error: 'Failed to encode key of resource "widget"',
  },
  {
    call: "SingletonResourceClient.set",
    good: (redis) => singletonClient(redis).set(GOOD),
    sends: [["set", "{settings}", STORED]],
    bad: (redis) => singletonClient(redis).set(BAD),
    error: 'Failed to encode value of singleton resource "{settings}"',
  },
  {
    call: "RingBufferClient.push with one bad item",
    good: (redis) => ringBufferClient(redis).push([GOOD]),
    sends: [
      ["lPush", "{recent}", [STORED]],
      ["lTrim", "{recent}", 0, 4],
    ],
    bad: (redis) => ringBufferClient(redis).push([GOOD, BAD]),
    error: 'Failed to encode value of ring buffer "recent"',
  },
  {
    call: "PubSubRedisClient.publish",
    good: (redis) => pubSubClient(redis).publish(GOOD, null),
    sends: [["publish", "events", STORED]],
    bad: (redis) => pubSubClient(redis).publish(BAD, null),
    error: "Failed to encode pub/sub message",
  },
  {
    call: "TenantPubSubRedisClient.publish for acme",
    good: (redis) =>
      tenantPubSubClient(redis).forTenant(acme).publish(GOOD, null),
    sends: [["publish", "tenant-events", envelopeOf(acme)]],
    bad: (redis) =>
      tenantPubSubClient(redis).forTenant(acme).publish(BAD, null),
    error: "Failed to encode pub/sub message",
  },
  {
    call: "TenantPubSubRedisClient.publish for zenith",
    good: (redis) =>
      tenantPubSubClient(redis).forTenant(zenith).publish(GOOD, null),
    sends: [["publish", "tenant-events", envelopeOf(zenith)]],
    bad: (redis) =>
      tenantPubSubClient(redis).forTenant(zenith).publish(BAD, null),
    error: "Failed to encode pub/sub message",
  },
];

async function rejectionOf(promise: Promise<unknown>): Promise<Error> {
  return promise.then(
    () => {
      throw new Error("expected a rejection");
    },
    (e: unknown) => makeError(e),
  );
}

describe("clients given input their codec cannot encode", () => {
  it.each(cases)("$call: sends the exact text for valid input", async (c) => {
    const redis = new RecordingRedisClient();

    await c.good(redis);

    expect(redis.commands).toEqual(c.sends);
  });

  it.each(cases)("$call: rejects and sends nothing", async (c) => {
    const redis = new RecordingRedisClient();

    const error = await rejectionOf(c.bad(redis));

    expect(error).toBeInstanceOf(EncodeError);
    expect(error.message).toBe(c.error);
    expect(error.cause).toMatchObject({
      message: "Value does not match its codec schema",
      cause: expect.any(z.ZodError),
    });
    expect(redis.commands).toEqual([]);
  });

  it.each(cases)("$call: keeps the input out of its messages", async (c) => {
    const error = await rejectionOf(c.bad(new RecordingRedisClient()));

    const messages = `${error.message} ${makeError(error.cause).message}`;
    expect(messages).not.toContain(BAD_KEY.id);
    expect(messages).not.toContain(BAD_KEY_ENCODED);
    expect(messages).not.toContain(BAD.text);
  });

  it.each([
    {
      name: "ResourceRedisClient",
      build: resourceClient,
      order: ["set", "sAdd", "sRem", "del"],
    },
    {
      name: "UnindexedResourceClient",
      build: unindexedClient,
      order: ["set", "del"],
    },
  ])(
    "$name sends un-awaited commands in the order they were called",
    async ({ build, order }) => {
      const redis = new RecordingRedisClient();
      const client = build(redis);

      const set = client.set(GOOD_KEY, GOOD);
      const del = client.del(GOOD_KEY);

      expect(redis.commands.map(([name]) => name)).toEqual(order);
      await Promise.all([set, del]);
    },
  );
});

describe("keyed lock given a key its codec cannot encode", () => {
  // Never connected, so any command that reaches Redis rejects with ClientClosedError.
  const ownerLocks = getBuilder(false, "redis://localhost:1", noOpLogger)
    .buildTenantKeyedLockClient(
      new KeyedLock({
        name: "owner",
        scope: "tenant",
        keyCodec: zodKeyCodec(z.string().min(1)),
      }),
    )
    .forTenant(acme);

  const methods: {
    method: string;
    run: (lock: LockClientI, work: () => Promise<void>) => Promise<unknown>;
  }[] = [
    { method: "withLock", run: (lock, work) => lock.withLock(work) },
    { method: "tryWithLock", run: (lock, work) => lock.tryWithLock(work) },
  ];

  it.each(methods)("$method reaches Redis for a valid key", async ({ run }) => {
    const error = await rejectionOf(
      run(ownerLocks.forKey("o1"), async () => {}),
    );

    expect(error).toBeInstanceOf(ClientClosedError);
  });

  it.each(methods)(
    "$method rejects without reaching Redis or running the work",
    async ({ run }) => {
      const ran: string[] = [];
      const lock = ownerLocks.forKey("");

      const error = await rejectionOf(
        run(lock, async () => {
          ran.push("work");
        }),
      );

      expect(error).toBeInstanceOf(EncodeError);
      expect(error.message).toBe('Failed to encode key of lock "owner"');
      expect(ran).toEqual([]);
    },
  );
});
