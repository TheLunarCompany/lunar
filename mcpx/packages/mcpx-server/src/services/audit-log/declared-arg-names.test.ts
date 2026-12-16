import { describe, expect, it } from "@jest/globals";
import { declaredArgNames } from "./declared-arg-names.js";

describe("declaredArgNames", () => {
  it("keeps only declared keys", () => {
    expect(
      declaredArgNames({
        args: { channel: "x", "jane@acme.com": 1 },
        declared: ["channel", "text"],
      }),
    ).toEqual(["channel"]);
  });

  it("is empty without arguments", () => {
    expect(
      declaredArgNames({ args: undefined, declared: ["channel"] }),
    ).toEqual([]);
  });

  it("is empty when the capability declares none", () => {
    expect(declaredArgNames({ args: { channel: "x" }, declared: [] })).toEqual(
      [],
    );
  });
});
