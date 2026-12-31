import z from "zod/v4";
import { encodedOrThrow } from "./encode-error.js";
import { zodKeyCodec, zodValueCodec } from "../codec/codec.js";
import { Resource } from "../codec/resource.js";
import { Keyspace } from "../codec/keyspace.js";

describe("ResourceRedisClient index key", () => {
  describe("Redis Cluster hash slot compatibility", () => {
    it("ensures item keys and index key share the same hash tag", () => {
      const keySchema = z.object({ userId: z.string() });
      const valueSchema = z.object({ data: z.string() });

      const resource = new Resource({
        name: "test-resource",
        scope: "installWide",
        keyCodec: zodKeyCodec(keySchema),
        valueCodec: zodValueCodec(valueSchema),
      });

      const itemKey1 = encodedOrThrow({
        result: resource
          .at(Keyspace.installWide())
          .encodeItemKey({ userId: "user-123" }),
        subject: "key",
      });
      const itemKey2 = encodedOrThrow({
        result: resource
          .at(Keyspace.installWide())
          .encodeItemKey({ userId: "user-456" }),
        subject: "key",
      });
      const indexKey = resource.at(Keyspace.installWide()).indexKey;

      // All keys should start with the same hash tag: {test-resource}
      expect(itemKey1).toMatch(/^\{test-resource\}::/);
      expect(itemKey2).toMatch(/^\{test-resource\}::/);
      expect(indexKey).toMatch(/^\{test-resource\}::/);

      // Extract hash tags (content between { and })
      const extractHashTag = (key: string) => key.match(/^\{([^}]+)\}/)?.[1];

      const hashTag1 = extractHashTag(itemKey1);
      const hashTag2 = extractHashTag(itemKey2);
      const hashTagIdx = extractHashTag(indexKey);

      // All hash tags must be identical for Redis Cluster slot compatibility
      expect(hashTag1).toBe("test-resource");
      expect(hashTag2).toBe("test-resource");
      expect(hashTagIdx).toBe("test-resource");
      expect(hashTag1).toBe(hashTagIdx); // Critical: same slot

      // Ensure there's only ONE hash tag in each key (no multiple {})
      const countHashTags = (key: string) =>
        (key.match(/\{[^}]+\}/g) || []).length;
      expect(countHashTags(itemKey1)).toBe(1);
      expect(countHashTags(itemKey2)).toBe(1);
      expect(countHashTags(indexKey)).toBe(1);
    });
  });
});
