import type { SystemState } from "@mcpx/shared-model";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { IDENTITY_QUERY_KEY } from "@/data/identity";
import { apiClient, isHubNotConnectedError } from "@/lib/api";
import { onApiWrite } from "@/lib/api-writes";
import { type McpxSnapshot, useMcpxStore } from "@/store/mcpx";

const POLL_INTERVAL_MS = 5000;
const RETRY_DELAY_MS = 1000;

export const MCPX_SNAPSHOT_QUERY_KEY = ["mcpx-snapshot"] as const;

export type PollClient = Pick<
  typeof apiClient,
  | "getSystemState"
  | "checkServerSignIn"
  | "checkTokenExpiry"
  | "getAppConfig"
  | "getIdentity"
>;

// MCPX checks a sign-in only when asked. Not awaited: a later poll shows the
// result, and a failed check is retried by the next poll.
function checkPendingSignIns(params: {
  client: PollClient;
  systemState: SystemState;
}): void {
  const { client, systemState } = params;
  for (const server of systemState.targetServers) {
    if (server.state.type !== "pending-auth") continue;
    client.checkServerSignIn(server.name).catch((error: unknown) => {
      console.warn(`Sign-in check failed for ${server.name}`, error);
    });
  }
}

// Same as above: MCPX has no timer, so an expired server shows on a later poll.
function checkTokenExpiry(client: PollClient): void {
  client.checkTokenExpiry().catch((error: unknown) => {
    console.warn("Token expiry check failed", error);
  });
}

// Feeds the MCPX store and the identity cache. Polling pauses in a hidden tab and
// for an idle user, so a forgotten tab does not keep the instance awake.
export function useMcpxPolling(client: PollClient = apiClient): void {
  const queryClient = useQueryClient();
  const applySnapshot = useMcpxStore((s) => s.applySnapshot);
  const applyPollError = useMcpxStore((s) => s.applyPollError);
  const reset = useMcpxStore((s) => s.reset);

  const { status, data, error } = useQuery<McpxSnapshot>({
    queryKey: MCPX_SNAPSHOT_QUERY_KEY,
    queryFn: async () => {
      const [systemState, appConfig] = await Promise.all([
        client.getSystemState(),
        client.getAppConfig(),
      ]);
      checkPendingSignIns({ client, systemState });
      checkTokenExpiry(client);
      return { systemState, appConfig };
    },
    refetchInterval: POLL_INTERVAL_MS,
    networkMode: "always",
    gcTime: 0,
    retryDelay: RETRY_DELAY_MS,
    retry: (count, error) => !isHubNotConnectedError(error) && count < 1,
  });

  useQuery({
    queryKey: IDENTITY_QUERY_KEY,
    queryFn: () => client.getIdentity(),
    refetchInterval: POLL_INTERVAL_MS,
    networkMode: "always",
    retry: false,
  });

  useEffect(() => {
    if (status === "success") applySnapshot(data);
    if (status === "error") applyPollError(error);
  }, [status, data, error, applySnapshot, applyPollError]);

  // Invalidating also drops a poll already in flight, which may predate the write.
  useEffect(
    () =>
      onApiWrite(() => {
        void queryClient.invalidateQueries({
          queryKey: MCPX_SNAPSHOT_QUERY_KEY,
        });
        void queryClient.invalidateQueries({ queryKey: IDENTITY_QUERY_KEY });
      }),
    [queryClient],
  );

  useEffect(() => reset, [reset]);
}
