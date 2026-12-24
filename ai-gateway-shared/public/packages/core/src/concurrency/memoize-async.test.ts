import { describe, it, expect } from "@jest/globals";
import { memoizeAsync } from "./memoize-async.js";

describe("memoizeAsync", () => {
  it("runs once per key", async () => {
    const calls: string[] = [];
    const upper = memoizeAsync(async (key: string) => {
      calls.push(key);
      return key.toUpperCase();
    });

    expect(await upper("a")).toBe("A");
    expect(await upper("a")).toBe("A");
    expect(await upper("b")).toBe("B");
    expect(calls).toEqual(["a", "b"]);
  });

  it("shares one run between 100 calls that overlap", async () => {
    const calls: string[] = [];
    const upper = memoizeAsync(async (key: string) => {
      calls.push(key);
      await Promise.resolve();
      return key.toUpperCase();
    });

    const results = await Promise.all(
      Array.from({ length: 100 }, () => upper("a")),
    );

    expect(results).toEqual(Array.from({ length: 100 }, () => "A"));
    expect(calls).toEqual(["a"]);
  });

  it("never reaches a failure that would come after a good run", async () => {
    const outcomes = [
      (): Promise<string> => Promise.resolve("ok"),
      (): Promise<string> => Promise.reject(new Error("db down")),
    ];
    const read = memoizeAsync((_key: string) => {
      const next = outcomes.shift();
      return next ? next() : Promise.reject(new Error("one call too many"));
    });

    expect(await read("a")).toBe("ok");
    expect(await read("a")).toBe("ok");
    expect(outcomes).toHaveLength(1);
  });

  it("tries again after a failed run", async () => {
    const outcomes = [
      (): Promise<string> => Promise.reject(new Error("db down")),
      (): Promise<string> => Promise.resolve("ok"),
    ];
    const read = memoizeAsync((_key: string) => {
      const next = outcomes.shift();
      return next ? next() : Promise.reject(new Error("one call too many"));
    });

    await expect(read("a")).rejects.toThrow("db down");
    expect(await read("a")).toBe("ok");
    expect(await read("a")).toBe("ok");
  });
});
