import { TenantId, tenantIdSchema } from "@aigw/core/tenancy";
import z from "zod/v4";
import { zodMessageCodec } from "./codec.js";
import { tenantEnvelopeCodec } from "./message.js";

const acme = tenantIdSchema.parse("01937f5e-0000-7000-8000-000000000a01");
const zenith = tenantIdSchema.parse("01937f5e-0000-7000-8000-000000000a02");

describe("tenantEnvelopeCodec encode", () => {
  const codec = tenantEnvelopeCodec(
    zodMessageCodec(z.object({ text: z.string().min(1) })),
  );

  it.each([acme, zenith])("wraps a message for tenant %s", (tenantId) => {
    expect(codec.encode({ tenantId, message: { text: "hello" } })).toEqual({
      _kind: "success",
      value: `{"tenantId":"${tenantId}","message":"{\\"text\\":\\"hello\\"}"}`,
    });
  });

  it("fails when the message breaks its schema", () => {
    const encoded = codec.encode({ tenantId: acme, message: { text: "" } });

    expect(encoded._kind).toBe("failure");
  });

  it("fails when the envelope breaks its schema", () => {
    const encoded = codec.encode({
      tenantId: "not-a-tenant" as TenantId,
      message: { text: "hello" },
    });

    expect(encoded._kind).toBe("failure");
  });
});
