import { tenantIdSchema } from "@aigw/core/tenancy";
import { noOpLogger } from "@aigw/core/logging";
import { createClient } from "redis";
import z from "zod/v4";
import { EncodeError, encodedOrThrow } from "../src/client/encode-error.js";
import { getBuilder } from "../src/client/builder.js";
import { zodKeyCodec, zodValueCodec } from "../src/codec/codec.js";
import { Keyspace } from "../src/codec/keyspace.js";
import { KeyedLock, Lock } from "../src/codec/lock.js";
import { Resource } from "../src/codec/resource.js";
import { RingBuffer } from "../src/codec/ring-buffer.js";

const acme = tenantIdSchema.parse("01937f5e-0000-7000-8000-000000000a01");
const zenith = tenantIdSchema.parse("01937f5e-0000-7000-8000-000000000a02");

const noteKeySchema = z.object({ noteId: z.string() });
const noteSchema = z.object({ text: z.string() });

const noteResource = new Resource({
  name: "it-note",
  scope: "tenant",
  keyCodec: zodKeyCodec(noteKeySchema),
  valueCodec: zodValueCodec(noteSchema),
});
const installWideNoteResource = new Resource({
  name: "it-install-wide-note",
  scope: "installWide",
  keyCodec: zodKeyCodec(noteKeySchema),
  valueCodec: zodValueCodec(noteSchema),
});
const recentResource = new RingBuffer({
  name: "it-tenant-recent",
  scope: "tenant",
  valueCodec: zodValueCodec(noteSchema),
  maxLen: 5,
});
const writeLock = new Lock({ name: "it-tenant-write", scope: "tenant" });
const ownerLock = new KeyedLock({
  name: "it-tenant-owner",
  scope: "tenant",
  keyCodec: zodKeyCodec(z.string().min(1)),
});

const NOTE = { noteId: "n1" };
const TEXT = { text: "hello" };
const OTHER_NOTE = { noteId: "n2" };
const OTHER_TEXT = { text: "other" };

// Holds a lock until released, so a test can try the lock while it is held.
function holdUntilReleased(): {
  // Resolves once work is running, so the lock is taken; work is not done yet.
  held: Promise<void>;
  // Lets work finish, which frees the lock.
  release: () => void;
  // Run this under the lock: it marks held, waits for release, then returns "held".
  work: () => Promise<string>;
} {
  const latch: { release: () => void; markHeld: () => void } = {
    release: () => undefined,
    markHeld: () => undefined,
  };
  const released = new Promise<void>((resolve) => (latch.release = resolve));
  const held = new Promise<void>((resolve) => (latch.markHeld = resolve));
  return {
    held,
    release: () => latch.release(),
    work: async () => {
      latch.markHeld();
      await released;
      return "held";
    },
  };
}

describe("tenant keyspace", () => {
  const redisURL = process.env["REDIS_URL"] || "redis://localhost:6380";
  const lowLevelClient: ReturnType<typeof createClient> = createClient({
    url: redisURL,
  });
  const builder = getBuilder(false, redisURL, noOpLogger);
  const notes = builder.buildTenantResourceClient(noteResource);
  const unindexedNotes =
    builder.buildTenantUnindexedResourceClient(noteResource);
  const installWideNotes = builder.buildResourceClient(installWideNoteResource);
  const recent = builder.buildTenantRingBufferClient(recentResource);
  const writeLocks = builder.buildTenantLockClient(writeLock, {
    waitTimeoutMs: 0,
  });
  const ownerLocks = builder.buildTenantKeyedLockClient(ownerLock, {
    waitTimeoutMs: 0,
  });

  beforeAll(async () => {
    await lowLevelClient.connect();
    await builder.initialize();
  });

  beforeEach(async () => {
    await lowLevelClient.flushAll();
  });

  afterAll(async () => {
    await lowLevelClient.flushAll();
    await builder.shutdown();
    await lowLevelClient.quit();
  });

  describe("indexed resource", () => {
    it("hides one tenant's item from another tenant", async () => {
      await notes.forTenant(acme).set(NOTE, TEXT);

      await expect(notes.forTenant(zenith).get(NOTE)).resolves.toBeNull();
    });

    it("gives each tenant its own value under the same key", async () => {
      await notes.forTenant(acme).set(NOTE, TEXT);
      await notes.forTenant(zenith).set(NOTE, OTHER_TEXT);

      await expect(notes.forTenant(acme).get(NOTE)).resolves.toEqual(TEXT);
      await expect(notes.forTenant(zenith).get(NOTE)).resolves.toEqual(
        OTHER_TEXT,
      );
    });

    it("lists only the tenant's own items", async () => {
      await notes.forTenant(acme).set(NOTE, TEXT);
      await notes.forTenant(zenith).set(OTHER_NOTE, OTHER_TEXT);

      await expect(notes.forTenant(acme).getAll()).resolves.toEqual([
        { key: NOTE, value: TEXT },
      ]);
      await expect(notes.forTenant(zenith).getAll()).resolves.toEqual([
        { key: OTHER_NOTE, value: OTHER_TEXT },
      ]);
    });

    it("leaves another tenant's item when deleting the same key", async () => {
      await notes.forTenant(acme).set(NOTE, TEXT);
      await notes.forTenant(zenith).set(NOTE, OTHER_TEXT);

      await notes.forTenant(acme).del(NOTE);

      await expect(notes.forTenant(zenith).get(NOTE)).resolves.toEqual(
        OTHER_TEXT,
      );
    });

    it("writes each tenant's item and index under its own hash tag", async () => {
      await notes.forTenant(acme).set(NOTE, TEXT);
      await notes.forTenant(zenith).set(NOTE, OTHER_TEXT);

      const keys = await lowLevelClient.keys("*");
      const acmeTag = `{${acme}:it-note}`;
      const zenithTag = `{${zenith}:it-note}`;
      const encodedNote = encodedOrThrow({
        result: zodKeyCodec(noteKeySchema).encode(NOTE),
        subject: "key",
      });
      expect(keys.sort()).toEqual(
        [
          `${acmeTag}::${encodedNote}`,
          `${acmeTag}::idx`,
          `${zenithTag}::${encodedNote}`,
          `${zenithTag}::idx`,
        ].sort(),
      );
    });

    it("keeps an install-wide item's hash tag free of any tenant", async () => {
      await installWideNotes.set(NOTE, TEXT);

      await expect(
        lowLevelClient.exists(
          encodedOrThrow({
            result: installWideNoteResource
              .at(Keyspace.installWide())
              .encodeItemKey(NOTE),
            subject: "key",
          }),
        ),
      ).resolves.toBe(1);
    });
  });

  describe("unindexed resource", () => {
    it("gives each tenant its own value under the same key", async () => {
      await unindexedNotes.forTenant(acme).set(NOTE, TEXT);
      await unindexedNotes.forTenant(zenith).set(NOTE, OTHER_TEXT);

      await expect(unindexedNotes.forTenant(acme).get(NOTE)).resolves.toEqual(
        TEXT,
      );
      await expect(unindexedNotes.forTenant(zenith).get(NOTE)).resolves.toEqual(
        OTHER_TEXT,
      );
    });

    it("hides one tenant's item from another tenant", async () => {
      await unindexedNotes.forTenant(acme).set(NOTE, TEXT);

      await expect(
        unindexedNotes.forTenant(zenith).get(NOTE),
      ).resolves.toBeNull();
    });
  });

  describe("ring buffer", () => {
    it("hides one tenant's entries from another tenant", async () => {
      await recent.forTenant(acme).push([TEXT]);

      await expect(
        recent.forTenant(zenith).getLatest({ limit: 5 }),
      ).resolves.toEqual([]);
    });

    it("keeps each tenant's own entries", async () => {
      await recent.forTenant(acme).push([TEXT]);
      await recent.forTenant(zenith).push([OTHER_TEXT]);

      await expect(
        recent.forTenant(acme).getLatest({ limit: 5 }),
      ).resolves.toEqual([TEXT]);
      await expect(
        recent.forTenant(zenith).getLatest({ limit: 5 }),
      ).resolves.toEqual([OTHER_TEXT]);
    });
  });

  describe("lock", () => {
    it("blocks the same tenant while held", async () => {
      const holder = holdUntilReleased();
      const holding = writeLocks.forTenant(acme).withLock(holder.work);
      await holder.held;

      const attempt = await writeLocks
        .forTenant(acme)
        .tryWithLock(async () => "ran");

      holder.release();
      await holding;
      expect(attempt).toEqual({ acquired: false });
    });

    it("does not block another tenant while held", async () => {
      const holder = holdUntilReleased();
      const holding = writeLocks.forTenant(acme).withLock(holder.work);
      await holder.held;

      const attempt = await writeLocks
        .forTenant(zenith)
        .tryWithLock(async () => "ran");

      holder.release();
      await expect(holding).resolves.toBe("held");
      expect(attempt).toEqual({ acquired: true, result: "ran" });
    });
  });

  describe("keyed lock", () => {
    it("blocks the same key in the same tenant while held", async () => {
      const holder = holdUntilReleased();
      const holding = ownerLocks
        .forTenant(acme)
        .forKey("owner-1")
        .withLock(holder.work);
      await holder.held;

      const attempt = await ownerLocks
        .forTenant(acme)
        .forKey("owner-1")
        .tryWithLock(async () => "ran");

      holder.release();
      await holding;
      expect(attempt).toEqual({ acquired: false });
    });

    it("does not block another key while held", async () => {
      const holder = holdUntilReleased();
      const holding = ownerLocks
        .forTenant(acme)
        .forKey("owner-1")
        .withLock(holder.work);
      await holder.held;

      const attempt = await ownerLocks
        .forTenant(acme)
        .forKey("owner-2")
        .tryWithLock(async () => "ran");

      holder.release();
      await expect(holding).resolves.toBe("held");
      expect(attempt).toEqual({ acquired: true, result: "ran" });
    });

    it("does not block the same key in another tenant while held", async () => {
      const holder = holdUntilReleased();
      const holding = ownerLocks
        .forTenant(acme)
        .forKey("owner-1")
        .withLock(holder.work);
      await holder.held;

      const attempt = await ownerLocks
        .forTenant(zenith)
        .forKey("owner-1")
        .tryWithLock(async () => "ran");

      holder.release();
      await expect(holding).resolves.toBe("held");
      expect(attempt).toEqual({ acquired: true, result: "ran" });
    });

    it("rejects a key that cannot be encoded, without running the work", async () => {
      const ran: string[] = [];
      const work = async () => {
        ran.push("work");
        return "ran";
      };
      const locks = ownerLocks.forTenant(acme);
      await expect(locks.forKey("owner-1").tryWithLock(work)).resolves.toEqual({
        acquired: true,
        result: "ran",
      });
      expect(ran).toEqual(["work"]);

      const lock = locks.forKey("");
      await expect(lock.withLock(work)).rejects.toThrow(EncodeError);
      await expect(lock.tryWithLock(work)).rejects.toThrow(EncodeError);
      expect(ran).toEqual(["work"]);
    });
  });
});
