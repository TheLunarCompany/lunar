import z from "zod/v4";
import { encodedOrThrow } from "../client/encode-error.js";
import {
  encryptedValueCodec,
  StringCodec,
  zodKeyCodec,
  zodMessageCodec,
  zodValueCodec,
} from "./codec.js";

const exampleSchema = z.object({
  name: z.string(),
  birthdate: z.coerce.date(),
});

describe("zodKeyCodec", () => {
  it("allows roundtrip", () => {
    const codec = zodKeyCodec(exampleSchema);
    const personId = { name: "Alice", birthdate: new Date("1990-01-01") };

    const encoded = encodedOrThrow({
      result: codec.encode(personId),
      subject: "person",
    });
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

      const encoded = encodedOrThrow({
        result: codec.encode(personId),
        subject: "person",
      });
      const decoded = codec.decode(encoded);

      if (decoded._kind !== "success") {
        throw new Error(`Decoding failed: ${decoded.error.message}`);
      }
      expect(decoded.value).toEqual(personId);
    });
  });
});

interface CodecCase {
  name: string;
  build: <T>(schema: z.ZodType<T>) => StringCodec<T>;
}

const codecs: CodecCase[] = [
  { name: "zodValueCodec", build: zodValueCodec },
  { name: "zodKeyCodec", build: zodKeyCodec },
  { name: "zodMessageCodec", build: zodMessageCodec },
  {
    name: "encryptedValueCodec",
    build: (schema) => encryptedValueCodec(schema, Buffer.alloc(32, 1)),
  },
];

describe.each(codecs)("$name encode", ({ build }) => {
  const nameSchema = z.object({ name: z.string().min(1) });

  it("fails on a value that breaks a rule its type cannot express", () => {
    const encoded = build(nameSchema).encode({ name: "" });

    if (encoded._kind !== "failure") throw new Error("expected a failure");
    expect(encoded.error.message).toBe("Value does not match its codec schema");
    expect(encoded.error.cause).toBeInstanceOf(z.ZodError);
  });

  it("fails on a value JSON cannot hold", () => {
    const encoded = build(z.object({ n: z.bigint() })).encode({ n: 1n });

    expect(encoded._kind).toBe("failure");
  });

  it("fails on a value with no JSON form, even when the schema allows it", () => {
    const codec = build(z.string().optional());

    expect(codec.encode("a")._kind).toBe("success");
    expect(codec.encode(undefined)._kind).toBe("failure");
  });

  it("fails when the schema itself throws", () => {
    const asyncSchema = z.string().refine(async () => true);

    expect(build(asyncSchema).encode("a")._kind).toBe("failure");
  });

  it.each([
    { thrown: "a string holding the value", make: (v: string): unknown => v },
    { thrown: "an object JSON cannot hold", make: (): unknown => ({ n: 1n }) },
  ])("fails without the value when a rule throws $thrown", ({ make }) => {
    const throwingSchema = z.string().refine((value) => {
      throw make(value);
    });

    const encoded = build(throwingSchema).encode("s3cr3t");

    if (encoded._kind !== "failure") throw new Error("expected a failure");
    expect(encoded.error.message).toBe("Codec threw a value that is no Error");
  });
});

describe("zodValueCodec encode", () => {
  it("drops fields the schema does not list", () => {
    const codec = zodValueCodec(z.object({ name: z.string() }));
    const withExtra = { name: "Alice", secret: "s3cr3t" };

    expect(codec.encode(withExtra)).toEqual({
      _kind: "success",
      value: '{"name":"Alice"}',
    });
  });
});

describe("encryptedValueCodec encode", () => {
  it("fails with a key of the wrong length", () => {
    const encodeWith = (key: Buffer) =>
      encryptedValueCodec(z.string(), key).encode("a")._kind;

    expect(encodeWith(Buffer.alloc(32, 1))).toBe("success");
    expect(encodeWith(Buffer.alloc(5))).toBe("failure");
  });
});
