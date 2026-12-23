import { useAuth } from "@/contexts/useAuth";
import { useMcpxPolling } from "@/hooks/useMcpxPolling";

export function ConnectionManager({ enabled = true }: { enabled?: boolean }) {
  const { loginRequired, isAuthenticated } = useAuth();

  // Unmounting the poller is how polling stops.
  if (!enabled || (loginRequired && !isAuthenticated)) return null;

  return <McpxPoller />;
}

function McpxPoller() {
  useMcpxPolling();
  return null;
}
