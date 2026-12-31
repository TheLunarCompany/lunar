import z from "zod/v4";
import { zodKeyCodec, zodValueCodec } from "./codec.js";

const exampleSchema = z.object({
  name: z.string(),
  birthdate: z.coerce.date(),
});

describe("zodKeyCodec", () => {
  it("allows roundtrip", () => {
    const codec = zodKeyCodec(exampleSchema);
    const personId = { name: "Alice", birthdate: new Date("1990-01-01") };

    const encoded = codec.encode(personId);
    const decoded = codec.decode(encoded);

    if (decoded._kind !== "success") {
      throw new Error(`Decoding failed: ${decoded.error.message}`);
    }
    expect(decoded.value).toEqual(personId);
  });

  describe("zodValueCodec", () => {
    it("allows roundtrip", () => {
      const codec = zodKeyCodec(exampleSchema);
      const personId = { name: "Bob", birthdate: new Date("1992-02-02") };

      const encoded = codec.encode(personId);
      const decoded = codec.decode(encoded);

      if (decoded._kind !== "success") {
        throw new Error(`Decoding failed: ${decoded.error.message}`);
      }
      expect(decoded.value).toEqual(personId);
    });
  });
});

describe("zodValueCodec encode", () => {
  const nameSchema = z.object({ name: z.string().min(1) });

  it("throws on a value that breaks a rule its type cannot express", () => {
    const codec = zodValueCodec(nameSchema);

    expect(() => codec.encode({ name: "" })).toThrow(
      "Value does not match its codec schema",
    );
  });

  it("drops fields the schema does not list", () => {
    const codec = zodValueCodec(nameSchema);
    const withExtra = { name: "Alice", secret: "s3cr3t" };

    expect(JSON.parse(codec.encode(withExtra))).toEqual({ name: "Alice" });
  });
});
