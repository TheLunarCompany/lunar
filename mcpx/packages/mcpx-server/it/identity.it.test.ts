import { wrapInEnvelope } from "@mcpx/webapp-protocol/messages";
import { getTestHarness, MCPX_BASE_URL, TestHarness } from "./utils.js";

describe("GET /identity when ENABLE_STRICT_PERMISSIONS=true ", () => {
  let harness: TestHarness;

  beforeAll(async () => {
    harness = getTestHarness({ targetServers: [] });
    await harness.initialize();
  });

  afterAll(async () => {
    await harness.shutdown();
  });

  it("should return identity for admin user", async () => {
    harness.emitIdentity({ entityType: "user", role: "admin" });

    const response = await fetch(`${MCPX_BASE_URL}/identity`);
    expect(response.status).toBe(200);

    const body = await response.json();
    expect(body.identity).toEqual({
      mode: "enterprise",
      entity: { entityType: "user", role: "admin" },
    });
  });

  it("should return identity for member user", async () => {
    harness.emitIdentity({ entityType: "user", role: "member" });

    const response = await fetch(`${MCPX_BASE_URL}/identity`);
    expect(response.status).toBe(200);

    const body = await response.json();
    expect(body.identity).toEqual({
      mode: "enterprise",
      entity: { entityType: "user", role: "member" },
    });
  });

  it("should return identity for space", async () => {
    harness.emitIdentity({ entityType: "space" });

    const response = await fetch(`${MCPX_BASE_URL}/identity`);
    expect(response.status).toBe(200);

    const body = await response.json();
    expect(body.identity).toEqual({
      mode: "enterprise",
      entity: { entityType: "space" },
    });
  });

  it("should refuse an identity with no tenant and keep the one it has", async () => {
    harness.emitIdentity({ entityType: "user", role: "admin" });

    const acks = await harness.mockHubServer.emitWithAck(
      "set-identity",
      wrapInEnvelope({ payload: { entityType: "user", role: "member" } }),
    );

    expect(acks).toEqual([{ ok: false }]);
    const response = await fetch(`${MCPX_BASE_URL}/identity`);
    const body = await response.json();
    expect(body.identity).toEqual({
      mode: "enterprise",
      entity: { entityType: "user", role: "admin" },
    });
  });
});
