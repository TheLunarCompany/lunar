import { noOpLogger } from "@aigw/core/logging";
import { Clock } from "@aigw/core/time";
import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import { OAuthTokenStoreI } from "../services/oauth-token-store.js";
import { DeviceFlowOAuthProvider } from "./device-flow.js";

type TokenAnswer =
  | "authorization_pending"
  | "slow_down"
  | "approved"
  | "no-answer";

export interface DeviceFlowVendor {
  baseUrl: string;
  tokenRequests: { deviceCode: string | null }[];
  answerWith(answer: TokenAnswer): void;
  // Holds token replies until the returned function is called.
  holdReplies(): () => void;
  stop(): Promise<void>;
}

// A vendor's device sign-in endpoints over real HTTP. Each device code request
// gets a new code: device-1, device-2, ...
export async function startDeviceFlowVendor(
  props: { intervalSeconds?: number; expiresInSeconds?: number } = {},
): Promise<DeviceFlowVendor> {
  const state: { answer: TokenAnswer; codes: number; held: Promise<void> } = {
    answer: "authorization_pending",
    codes: 0,
    held: Promise.resolve(),
  };
  const tokenRequests: { deviceCode: string | null }[] = [];

  const server = createServer(async (req, res) => {
    const body = new URLSearchParams(await text(req));
    const reply = (payload: unknown): void => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(payload));
    };
    if (req.url === "/device/code") {
      state.codes += 1;
      reply({
        device_code: `device-${state.codes}`,
        user_code: `USER-${state.codes}`,
        verification_uri: "https://vendor.example.com/device",
        expires_in: props.expiresInSeconds ?? 900,
        interval: props.intervalSeconds,
      });
      return;
    }
    tokenRequests.push({ deviceCode: body.get("device_code") });
    const { answer } = state;
    await state.held;
    if (answer === "no-answer") return;
    reply(
      answer === "approved"
        ? { access_token: "vendor-token", token_type: "bearer" }
        : { error: answer },
    );
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Vendor stub is not listening on a port");
  }

  return {
    baseUrl: `http://localhost:${address.port}`,
    tokenRequests,
    answerWith: (answer): void => {
      state.answer = answer;
    },
    holdReplies: (): (() => void) => {
      const releases: (() => void)[] = [];
      state.held = new Promise<void>((resolve) => releases.push(resolve));
      return (): void => releases.forEach((release) => release());
    },
    stop: async (): Promise<void> => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export function createDeviceFlowProvider(props: {
  serverName: string;
  vendor: DeviceFlowVendor;
  clock: Clock;
  tokenRequestTimeoutMs?: number;
}): DeviceFlowOAuthProvider {
  const { serverName, vendor, clock, tokenRequestTimeoutMs } = props;
  const tokenStore: OAuthTokenStoreI = {
    loadTokens: async () => undefined,
    saveTokens: async () => {},
    loadCodeVerifier: async () => undefined,
    saveCodeVerifier: async () => {},
    loadClientInfo: async () => undefined,
    saveClientInfo: async () => {},
    deleteAll: async () => {},
  };
  return new DeviceFlowOAuthProvider({
    serverName,
    clientId: "client",
    config: {
      authMethod: "device_flow",
      credentials: { clientId: { type: "literal", value: "client" } },
      scopes: [],
      endpoints: {
        deviceAuthorizationUrl: `${vendor.baseUrl}/device/code`,
        tokenUrl: `${vendor.baseUrl}/token`,
        userVerificationUrl: `${vendor.baseUrl}/device`,
      },
    },
    logger: noOpLogger,
    tokenStore,
    clock,
    tokenRequestTimeoutMs,
  });
}
