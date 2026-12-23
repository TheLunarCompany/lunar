import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import type { ReactNode } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { useGetAuditLogs } from "./audit-log";

const server = setupServer();

describe("useGetAuditLogs", () => {
  beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
  afterEach(() => server.resetHandlers());
  afterAll(() => server.close());

  it("retries a failed read once before showing the error", async () => {
    let requests = 0;
    server.use(
      http.get("*/audit-logs", () => {
        requests += 1;
        return HttpResponse.json(
          { message: "Internal server error" },
          { status: 500 },
        );
      }),
    );
    // App defaults, so only the hook's own retry setting applies.
    const queryClient = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    const { result } = renderHook(() => useGetAuditLogs(), { wrapper });

    await waitFor(() => expect(result.current.isError).toBe(true), {
      timeout: 5000,
    });
    expect(requests).toBe(2);
    queryClient.clear();
  });
});
