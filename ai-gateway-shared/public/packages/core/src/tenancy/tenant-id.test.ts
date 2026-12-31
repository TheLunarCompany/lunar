import { describe, expect, it } from "@jest/globals";
import { DEFAULT_TENANT_ID, isTenantId, tenantIdSchema } from "./tenant-id.js";

const V7_ID = "0198a5c2-7b3e-7c1a-9d4f-2e6b8a1c3d5f";

describe("isTenantId", () => {
  it("accepts a UUIDv7", () => {
    expect(isTenantId(V7_ID)).toBe(true);
  });

  it("accepts an uppercase UUIDv7", () => {
    expect(isTenantId(V7_ID.toUpperCase())).toBe(true);
  });

  it.each([
    ["a v4 UUID", "3b241101-e2bb-4255-8caf-4136c566a962"],
    ["the nil UUID", "00000000-0000-0000-0000-000000000000"],
    ["a plain string", "acme"],
    ["an empty string", ""],
    ["a non-string", 42],
    ["undefined", undefined],
  ])("rejects %s", (_name, value) => {
    expect(isTenantId(value)).toBe(false);
  });
});

describe("tenantIdSchema", () => {
  it("parses a UUIDv7 and rejects anything else", () => {
    expect(tenantIdSchema.safeParse(V7_ID).success).toBe(true);
    expect(tenantIdSchema.safeParse("acme").success).toBe(false);
  });
});

describe("DEFAULT_TENANT_ID", () => {
  it("is a valid tenant id", () => {
    expect(isTenantId(DEFAULT_TENANT_ID)).toBe(true);
  });

  it("is the same value in every install", () => {
    expect(DEFAULT_TENANT_ID).toBe("00000000-0000-7000-8000-000000000001");
  });
});
