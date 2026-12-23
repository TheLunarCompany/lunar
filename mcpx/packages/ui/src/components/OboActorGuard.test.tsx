import { cleanup, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Identity } from "@mcpx/shared-model";
import { useIdentity } from "@/data/identity";
import { OboActorGuard } from "./OboActorGuard";

vi.mock("@/data/identity", () => ({ useIdentity: vi.fn() }));

type IdentityResult = ReturnType<typeof useIdentity>;

function spaceIdentity(edited: boolean): IdentityResult {
  return {
    data: {
      identity: {
        mode: "enterprise",
        entity: {
          entityType: "space",
          editedBy: edited ? { adminDisplayName: "Admin A" } : undefined,
        },
      },
    },
  } as IdentityResult;
}

function userIdentity(editingElsewhere: boolean): IdentityResult {
  return {
    data: {
      identity: {
        mode: "enterprise",
        entity: {
          entityType: "user",
          role: "admin",
          editingOnBehalfOf: editingElsewhere
            ? { spaceName: "Some Space" }
            : undefined,
        },
      },
    },
  } as IdentityResult;
}

describe("OboActorGuard", () => {
  beforeEach(() => {
    vi.mocked(useIdentity).mockReset();
    sessionStorage.clear();
  });

  it("renders nothing and clears the reload flag for a valid space", () => {
    sessionStorage.setItem("obo-actor-guard-reloaded", "1");
    vi.mocked(useIdentity).mockReturnValue(spaceIdentity(true));
    const reload = vi.fn();
    const { container } = render(
      <OboActorGuard firstMcpxRef={createRef()} reload={reload} />,
    );
    expect(container).toBeEmptyDOMElement();
    expect(reload).not.toHaveBeenCalled();
    expect(sessionStorage.getItem("obo-actor-guard-reloaded")).toBeNull();
  });

  it("does nothing while identity is still loading (keeps the reload flag)", () => {
    sessionStorage.setItem("obo-actor-guard-reloaded", "1");
    vi.mocked(useIdentity).mockReturnValue({
      data: undefined,
    } as IdentityResult);
    const reload = vi.fn();
    const { container } = render(
      <OboActorGuard firstMcpxRef={createRef()} reload={reload} />,
    );
    expect(container).toBeEmptyDOMElement();
    expect(reload).not.toHaveBeenCalled();
    expect(sessionStorage.getItem("obo-actor-guard-reloaded")).toBe("1");
  });

  it("shows the overlay, then auto-reloads, the first time a space goes stale", () => {
    vi.useFakeTimers();
    vi.mocked(useIdentity).mockReturnValue(spaceIdentity(false));
    const reload = vi.fn();
    render(<OboActorGuard firstMcpxRef={createRef()} reload={reload} />);
    expect(screen.getByText(/reloading/i)).toBeInTheDocument();
    // Flag is set only as the reload fires, not while the overlay is showing.
    expect(sessionStorage.getItem("obo-actor-guard-reloaded")).toBeNull();
    expect(reload).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(reload).toHaveBeenCalledOnce();
    expect(sessionStorage.getItem("obo-actor-guard-reloaded")).toBe("1");
    vi.useRealTimers();
  });

  it("blocks instead of looping when a stale space already reloaded", () => {
    sessionStorage.setItem("obo-actor-guard-reloaded", "1");
    vi.mocked(useIdentity).mockReturnValue(spaceIdentity(false));
    const reload = vi.fn();
    render(<OboActorGuard firstMcpxRef={createRef()} reload={reload} />);
    expect(screen.getByText(/no longer active/i)).toBeInTheDocument();
    expect(reload).not.toHaveBeenCalled();
  });

  it("auto-reloads a user who started editing a space elsewhere", () => {
    vi.useFakeTimers();
    vi.mocked(useIdentity).mockReturnValue(userIdentity(true));
    const reload = vi.fn();
    render(<OboActorGuard firstMcpxRef={createRef()} reload={reload} />);
    vi.advanceTimersByTime(1000);
    expect(reload).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });

  it("does not block or reload a user who is not editing elsewhere", () => {
    vi.mocked(useIdentity).mockReturnValue(userIdentity(false));
    const reload = vi.fn();
    const { container } = render(
      <OboActorGuard firstMcpxRef={createRef()} reload={reload} />,
    );
    expect(container).toBeEmptyDOMElement();
    expect(reload).not.toHaveBeenCalled();
  });

  it("manual reload button triggers a reload", () => {
    sessionStorage.setItem("obo-actor-guard-reloaded", "1");
    vi.mocked(useIdentity).mockReturnValue(spaceIdentity(false));
    const reload = vi.fn();
    render(<OboActorGuard firstMcpxRef={createRef()} reload={reload} />);
    screen.getByRole("button", { name: /reload/i }).click();
    expect(reload).toHaveBeenCalledOnce();
  });

  it("does not reset the auto-reload timer across re-renders, and uses the latest reload", () => {
    vi.useFakeTimers();
    vi.mocked(useIdentity).mockReturnValue(spaceIdentity(false));
    // A fresh reload fn per render, as the default closure would be.
    const firstReload = vi.fn();
    const { rerender } = render(
      <OboActorGuard firstMcpxRef={createRef()} reload={firstReload} />,
    );
    vi.advanceTimersByTime(700);
    const secondReload = vi.fn();
    rerender(
      <OboActorGuard firstMcpxRef={createRef()} reload={secondReload} />,
    );
    // 300ms more = 1000ms from the first mount. If the re-render had re-armed the
    // timer, nothing would fire yet.
    vi.advanceTimersByTime(300);
    expect(firstReload).not.toHaveBeenCalled();
    expect(secondReload).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });
});

const PERSONAL: Identity = { mode: "personal" };
// What an enterprise pod serves until the Hub sends the real identity.
const PLACEHOLDER: Identity = {
  mode: "enterprise",
  entity: { entityType: "user", role: "member" },
};
const ADMIN: Identity = {
  mode: "enterprise",
  entity: { entityType: "user", role: "admin" },
};

function editedSpace(params: { name: string; editor: string }): Identity {
  return {
    mode: "enterprise",
    entity: {
      entityType: "space",
      spaceKind: "HOSTED_MCP_SERVER",
      spaceName: params.name,
      editedBy: { adminDisplayName: params.editor },
    },
  };
}

const PAYMENTS = editedSpace({ name: "Payments", editor: "Alice" });

describe("OboActorGuard when the MCPX behind the tab changes", () => {
  let reloads: number;

  beforeEach(() => {
    vi.useFakeTimers();
    sessionStorage.clear();
    reloads = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Shows each identity in turn, leaving time for a reload after every one.
  function showInTurn(identities: Identity[]): void {
    const firstMcpxRef = createRef<string>();
    const tree = () => (
      <OboActorGuard
        firstMcpxRef={firstMcpxRef}
        reload={() => {
          reloads += 1;
        }}
      />
    );
    serve(identities[0]);
    const { rerender } = render(tree());
    vi.advanceTimersByTime(1000);
    for (const identity of identities.slice(1)) {
      serve(identity);
      rerender(tree());
      vi.advanceTimersByTime(1000);
    }
  }

  function serve(identity: Identity): void {
    vi.mocked(useIdentity).mockReturnValue({
      data: { identity },
    } as IdentityResult);
  }

  it.each([
    ["user to space", [ADMIN, PAYMENTS]],
    ["space to user", [PAYMENTS, ADMIN]],
    [
      "one space to another",
      [PAYMENTS, editedSpace({ name: "Billing", editor: "Alice" })],
    ],
    ["user to space through the placeholder", [ADMIN, PLACEHOLDER, PAYMENTS]],
  ])("reloads once: %s", (_name, identities) => {
    showInTurn(identities);

    expect(reloads).toBe(1);
    expect(screen.getByText(/no longer active/i)).toBeInTheDocument();
  });

  // Each case ends with a real move, which proves the guard was watching.
  it.each([
    ["personal to user", [PERSONAL, ADMIN], PAYMENTS],
    ["a role change", [ADMIN, PLACEHOLDER, ADMIN], PAYMENTS],
    [
      "a different editor",
      [PAYMENTS, editedSpace({ name: "Payments", editor: "Bob" })],
      ADMIN,
    ],
    ["placeholder to space", [PLACEHOLDER, PAYMENTS], ADMIN],
    ["space to placeholder and back", [PAYMENTS, PLACEHOLDER, PAYMENTS], ADMIN],
  ])("does not reload: %s", (_name, identities, move) => {
    showInTurn(identities);
    expect(reloads).toBe(0);
    expect(screen.queryByText(/no longer active/i)).toBeNull();
    cleanup();

    showInTurn([...identities, move]);
    expect(reloads).toBe(1);
  });
});
