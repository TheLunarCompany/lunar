import { tenantIdSchema } from "@aigw/core/tenancy";
import z from "zod/v4";
import { EncodeError } from "../client/encode-error.js";
import { zodKeyCodec, zodValueCodec } from "../codec/codec.js";
import { Resource } from "../codec/resource.js";
import {
  InMemoryResourceClient,
  InMemoryTenantResourceClients,
} from "./in-memory-resource-client.js";

const resource = new Resource({
  name: "widget",
  scope: "installWide",
  keyCodec: zodKeyCodec(z.object({ ownerId: z.string(), name: z.string() })),
  valueCodec: zodValueCodec(z.object({ size: z.number() })),
});

const RED = { ownerId: "o1", name: "red" };
const BLUE = { ownerId: "o1", name: "blue" };

describe("InMemoryResourceClient", () => {
  let client: InMemoryResourceClient<typeof RED, { size: number }>;

  beforeEach(() => {
    client = InMemoryResourceClient.forInstallWide(resource);
  });

  it("returns what was set", async () => {
    await client.set(RED, { size: 3 });

    await expect(client.get(RED)).resolves.toEqual({ size: 3 });
  });

  it("returns null for a key never set", async () => {
    await expect(client.get(RED)).resolves.toBeNull();
  });

  it("treats keys as equal when their encoding is, whatever the field order", async () => {
    await client.set({ name: "red", ownerId: "o1" }, { size: 3 });

    await expect(client.get(RED)).resolves.toEqual({ size: 3 });
  });

  it("returns only the present keys from getMany", async () => {
    await client.set(RED, { size: 3 });

    await expect(client.getMany([RED, BLUE])).resolves.toEqual([
      { key: RED, value: { size: 3 } },
    ]);
  });

  it("returns every item with its decoded key from getAll", async () => {
    await client.set(RED, { size: 3 });
    await client.set(BLUE, { size: 5 });

    await expect(client.getAll()).resolves.toEqual([
      { key: RED, value: { size: 3 } },
      { key: BLUE, value: { size: 5 } },
    ]);
  });

  it("forgets a deleted key", async () => {
    await client.set(RED, { size: 3 });

    await client.del(RED);

    await expect(client.get(RED)).resolves.toBeNull();
  });

  it("keeps the ttl an item was set with", async () => {
    await client.set(RED, { size: 3 }, { ttlS: 60 });

    expect(client.ttlOf(RED)).toBe(60);
  });

  it("replaces the ttl on expire", async () => {
    await client.set(RED, { size: 3 }, { ttlS: 60 });

    await client.expire(RED, { ttlS: 5 });

    expect(client.ttlOf(RED)).toBe(5);
  });

  it("does not create an item on expire", async () => {
    await client.expire(RED, { ttlS: 5 });

    await expect(client.get(RED)).resolves.toBeNull();
  });

  it("serves seeded items without logging the seed", async () => {
    client.seed(RED, { size: 3 }, { ttlS: 60 });

    await expect(client.get(RED)).resolves.toEqual({ size: 3 });
    expect(client.calls).toEqual([{ op: "get", key: RED }]);
  });

  it("logs every call in order", async () => {
    await client.set(RED, { size: 3 }, { ttlS: 60 });
    await client.get(BLUE);
    await client.del(RED);

    expect(client.calls).toEqual([
      { op: "set", key: RED, value: { size: 3 }, ttlS: 60 },
      { op: "get", key: BLUE },
      { op: "del", key: RED },
    ]);
  });

  describe("with a failing op", () => {
    beforeEach(() => {
      client.failing.add("get");
    });

    it("throws on that op", async () => {
      await expect(client.get(RED)).rejects.toThrow("redis: connection lost");
    });

    it("still serves the other ops", async () => {
      await client.set(RED, { size: 3 });

      await expect(client.getAll()).resolves.toEqual([
        { key: RED, value: { size: 3 } },
      ]);
    });
  });
});

describe("InMemoryResourceClient given input its codec cannot encode", () => {
  const strictResource = new Resource({
    name: "widget",
    scope: "installWide",
    keyCodec: zodKeyCodec(z.object({ name: z.string().min(1) })),
    valueCodec: zodValueCodec(z.object({ label: z.string().min(1) })),
  });
  const GOOD_KEY = { name: "red" };
  const BAD_KEY = { name: "" };
  const GOOD = { label: "a" };
  const BAD = { label: "" };
  const buildClient = () =>
    InMemoryResourceClient.forInstallWide(strictResource);

  it("rejects a set and stores nothing", async () => {
    const client = buildClient();

    await client.set(GOOD_KEY, GOOD);
    await expect(client.getAll()).resolves.toHaveLength(1);
    await client.del(GOOD_KEY);

    await expect(client.set(BAD_KEY, GOOD)).rejects.toThrow(EncodeError);
    await expect(client.set(GOOD_KEY, BAD)).rejects.toThrow(EncodeError);

    await expect(client.getAll()).resolves.toEqual([]);
  });

  it("rejects the other keyed calls", async () => {
    const client = buildClient();

    await expect(client.get(BAD_KEY)).rejects.toThrow(EncodeError);
    await expect(client.getMany([GOOD_KEY, BAD_KEY])).rejects.toThrow(
      EncodeError,
    );
    await expect(client.expire(BAD_KEY, { ttlS: 5 })).rejects.toThrow(
      EncodeError,
    );
    await expect(client.del(BAD_KEY)).rejects.toThrow(EncodeError);
  });

  it("throws from the sync test helpers", () => {
    const client = buildClient();

    expect(() => client.seed(BAD_KEY, GOOD)).toThrow(EncodeError);
    expect(() => client.seed(GOOD_KEY, BAD)).toThrow(EncodeError);
    expect(() => client.ttlOf(BAD_KEY)).toThrow(EncodeError);
  });
});

describe("InMemoryTenantResourceClients", () => {
  const acme = tenantIdSchema.parse("01937f5e-0000-7000-8000-000000000a01");
  const zenith = tenantIdSchema.parse("01937f5e-0000-7000-8000-000000000a02");
  const tenantResource = new Resource({
    name: "widget",
    scope: "tenant",
    keyCodec: zodKeyCodec(z.object({ ownerId: z.string(), name: z.string() })),
    valueCodec: zodValueCodec(z.object({ size: z.number() })),
  });

  it("returns the same client each time a tenant is named", () => {
    const clients = new InMemoryTenantResourceClients(tenantResource);

    expect(clients.forTenant(acme)).toBe(clients.forTenant(acme));
  });

  it("hides one tenant's seeded item from another tenant", async () => {
    const clients = new InMemoryTenantResourceClients(tenantResource);
    clients.forTenant(acme).seed(RED, { size: 3 });

    await expect(clients.forTenant(zenith).get(RED)).resolves.toBeNull();
  });
});
