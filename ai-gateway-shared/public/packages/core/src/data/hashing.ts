import { createHash } from "crypto";

/** SHA-256 of a string as is, in hex. For objects, use hashObject or hashStableObject. */
export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Recursively normalize objects and arrays to sorted structures for deterministic hashing.
 * This ensures that objects with the same content but different key/element order
 * produce the same hash.
 *
 * - Objects are converted to sorted arrays of [key, value] tuples
 * - Arrays are sorted by their JSON representation after normalization
 *
 * **IMPORTANT EDGE CASES:**
 * - Empty objects {} and empty arrays [] produce the SAME hash (both normalize to [])
 * - `undefined` values become `null` in JSON.stringify, so they hash identically
 * - Top-level `undefined` is not supported (use hashObject on objects/arrays/primitives only)
 */
export function normalizeForHashing(obj: unknown): unknown {
  if (obj === null || obj === undefined) {
    return obj;
  }

  if (Array.isArray(obj)) {
    return obj
      .map(normalizeForHashing)
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  }

  if (typeof obj === "object") {
    // Convert object to *sorted* array of [key, value] tuples
    return Object.entries(obj)
      .map(([key, value]): [string, unknown] => [
        key,
        normalizeForHashing(value),
      ])
      .sort(([keyA], [keyB]) => keyA.localeCompare(keyB));
  }

  return obj;
}

/**
 * Compute a SHA-256 hash of an object after normalizing it for deterministic hashing.
 */
export function hashObject(obj: unknown): string {
  const normalized = normalizeForHashing(obj);
  const jsonString = JSON.stringify(normalized);
  return sha256Hex(jsonString);
}

/**
 * Deterministic stringify that preserves array order while sorting object keys.
 * `undefined` is normalized to `null` for parity with JSON.stringify behavior in objects/arrays.
 */
export function stableStringify(value: unknown): string {
  if (value === undefined) {
    return "null";
  }
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const fields = new Map<string, unknown>(Object.entries(value));
  const entries = [...fields.keys()]
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(fields.get(key))}`);
  return `{${entries.join(",")}}`;
}

/**
 * Compute SHA-256 using stableStringify() so object key order is ignored
 * while array order remains significant.
 */
export function hashStableObject(obj: unknown): string {
  return sha256Hex(stableStringify(obj));
}
