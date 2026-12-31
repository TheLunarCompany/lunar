import { decryptJson, encryptJson, makeError } from "@aigw/core/data";
import z from "zod/v4";

export type EncodeResult<Enc> =
  | { _kind: "success"; value: Enc }
  | { _kind: "failure"; error: Error };

export type DecodeResult<T> =
  | { _kind: "success"; value: T }
  | { _kind: "failure"; error: Error };

export interface Codec<Enc, Dec> {
  encode: (value: Dec) => EncodeResult<Enc>;
  decode: (encoded: Enc) => DecodeResult<Dec>;
}

export type StringCodec<T> = Codec<string, T>;

export function zodValueCodec<T>(schema: z.ZodType<T>): StringCodec<T> {
  return {
    encode: (value) => encodeChecked({ schema, value, toText: toJson }),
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
  const encode = (value: T): EncodeResult<string> =>
    encodeChecked({
      schema,
      value,
      toText: (v) => base64u.encodeString(toJson(v)),
    });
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
    encode: (value) => encodeChecked({ schema, value, toText: toJson }),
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
    encode: (value) =>
      encodeChecked({ schema, value, toText: (v) => encryptJson(v, key) }),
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

// Fails when the value breaks its schema (the issues are the cause) or can't be turned into text.
function encodeChecked<T>(params: {
  schema: z.ZodType<T>;
  value: T;
  toText: (checked: T) => string;
}): EncodeResult<string> {
  const { schema, value, toText } = params;
  try {
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      const error = new Error("Value does not match its codec schema", {
        cause: parsed.error,
      });
      return { _kind: "failure", error };
    }
    return { _kind: "success", value: toText(parsed.data) };
  } catch (e) {
    // Not makeError: it prints what was thrown, which can hold the value, and can itself throw.
    const error =
      e instanceof Error
        ? e
        : new Error("Codec threw a value that is no Error");
    return { _kind: "failure", error };
  }
}

// JSON.stringify is typed as string but returns undefined for a value with no JSON form.
function toJson(value: unknown): string {
  const json: string | undefined = JSON.stringify(value);
  if (json === undefined) throw new Error("Value has no JSON form");
  return json;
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
