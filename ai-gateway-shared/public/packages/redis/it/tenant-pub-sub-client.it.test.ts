import { TenantId, tenantIdSchema } from "@aigw/core/tenancy";
import { noOpLogger } from "@aigw/core/logging";
import { createClient } from "redis";
import z from "zod/v4";
import { getBuilder } from "../src/client/builder.js";
import { zodMessageCodec } from "../src/codec/codec.js";
import { PubSub, fixedChannel } from "../src/codec/message.js";

const acme = tenantIdSchema.parse("01937f5e-0000-7000-8000-000000000a01");
const zenith = tenantIdSchema.parse("01937f5e-0000-7000-8000-000000000a02");

const CHANNEL = "it-tenant-note-changed";
const noteSchema = z.object({ text: z.string() });
type Note = z.infer<typeof noteSchema>;
// A note as subscribeAllTenants hands it over: with the tenant it was published for.
type TenantNote = { tenantId: TenantId; note: Note };

const notePubSub = new PubSub({
  channel: fixedChannel(CHANNEL),
  scope: "tenant",
  messageCodec: zodMessageCodec(noteSchema),
});

// collect<Note>().untilCount(2): add items as they arrive; done resolves at the count.
interface Collector<T> {
  items: T[];
  add: (item: T) => void;
  done: Promise<void>;
}

function collect<T>(): { untilCount: (count: number) => Collector<T> } {
  return { untilCount: (count) => collector<T>(count) };
}

function collector<T>(count: number): Collector<T> {
  const items: T[] = [];
  const latch = { resolve: (): void => undefined };
  const done = new Promise<void>((resolve) => {
    latch.resolve = resolve;
  });
  const add = (item: T): void => {
    items.push(item);
    if (items.length === count) latch.resolve();
  };
  return { items, add, done };
}

describe("TenantPubSubRedisClient", () => {
  const redisURL = process.env["REDIS_URL"] || "redis://localhost:6380";
  const lowLevelClient = createClient({ url: redisURL });
  const builder = getBuilder(false, redisURL, noOpLogger);
  const client = builder.buildTenantPubSubClient(notePubSub);

  beforeAll(async () => {
    await lowLevelClient.connect();
    await builder.initialize();
  });

  afterEach(async () => {
    await client.unsubscribe(null);
  });

  afterAll(async () => {
    await builder.shutdown();
    await lowLevelClient.quit();
  });

  describe("subscribeAllTenants", () => {
    it("hands the subscriber the tenant each message was published for", async () => {
      const received = collect<TenantNote>().untilCount(2);
      await client.subscribeAllTenants(async (tenantId, note) => {
        received.add({ tenantId, note });
      }, null);

      await client.forTenant(acme).publish({ text: "from acme" }, null);
      await client.forTenant(zenith).publish({ text: "from zenith" }, null);
      await received.done;

      expect(received.items).toEqual([
        { tenantId: acme, note: { text: "from acme" } },
        { tenantId: zenith, note: { text: "from zenith" } },
      ]);
    });

    it("reports a message without a tenant as a decode error", async () => {
      const errors = collect<Error>().untilCount(1);
      await client.subscribeAllTenants(async () => undefined, null, {
        onDecodeError: errors.add,
      });

      await lowLevelClient.publish(CHANNEL, JSON.stringify({ text: "old" }));
      await errors.done;

      expect(errors.items).toHaveLength(1);
    });
  });

  describe("forTenant(t).subscribe", () => {
    it("hears only its own tenant's messages", async () => {
      const received = collect<Note>().untilCount(1);
      await client.forTenant(acme).subscribe(async (note) => {
        received.add(note);
      }, null);

      // Delivered in order: zenith's message is already dropped when acme's arrives.
      await client.forTenant(zenith).publish({ text: "from zenith" }, null);
      await client.forTenant(acme).publish({ text: "from acme" }, null);
      await received.done;

      expect(received.items).toEqual([{ text: "from acme" }]);
    });
  });
});
