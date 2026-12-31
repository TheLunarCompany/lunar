import { ManualClock } from "@aigw/core/time";
import { DeviceFlowOAuthProvider } from "./device-flow.js";
import {
  createDeviceFlowProvider,
  DeviceFlowVendor,
  startDeviceFlowVendor,
} from "./device-flow.stub.js";

describe("DeviceFlowOAuthProvider polling", () => {
  const vendors: DeviceFlowVendor[] = [];

  afterEach(async () => {
    await Promise.all(vendors.splice(0).map((vendor) => vendor.stop()));
  });

  async function startSignIn(
    props: {
      intervalSeconds?: number;
      expiresInSeconds?: number;
      tokenRequestTimeoutMs?: number;
    } = {},
  ): Promise<{
    vendor: DeviceFlowVendor;
    clock: ManualClock;
    provider: DeviceFlowOAuthProvider;
  }> {
    const vendor = await startDeviceFlowVendor(props);
    vendors.push(vendor);
    const clock = new ManualClock();
    const provider = createDeviceFlowProvider({
      serverName: "github",
      vendor,
      clock,
      tokenRequestTimeoutMs: props.tokenRequestTimeoutMs,
    });
    await provider.redirectToAuthorization();
    return { vendor, clock, provider };
  }

  it("reports complete from the poll that received the token", async () => {
    const { vendor, provider } = await startSignIn();
    vendor.answerWith("approved");

    expect(await provider.poll()).toBe("complete");
    expect((await provider.tokens())?.access_token).toBe("vendor-token");
  });

  it.each([
    { intervalSeconds: 7, expectedMs: 7000 },
    { intervalSeconds: undefined, expectedMs: 5000 },
  ])(
    "waits $expectedMs ms between requests when the vendor's interval is $intervalSeconds",
    async ({ intervalSeconds, expectedMs }) => {
      const { vendor, clock, provider } = await startSignIn({
        intervalSeconds,
      });
      await provider.poll();
      expect(provider.msUntilNextPoll()).toBe(expectedMs);

      clock.advanceBy(expectedMs - 1);
      expect(await provider.poll()).toBe("pending");
      expect(vendor.tokenRequests).toHaveLength(1);

      clock.advanceBy(1);
      await provider.poll();
      expect(vendor.tokenRequests).toHaveLength(2);
    },
  );

  it("adds 5 seconds for every slow_down, with no upper limit", async () => {
    const { vendor, clock, provider } = await startSignIn();
    vendor.answerWith("slow_down");

    for (const expectedMs of [10_000, 15_000, 20_000, 25_000]) {
      await provider.poll();
      expect(provider.msUntilNextPoll()).toBe(expectedMs);
      clock.advanceBy(expectedMs);
    }
    expect(vendor.tokenRequests).toHaveLength(4);
  });

  it("sends one request for concurrent polls", async () => {
    const { vendor, provider } = await startSignIn();

    await Promise.all([provider.poll(), provider.poll(), provider.poll()]);

    expect(vendor.tokenRequests).toHaveLength(1);
  });

  it("does not ask the vendor once the code expired", async () => {
    const { vendor, clock, provider } = await startSignIn({
      expiresInSeconds: 60,
    });
    expect(provider.isExpired()).toBe(false);
    clock.advanceBy(60_001);

    expect(provider.isExpired()).toBe(true);
    expect(await provider.poll()).toBe("expired");
    expect(vendor.tokenRequests).toHaveLength(0);
  });

  it("stays pending when the vendor never answers", async () => {
    const { vendor, provider } = await startSignIn({
      tokenRequestTimeoutMs: 50,
    });
    vendor.answerWith("no-answer");

    expect(await provider.poll()).toBe("pending");
    expect(vendor.tokenRequests).toHaveLength(1);
  });

  it("does not report a new sign-in complete because of an earlier one", async () => {
    const { vendor, provider } = await startSignIn();
    vendor.answerWith("approved");
    expect(await provider.poll()).toBe("complete");

    vendor.answerWith("authorization_pending");
    await provider.redirectToAuthorization();

    expect(await provider.poll()).toBe("pending");
    expect(vendor.tokenRequests.map((r) => r.deviceCode)).toEqual([
      "device-1",
      "device-2",
    ]);
  });
});
