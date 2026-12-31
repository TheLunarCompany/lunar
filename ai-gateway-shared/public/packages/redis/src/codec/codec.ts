import { decryptJson, encryptJson, makeError } from "@aigw/core/data";
import z from "zod/v4";

export type DecodeResult<T> =
  | { _kind: "success"; value: T }
  | { _kind: "failure"; error: Error };

export interface Codec<Enc, Dec> {
  encode: (value: Dec) => Enc;
  decode: (encoded: Enc) => DecodeResult<Dec>;
}

export type StringCodec<T> = Codec<string, T>;

export function zodValueCodec<T>(schema: z.ZodType<T>): StringCodec<T> {
  return {
    encode: (value: T) => JSON.stringify(checked(schema, value)),
    decode: (encoded: string): DecodeResult<T> => {
      try {
        const parsed: unknown = JSON.parse(encoded);
        const result = schema.safeParse(parsed);
        return result.success
          ? { _kind: "success", value: result.data }
          : { _kind: "failure", error: result.error };
      } catch (e) {
        const error = makeError(e);
        return { _kind: "failure", error };
      }
    },
  };
}

export function zodKeyCodec<T>(schema: z.ZodType<T>): StringCodec<T> {
  const encode = (value: T): string => {
    const v = checked(schema, value);
    return base64u.encodeString(JSON.stringify(v));
  };
  const decode = (raw: string): DecodeResult<T> => {
    try {
      const json = base64u.decodeToString(raw);
      const v = schema.safeParse(JSON.parse(json));
      return v.success
        ? { _kind: "success", value: v.data }
        : { _kind: "failure", error: v.error };
    } catch (e) {
      const error = makeError(e);
      return { _kind: "failure", error };
    }
  };

  return { encode, decode };
}

export function zodMessageCodec<T>(schema: z.ZodType<T>): StringCodec<T> {
  return {
    encode: (value: T) => JSON.stringify(checked(schema, value)),
    decode: (encoded: string): DecodeResult<T> => {
      const parsed = schema.safeParse(JSON.parse(encoded));
      return parsed.success
        ? { _kind: "success", value: parsed.data }
        : { _kind: "failure", error: parsed.error };
    },
  };
}

export function encryptedValueCodec<T>(
  schema: z.ZodType<T>,
  key: Buffer,
): StringCodec<T> {
  return {
    encode: (value: T) => encryptJson(checked(schema, value), key),
    decode: (encoded: string): DecodeResult<T> => {
      try {
        const decrypted = decryptJson(encoded, key);
        const parsed = schema.safeParse(decrypted);
        return parsed.success
          ? { _kind: "success", value: parsed.data }
          : { _kind: "failure", error: parsed.error };
      } catch (e) {
        return { _kind: "failure", error: makeError(e) };
      }
    },
  };
}

// A value that breaks its own codec's schema is a bug at the caller; the issues ride along as the cause.
function checked<T>(schema: z.ZodType<T>, value: T): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new Error("Value does not match its codec schema", {
      cause: parsed.error,
    });
  }
  return parsed.data;
}

const base64u = {
  encodeString(s: string): string {
    return Buffer.from(s, "utf8").toString("base64url"); // URL-safe, no padding
  },
  decodeToString(s: string): string {
    return Buffer.from(s, "base64url").toString("utf8");
  },
  encodeBytes(bytes: Uint8Array): string {
    return Buffer.from(bytes).toString("base64url");
  },
  decodeToBytes(s: string): Uint8Array {
    return new Uint8Array(Buffer.from(s, "base64url"));
  },
};
