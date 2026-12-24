import { request } from "node:http";
import { getTestHarness, MCPX_BASE_URL } from "./utils.js";

interface GetResult {
  status: number;
  etag?: string;
  body: string;
}

// node:http, since fetch adds Cache-Control: no-cache to a conditional request and never gets a 304
function get(params: { path: string; etag?: string }): Promise<GetResult> {
  const { path, etag } = params;
  return new Promise((resolve, reject) => {
    const req = request(
      `${MCPX_BASE_URL}${path}`,
      { headers: etag ? { "if-none-match": etag } : {} },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("error", reject);
        res.on("end", () =>
          resolve({ status: res.statusCode!, etag: res.headers.etag, body }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("conditional GETs on the endpoints the UI polls", () => {
  const harness = getTestHarness({ targetServers: [] });

  beforeAll(async () => {
    await harness.initialize();
  });

  afterAll(async () => {
    await harness.shutdown();
  });

  it.each(["/system-state", "/app-config", "/identity"])(
    "%s answers 304 when unchanged",
    async (path) => {
      const first = await get({ path });
      expect(first.status).toBe(200);
      expect(first.etag).toBeDefined();
      expect((await get({ path, etag: first.etag })).status).toBe(304);
    },
  );

  it("system-state answers 200 while a call is active", async () => {
    const idle = await get({ path: "/system-state" });
    let finish: () => void = () => {};
    const call = harness.services.systemStateTracker.trackActiveCall(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    try {
      const busy = await get({ path: "/system-state", etag: idle.etag });
      expect(busy.status).toBe(200);
      expect(JSON.parse(busy.body).activeCallCount).toBe(1);
    } finally {
      finish();
      await call;
    }
  });

  it("identity answers 200 after the hub changes it", async () => {
    const before = await get({ path: "/identity" });
    expect(JSON.parse(before.body).identity.entity?.role).not.toBe("admin");

    harness.emitIdentity({ entityType: "user", role: "admin" });

    let after = await get({ path: "/identity", etag: before.etag });
    for (let attempt = 0; after.status === 304 && attempt < 100; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      after = await get({ path: "/identity", etag: before.etag });
    }
    expect(after.status).toBe(200);
    expect(JSON.parse(after.body).identity.entity.role).toBe("admin");
  });
});
