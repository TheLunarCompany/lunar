import { tenantIdSchema } from "@aigw/core/tenancy";
import { Keyspace } from "./keyspace.js";

const acme = tenantIdSchema.parse("01937f5e-0000-7000-8000-000000000a01");

describe("Keyspace", () => {
  describe("hashTag", () => {
    it("tags an install-wide key with the name alone", () => {
      expect(Keyspace.installWide().hashTag("notes")).toBe("{notes}");
    });

    it("tags a tenant key with the tenant before the name", () => {
      expect(Keyspace.tenant(acme).hashTag("notes")).toBe(`{${acme}:notes}`);
    });
  });
});
