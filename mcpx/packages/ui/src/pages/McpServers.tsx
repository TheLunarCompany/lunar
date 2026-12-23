import { McpServersSection } from "@/components/mcp-servers/McpServersSection";
import { useMcpxStore } from "@/store";

export default function McpServers() {
  const servers = useMcpxStore((s) => s.systemState?.targetServers ?? []);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-mcpx-surface p-6">
      <McpServersSection servers={servers} />
    </div>
  );
}
