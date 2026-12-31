import { describe, expect, it } from "@jest/globals";
import { DEFAULT_TENANT_ACCOUNT_ID, accountIdSchema } from "./account-id.js";

const ACME_ACCOUNT = "acme-1a2b3c";
const MAX_LENGTH = 255;

describe("accountIdSchema", () => {
  it.each([
    ["an account id", ACME_ACCOUNT],
    ["the default tenant's account id", DEFAULT_TENANT_ACCOUNT_ID],
    ["the longest account id", "a".repeat(MAX_LENGTH)],
  ])("keeps %s as it is", (_name, value) => {
    expect(accountIdSchema.safeParse(value).data).toBe(value);
  });

  it("lowercases an account id", () => {
    expect(accountIdSchema.safeParse(ACME_ACCOUNT.toUpperCase()).data).toBe(
      ACME_ACCOUNT,
    );
  });

  it.each([
    ["an empty string", ""],
    ["a longer one than the column holds", "a".repeat(MAX_LENGTH + 1)],
    ["undefined", undefined],
  ])("rejects %s", (_name, value) => {
    expect(accountIdSchema.safeParse(value).success).toBe(false);
  });
});

describe("DEFAULT_TENANT_ACCOUNT_ID", () => {
  it("is the same value in every install", () => {
    expect(DEFAULT_TENANT_ACCOUNT_ID).toBe("default");
  });
});
