import { buildLogger, loggableError } from "@aigw/core/logging";
import { createClient } from "redis";
import z from "zod/v4";
import { encodedOrThrow } from "../src/client/encode-error.js";
import { getBuilder } from "../src/client/builder.js";
import { zodValueCodec, zodKeyCodec } from "../src/codec/codec.js";
import { Resource } from "../src/codec/resource.js";
import { Keyspace } from "../src/codec/keyspace.js";

// Some test interfaces/schema
const personIdSchema = z.object({
  name: z.string(),
  birthdate: z.coerce.date(),
});
const profileSchema = z.object({
  age: z.number().int().min(0),
  lastVisit: z.coerce.date(),
  hobbies: z.array(
    z.object({
      name: z.string(),
      important: z.boolean(),
    }),
  ),
});
type Profile = z.infer<typeof profileSchema>;
type PersonID = z.infer<typeof personIdSchema>;
const personResource = new Resource<PersonID, Profile, "installWide">({
  name: "person",
  scope: "installWide",
  keyCodec: zodKeyCodec(personIdSchema),
  valueCodec: zodValueCodec(profileSchema),
});

// Actual tests
describe("Redis Client", () => {
  const redisURL = process.env["REDIS_URL"] || "redis://localhost:6380";
  const lowLevelClient: ReturnType<typeof createClient> = createClient({
    url: redisURL,
  });
  const logger = buildLogger({
    logLevel: process.env["LOG_LEVEL"] || "debug",
    label: "test",
  });
  const builder = getBuilder(false, redisURL, logger);

  const personResourceClient = builder.buildResourceClient(personResource);

  beforeAll(async () => {
    await lowLevelClient
      .connect()
      .then(() => logger.info("Connected to Redis"))
      .catch((error) => {
        logger.error("Failed to connect to Redis", loggableError(error));
        process.exit(1);
      });
    await builder
      .initialize()
      .then(() => logger.info("Person resource client initialized"));
  });
  afterAll(async () => {
    await lowLevelClient.flushAll();
    await builder.shutdown();
    await lowLevelClient.quit();
  });

  beforeEach(async () => {
    await lowLevelClient.flushAll();
  });

  // Allegedly, similar to set and get, but using JSON allows atomic updates in specific paths.
  // See test below.
  describe("#set and #get", () => {
    it("allows roundtrip", async () => {
      const personId: PersonID = {
        name: "John Doe",
        birthdate: new Date("1990-01-01"),
      };
      const profile: Profile = {
        age: 35,
        lastVisit: new Date("2023-01-01"),
        hobbies: [
          { name: "Reading", important: true },
          { name: "Hiking", important: false },
        ],
      };
      await personResourceClient.set(personId, profile);
      const retrievedProfile = await personResourceClient.get(personId);

      expect(retrievedProfile).toEqual(profile);
    });
  });

  describe("#del", () => {
    it("allows deleting a resource", async () => {
      const personId: PersonID = {
        name: "Alice Johnson",
        birthdate: new Date("1988-08-08"),
      };
      const profile: Profile = {
        age: 35,
        lastVisit: new Date("2023-02-02"),
        hobbies: [
          { name: "Cycling", important: true },
          { name: "Photography", important: false },
        ],
      };
      await personResourceClient.set(personId, profile);
      const retrievedProfileBefore = await personResourceClient.get(personId);
      expect(retrievedProfileBefore).toEqual(profile);
      await personResourceClient.del(personId);
      const retrievedProfileAfter = await personResourceClient.get(personId);
      expect(retrievedProfileAfter).toBeNull();
    });
  });

  describe("#expire", () => {
    it("allows setting an expiration time for a resource", async () => {
      const personId: PersonID = {
        name: "Bob Brown",
        birthdate: new Date("1995-03-03"),
      };
      const profile: Profile = {
        age: 28,
        lastVisit: new Date("2023-03-03"),
        hobbies: [
          { name: "Gaming", important: true },
          { name: "Cooking", important: false },
        ],
      };
      await personResourceClient.set(personId, profile);
      const initialTTL = await lowLevelClient.ttl(
        encodedOrThrow({
          result: personResource
            .at(Keyspace.installWide())
            .encodeItemKey(personId),
          subject: "key",
        }),
      );
      expect(initialTTL).toBe(-1); // No expiration set initially
      await personResourceClient.expire(personId, { ttlS: 60 });
      const ttlAfterExpire = await lowLevelClient.ttl(
        encodedOrThrow({
          result: personResource
            .at(Keyspace.installWide())
            .encodeItemKey(personId),
          subject: "key",
        }),
      );
      expect(ttlAfterExpire).toBeGreaterThanOrEqual(0); // Should be greater than or equal to 0
    });
  });

  describe("#getAll", () => {
    it("allows getting all resources", async () => {
      const person1: PersonID = {
        name: "Charlie Smith",
        birthdate: new Date("1993-04-04"),
      };
      const profile1: Profile = {
        age: 30,
        lastVisit: new Date("2023-04-04"),
        hobbies: [
          { name: "Swimming", important: true },
          { name: "Reading", important: false },
        ],
      };
      await personResourceClient.set(person1, profile1);

      const person2: PersonID = {
        name: "Diana Prince",
        birthdate: new Date("1990-05-05"),
      };
      const profile2: Profile = {
        age: 33,
        lastVisit: new Date("2023-05-05"),
        hobbies: [
          { name: "Flying", important: true },
          { name: "Fighting", important: false },
        ],
      };
      await personResourceClient.set(person2, profile2);

      const allPersons = await personResourceClient.getAll();
      expect(allPersons).toHaveLength(2);
      expect(allPersons).toContainEqual({ key: person1, value: profile1 });
      expect(allPersons).toContainEqual({ key: person2, value: profile2 });
    });

    it("handled deletes and expirations correctly", async () => {
      // Resource to stay
      const person1: PersonID = {
        name: "Charlie Smith",
        birthdate: new Date("1993-04-04"),
      };
      const profile1: Profile = {
        age: 30,
        lastVisit: new Date("2023-04-04"),
        hobbies: [
          { name: "Swimming", important: true },
          { name: "Reading", important: false },
        ],
      };
      await personResourceClient.set(person1, profile1);

      // resource to delete
      const person2: PersonID = {
        name: "Eve Adams",
        birthdate: new Date("1991-06-06"),
      };
      const profile2: Profile = {
        age: 32,
        lastVisit: new Date("2023-06-06"),
        hobbies: [
          { name: "Dancing", important: true },
          { name: "Singing", important: false },
        ],
      };
      await personResourceClient.set(person2, profile2);

      // resource to expire
      const person3: PersonID = {
        name: "Frank Castle",
        birthdate: new Date("1985-07-07"),
      };
      const profile3: Profile = {
        age: 38,
        lastVisit: new Date("2023-07-07"),
        hobbies: [
          { name: "Hunting", important: true },
          { name: "Fishing", important: false },
        ],
      };
      await personResourceClient.set(person3, profile3);

      // Delete 2nd resource
      await personResourceClient.del(person2);

      // Expire the 3rd resource
      await personResourceClient.expire(person3, { ttlS: 1 });
      await new Promise((resolve) => setTimeout(resolve, 1100)); // Wait for expiration

      const allPersons = await personResourceClient.getAll();
      expect(allPersons).toHaveLength(1);
      const foundPerson = allPersons[0];
      expect(foundPerson!.key).toEqual(person1);
      expect(foundPerson!.value).toEqual(profile1);
    });
  });

  // Reproduces the incident: a value written under an older schema
  // (progress.running) is undecodable after it moves to progress.ready. getAll
  // must skip and de-index it, not throw and brick the whole scan.
  describe("#getAll with a schema-drifted record", () => {
    const driftKey = z.object({ jobId: z.string() });
    const legacyResource = new Resource({
      name: "drift-job",
      scope: "installWide",
      keyCodec: zodKeyCodec(driftKey),
      valueCodec: zodValueCodec(
        z.object({ progress: z.object({ running: z.number() }) }),
      ),
    });
    const currentResource = new Resource({
      name: "drift-job", // same name -> same index/key space
      scope: "installWide",
      keyCodec: zodKeyCodec(driftKey),
      valueCodec: zodValueCodec(
        z.object({ progress: z.object({ ready: z.number() }) }),
      ),
    });
    const legacyClient = builder.buildResourceClient(legacyResource);
    const currentClient = builder.buildResourceClient(currentResource);

    it("skips it, keeps the decodable records, and de-indexes it", async () => {
      await legacyClient.set({ jobId: "legacy" }, { progress: { running: 5 } });
      await currentClient.set({ jobId: "current" }, { progress: { ready: 3 } });

      const result = await currentClient.getAll();

      expect(result).toEqual([
        { key: { jobId: "current" }, value: { progress: { ready: 3 } } },
      ]);
      // Self-heals: the poison key is dropped from the index.
      const indexed = await lowLevelClient.sMembers(
        currentResource.at(Keyspace.installWide()).indexKey,
      );
      expect(indexed).toEqual([
        encodedOrThrow({
          result: currentResource
            .at(Keyspace.installWide())
            .encodeItemKey({ jobId: "current" }),
          subject: "key",
        }),
      ]);
    });
  });

  describe("#getMany", () => {
    it("returns only requested resources", async () => {
      const person1: PersonID = {
        name: "Alice Walker",
        birthdate: new Date("1992-01-01"),
      };
      const profile1: Profile = {
        age: 31,
        lastVisit: new Date("2024-01-01"),
        hobbies: [{ name: "Writing", important: true }],
      };

      const person2: PersonID = {
        name: "Bob Builder",
        birthdate: new Date("1988-02-02"),
      };
      const profile2: Profile = {
        age: 35,
        lastVisit: new Date("2024-02-02"),
        hobbies: [{ name: "Building", important: true }],
      };

      const person3: PersonID = {
        name: "Carol Singer",
        birthdate: new Date("1995-03-03"),
      };
      const profile3: Profile = {
        age: 28,
        lastVisit: new Date("2024-03-03"),
        hobbies: [{ name: "Singing", important: true }],
      };

      await personResourceClient.set(person1, profile1);
      await personResourceClient.set(person2, profile2);
      await personResourceClient.set(person3, profile3);

      // Request only person1 and person3
      const result = await personResourceClient.getMany([person1, person3]);

      expect(result).toHaveLength(2);
      expect(result).toContainEqual({ key: person1, value: profile1 });
      expect(result).toContainEqual({ key: person3, value: profile3 });
    });

    it("returns empty array for empty keys input", async () => {
      const result = await personResourceClient.getMany([]);
      expect(result).toEqual([]);
    });

    it("skips non-existent keys", async () => {
      const person1: PersonID = {
        name: "Existing Person",
        birthdate: new Date("1990-01-01"),
      };
      const profile1: Profile = {
        age: 33,
        lastVisit: new Date("2024-01-01"),
        hobbies: [],
      };
      await personResourceClient.set(person1, profile1);

      const nonExistent: PersonID = {
        name: "Ghost",
        birthdate: new Date("1900-01-01"),
      };

      const result = await personResourceClient.getMany([person1, nonExistent]);

      expect(result).toHaveLength(1);
      expect(result).toContainEqual({ key: person1, value: profile1 });
    });
  });
});
