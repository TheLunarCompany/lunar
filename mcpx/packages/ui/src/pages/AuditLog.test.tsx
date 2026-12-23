import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { MemoryRouter } from "react-router-dom";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { TooltipProvider } from "@/components/ui/tooltip";

import AuditLog from "./AuditLog";

const server = setupServer();

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <TooltipProvider>
          <AuditLog />
        </TooltipProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return queryClient;
}

describe("AuditLog", () => {
  beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
  afterEach(() => server.resetHandlers());
  afterAll(() => server.close());

  it("shows events when the audit log loads", async () => {
    server.use(
      http.get("*/audit-logs", () =>
        HttpResponse.json({
          events: [
            {
              eventType: "target_server_added",
              timestamp: "2026-12-09T10:00:00.000Z",
              payload: { name: "slack" },
            },
          ],
        }),
      ),
    );

    renderPage();

    expect(await screen.findByText("slack")).toBeInTheDocument();
  });

  it("keeps loaded events when a refresh fails", async () => {
    let requests = 0;
    server.use(
      http.get("*/audit-logs", () => {
        requests += 1;
        if (requests > 1) {
          return HttpResponse.json(
            { message: "Internal server error" },
            { status: 500 },
          );
        }
        return HttpResponse.json({
          events: [
            {
              eventType: "target_server_added",
              timestamp: "2026-12-09T10:00:00.000Z",
              payload: { name: "slack" },
            },
          ],
        });
      }),
    );

    const queryClient = renderPage();
    expect(await screen.findByText("slack")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /refresh/i }));
    // The hook retries once, a second after the first failure.
    await waitFor(
      () =>
        expect(queryClient.getQueryCache().getAll()[0]?.state.status).toBe(
          "error",
        ),
      { timeout: 3000 },
    );

    expect(
      await screen.findByText(
        "Couldn't refresh audit events. Showing the last loaded results.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("slack")).toBeInTheDocument();
  });

  it("shows an error when the audit log can't load", async () => {
    server.use(
      http.get("*/audit-logs", () =>
        HttpResponse.json(
          { message: "Internal server error" },
          { status: 500 },
        ),
      ),
    );

    renderPage();

    expect(
      await screen.findByText(
        "Couldn't load audit events. Try Refresh.",
        {},
        { timeout: 3000 },
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("No audit events match the current filter."),
    ).toBeNull();
  });
});
