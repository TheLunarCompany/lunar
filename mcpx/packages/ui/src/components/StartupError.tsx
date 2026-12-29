import type { ReactNode } from "react";

// Shown instead of the app when it must not start, for example when a
// multi-tenant MCPX UI cannot tell which tenant's services to call.
export function StartupError({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <div
      role="alert"
      className="flex min-h-screen flex-col items-center justify-center gap-2 bg-background p-6 text-center"
    >
      <h1 className="text-lg font-semibold text-foreground">{title}</h1>
      <p className="max-w-md text-sm text-muted-foreground">{children}</p>
    </div>
  );
}
