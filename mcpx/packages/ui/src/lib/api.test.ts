import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAdminWebserverURL } from "@/config/api-config";
import { ApiError, apiClient, finishObo } from "./api";
import { onApiWrite } from "./api-writes";

vi.mock("@/config/api-config", () => ({
  getAdminWebserverURL: vi.fn(),
  getMcpxServerURL: vi.fn(() => "https://mcpx.example"),
}));

describe("skill enablement API", () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("gets and validates enabled skills", async () => {
    const enabled = [
      {
        subject: { kind: "consumerTag" as const, value: "reviewers" },
        skillIds: ["0190a000-0000-7000-8000-000000000001"],
      },
    ];
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ enabled }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    await expect(apiClient.getEnabledSkills()).resolves.toEqual(enabled);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://mcpx.example/skills/enabled",
      { credentials: "include" },
    );
  });

  it("rejects an invalid enabled skills response", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ enabled: [{ subject: {} }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    await expect(apiClient.getEnabledSkills()).rejects.toMatchObject({
      name: "ZodError",
    });
  });

  it("encodes every enablement path segment and accepts an empty PUT response", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));

    await expect(
      apiClient.enableSkill("skill/id?", {
        kind: "clientName",
        value: "agent/name?#",
      }),
    ).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledWith(
      "https://mcpx.example/skills/skill%2Fid%3F/enabled/clientName/agent%2Fname%3F%23",
      { method: "PUT", credentials: "include" },
    );
  });

  it("encodes every enablement path segment and accepts an empty DELETE response", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));

    await expect(
      apiClient.disableSkill("skill/id?", {
        kind: "consumerTag",
        value: "team/name?#",
      }),
    ).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledWith(
      "https://mcpx.example/skills/skill%2Fid%3F/enabled/consumerTag/team%2Fname%3F%23",
      { method: "DELETE", credentials: "include" },
    );
  });

  it("throws ApiError with the server message and status for non-2xx writes", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ message: "Skill enablement denied" }), {
        status: 403,
        statusText: "Forbidden",
        headers: { "Content-Type": "application/json" },
      }),
    );

    const error = await apiClient
      .enableSkill("skill-id", { kind: "consumerTag", value: "reviewers" })
      .catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      message: "Skill enablement denied",
      status: 403,
    });
  });
});

function createFetchFake() {
  const calls: { url: string; init: RequestInit }[] = [];
  const responses: Response[] = [];
  const fetchFake: typeof fetch = async (input, init = {}) => {
    calls.push({ url: String(input), init });
    const response = responses.shift();
    if (!response) throw new Error("No response queued");
    return response;
  };
  return { calls, responses, fetch: fetchFake };
}

function jsonResponse(params: { body: unknown; status?: number }): Response {
  return new Response(JSON.stringify(params.body), {
    status: params.status ?? 200,
    headers: { "Content-Type": "application/json" },
  });
}

describe("polled reads and write notifications", () => {
  const originalFetch = globalThis.fetch;
  let fake: ReturnType<typeof createFetchFake>;
  let writes: number;
  let unsubscribe: () => void;

  const ok = () => jsonResponse({ body: { message: "ok" } });

  beforeEach(() => {
    fake = createFetchFake();
    globalThis.fetch = fake.fetch;
    writes = 0;
    unsubscribe = onApiWrite(() => {
      writes += 1;
    });
  });

  afterEach(() => {
    unsubscribe();
    globalThis.fetch = originalFetch;
  });

  it.each([
    ["getSystemState", "/system-state", {}],
    ["getAppConfig", "/app-config", {}],
    ["getIdentity", "/identity", { identity: { mode: "personal" } }],
  ] as const)("%s revalidates with the server", async (read, path, body) => {
    fake.responses.push(jsonResponse({ body }));

    await apiClient[read]();

    const [{ url, init }] = fake.calls;
    expect(url.endsWith(path)).toBe(true);
    expect(init.cache).toBe("no-cache");
    expect(init.credentials).toBe("include");
    expect(new Headers(init.headers).has("If-None-Match")).toBe(false);
  });

  it("reports a successful write once", async () => {
    fake.responses.push(ok());

    await apiClient.activateTargetServer("a");

    expect(writes).toBe(1);
  });

  it("reports a successful delete once", async () => {
    fake.responses.push(ok());

    await apiClient.deleteTargetServer("a");

    expect(writes).toBe(1);
  });

  it("reports a delete answered with 404, but no other 404", async () => {
    const notFound = () =>
      jsonResponse({ body: { message: "not found" }, status: 404 });
    fake.responses.push(notFound(), notFound());

    await apiClient.deleteTargetServer("a");
    expect(writes).toBe(1);

    await expect(apiClient.activateTargetServer("a")).rejects.toMatchObject({
      status: 404,
    });
    expect(writes).toBe(1);
  });

  it("does not report a failed write or a read", async () => {
    fake.responses.push(
      ok(),
      jsonResponse({ body: { message: "boom" }, status: 500 }),
      jsonResponse({ body: {} }),
    );

    await apiClient.activateTargetServer("a");
    expect(writes).toBe(1);

    await expect(apiClient.activateTargetServer("a")).rejects.toMatchObject({
      status: 500,
      responseData: { message: "boom" },
    });
    await apiClient.getSystemState();
    expect(writes).toBe(1);
  });

  it("reports a finished OBO edit once, and not a failed one", async () => {
    vi.mocked(getAdminWebserverURL).mockReturnValue("https://admin.example");
    fake.responses.push(
      new Response(null, { status: 204 }),
      jsonResponse({ body: { message: "boom" }, status: 500 }),
    );

    await finishObo();
    expect(fake.calls[0].url).toBe("https://admin.example/obo");
    expect(writes).toBe(1);

    await expect(finishObo()).rejects.toMatchObject({ status: 500 });
    expect(fake.calls).toHaveLength(2);
    expect(writes).toBe(1);
  });

  it("stops reporting after unsubscribe", async () => {
    fake.responses.push(ok(), ok());

    await apiClient.activateTargetServer("a");
    expect(writes).toBe(1);

    unsubscribe();
    await apiClient.activateTargetServer("a");
    expect(writes).toBe(1);
  });
});

describe("sign-in and token expiry checks", () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  // A write notification refetches the state, and each refetch checks again.
  it("asks MCPX to check the server without reporting a write", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    let writes = 0;
    const stop = onApiWrite(() => {
      writes += 1;
    });

    await apiClient.checkServerSignIn("my server");
    stop();

    expect(fetchMock).toHaveBeenCalledWith(
      "https://mcpx.example/auth/check/my%20server",
      { method: "POST", credentials: "include" },
    );
    expect(writes).toBe(0);
  });

  it("asks MCPX to check token expiry without reporting a write", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    let writes = 0;
    const stop = onApiWrite(() => {
      writes += 1;
    });

    await apiClient.checkTokenExpiry();
    stop();

    expect(fetchMock).toHaveBeenCalledWith(
      "https://mcpx.example/auth/check-expiry",
      { method: "POST", credentials: "include" },
    );
    expect(writes).toBe(0);
  });
});
