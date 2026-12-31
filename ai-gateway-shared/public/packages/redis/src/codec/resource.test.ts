import z from "zod/v4";
import { encodedOrThrow } from "../client/encode-error.js";
import { zodKeyCodec, zodValueCodec } from "./codec.js";
import { Resource } from "./resource.js";
import { Keyspace } from "./keyspace.js";

describe("Resource", () => {
  describe("key encoding/decoding roundtrip", () => {
    it("allows encoding and decoding keys correctly", () => {
      const keySchema = z.object({
        name: z.string(),
        id: z.number(),
      });
      const valueSchema = z.object({ data: z.string() });

      const resource = new Resource({
        name: "person",
        scope: "installWide",
        keyCodec: zodKeyCodec(keySchema),
        valueCodec: zodValueCodec(valueSchema),
      });

      const originalKey = { name: "Alice", id: 42 };
      const encoded = encodedOrThrow({
        result: resource.at(Keyspace.installWide()).encodeItemKey(originalKey),
        subject: "key",
      });
      const decoded = resource
        .at(Keyspace.installWide())
        .decodeItemKey(encoded);

      expect(decoded._kind).toBe("success");
      if (decoded._kind === "success") {
        expect(decoded.value).toEqual(originalKey);
      }
    });
  });
});
