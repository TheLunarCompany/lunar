import type { RuntimeConfigLoad } from "@/config/runtime-config";
import { StartupError } from "./StartupError";

export function RefusedConfig({
  refused,
}: {
  refused: Exclude<RuntimeConfigLoad, { kind: "ok" }>;
}) {
  if (refused.kind === "unknown-page-host") {
    return (
      <StartupError title="This address is not an MCPX address">
        {refused.host} does not name a tenant of this install. Open MCPX from
        your tenant&apos;s own address.
      </StartupError>
    );
  }
  return (
    <StartupError title="MCPX is not set up correctly">
      This install&apos;s settings are invalid, so MCPX cannot tell which
      services to call. Ask your administrator to check MULTI_TENANCY and
      MULTI_TENANCY_HOST_TEMPLATES.
    </StartupError>
  );
}
