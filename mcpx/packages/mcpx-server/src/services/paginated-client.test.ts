import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  ErrorCode,
  ListToolsResult,
  McpError,
  Tool,
} from "@modelcontextprotocol/sdk/types.js";
import {
  ListPaginationExceededError,
  ListPaginationNoProgressError,
} from "../errors.js";
import {
  fixtureTool as t,
  pagesOf,
  startUpstream,
} from "../testkit/paginated-upstream.js";
import { isMethodNotFoundError } from "./client-extension.js";

function numberedTools(count: number): Tool[] {
  return Array.from({ length: count }, (_, i) => t(`tool-${i}`));
}

function cursorsOf(requests: { cursor?: string }[]): (string | undefined)[] {
  return requests.map((r) => r.cursor);
}

describe("PaginatedClient", () => {
  it("aggregates every page in order", async () => {
    const tools = numberedTools(101);
    const upstream = await startUpstream({
      listTools: pagesOf({ tools, size: 50 }),
    });
    try {
      const result = await upstream.client.listTools();

      expect(result.tools.map((tool) => tool.name)).toEqual(
        tools.map((tool) => tool.name),
      );
      expect(result.tools[100]?.name).toBe("tool-100");
      expect("nextCursor" in result).toBe(false);
      expect(cursorsOf(upstream.requests)).toEqual([undefined, "50", "100"]);
    } finally {
      await upstream.close();
    }
  });

  it("returns a single page unchanged", async () => {
    const page = { tools: [t("only")], _meta: { source: "fixture" } };
    const upstream = await startUpstream({ listTools: () => page });
    try {
      expect(await upstream.client.listTools()).toEqual(page);
      expect(upstream.requests).toHaveLength(1);
    } finally {
      await upstream.close();
    }
  });

  it("keeps page-1 metadata and drops nextCursor", async () => {
    const upstream = await startUpstream({
      listTools: ({ cursor }) =>
        cursor === undefined
          ? { tools: [t("a")], nextCursor: "1", _meta: { p: 1 } }
          : { tools: [t("b")], _meta: { p: 2 } },
    });
    try {
      const result = await upstream.client.listTools();

      expect(result._meta).toEqual({ p: 1 });
      expect(result.tools.map((tool) => tool.name)).toEqual(["a", "b"]);
      expect("nextCursor" in result).toBe(false);
    } finally {
      await upstream.close();
    }
  });

  it("follows an empty-string cursor", async () => {
    const upstream = await startUpstream({
      listTools: ({ cursor }) => {
        if (cursor === undefined) return { tools: [t("a")], nextCursor: "" };
        if (cursor === "") return { tools: [t("b")], nextCursor: "x" };
        return { tools: [t("c")] };
      },
    });
    try {
      const result = await upstream.client.listTools();

      expect(result.tools.map((tool) => tool.name)).toEqual(["a", "b", "c"]);
      expect(cursorsOf(upstream.requests)).toEqual([undefined, "", "x"]);
    } finally {
      await upstream.close();
    }
  });

  it("passes an explicit cursor through as one page", async () => {
    const upstream = await startUpstream({
      listTools: pagesOf({ tools: numberedTools(101), size: 50 }),
    });
    try {
      const result = await upstream.client.listTools({ cursor: "50" });

      expect(result.tools).toHaveLength(50);
      expect(result.tools[0]?.name).toBe("tool-50");
      expect(result.nextCursor).toBe("100");
      expect(upstream.requests).toHaveLength(1);
    } finally {
      await upstream.close();
    }
  });

  it("threads non-cursor params to every page", async () => {
    const upstream = await startUpstream({
      listTools: pagesOf({ tools: numberedTools(101), size: 50 }),
    });
    try {
      await upstream.client.listTools({ _meta: { trace: "t1" } });

      expect(upstream.requests).toHaveLength(3);
      expect(upstream.requests.map((r) => r.meta)).toEqual([
        { trace: "t1" },
        { trace: "t1" },
        { trace: "t1" },
      ]);
    } finally {
      await upstream.close();
    }
  });

  it("validates output for tools on every page and calls later-page tools", async () => {
    const tools = numberedTools(102);
    tools[1] = t("typed-tool");
    tools[100] = t("typed-late");
    const upstream = await startUpstream({
      listTools: pagesOf({ tools, size: 50 }),
    });
    try {
      await upstream.client.listTools();

      await expect(
        upstream.client.callTool({ name: "typed-tool" }),
      ).rejects.toThrow(/does not match the tool's output schema/i);
      await expect(
        upstream.client.callTool({ name: "typed-late" }),
      ).rejects.toThrow(/does not match the tool's output schema/i);
      const response = await upstream.client.callTool({ name: "tool-101" });
      expect(response.structuredContent).toEqual({ value: "ok" });
    } finally {
      await upstream.close();
    }
  });

  it("re-walks every page on the next listTools", async () => {
    let tools = numberedTools(101);
    const upstream = await startUpstream({
      listTools: (req) => pagesOf({ tools, size: 50 })(req),
    });
    try {
      await upstream.client.listTools();
      tools = numberedTools(120);
      upstream.requests.length = 0;

      const result = await upstream.client.listTools();

      expect(result.tools).toHaveLength(120);
      expect(result.tools[119]?.name).toBe("tool-119");
      expect(cursorsOf(upstream.requests)).toEqual([undefined, "50", "100"]);
    } finally {
      await upstream.close();
    }
  });

  it("leaves other requests untouched", async () => {
    let promptRequests = 0;
    const upstream = await startUpstream({
      listTools: () => ({ tools: [] }),
      listPrompts: () => {
        promptRequests++;
        return { prompts: [], nextCursor: "p2" };
      },
    });
    try {
      const result = await upstream.client.listPrompts();

      expect(result.nextCursor).toBe("p2");
      expect(promptRequests).toBe(1);
    } finally {
      await upstream.close();
    }
  });

  it("aggregates an Atlassian-scale catalog", async () => {
    const upstream = await startUpstream({
      listTools: pagesOf({ tools: numberedTools(1300), size: 100 }),
    });
    try {
      const result = await upstream.client.listTools();

      expect(result.tools).toHaveLength(1300);
      expect(result.tools[1299]?.name).toBe("tool-1299");
      expect(upstream.requests).toHaveLength(13);
    } finally {
      await upstream.close();
    }
  });
});

describe("termination and failures", () => {
  it("follows a reused cursor while pages make progress", async () => {
    let served = 0;
    const upstream = await startUpstream({
      listTools: () => {
        served++;
        if (served === 1) return { tools: [t("a")], nextCursor: "next" };
        if (served === 2) return { tools: [t("b")], nextCursor: "next" };
        return { tools: [t("c")] };
      },
    });
    try {
      const result = await upstream.client.listTools();

      expect(result.tools.map((tool) => tool.name)).toEqual(["a", "b", "c"]);
      expect(cursorsOf(upstream.requests)).toEqual([undefined, "next", "next"]);
    } finally {
      await upstream.close();
    }
  });

  it("follows empty pages while the cursor advances", async () => {
    const upstream = await startUpstream({
      listTools: ({ cursor }) => {
        if (cursor === undefined) return { tools: [], nextCursor: "1" };
        if (cursor === "1") return { tools: [], nextCursor: "2" };
        return { tools: [t("last")] };
      },
    });
    try {
      const result = await upstream.client.listTools();

      expect(result.tools.map((tool) => tool.name)).toEqual(["last"]);
      expect(cursorsOf(upstream.requests)).toEqual([undefined, "1", "2"]);
    } finally {
      await upstream.close();
    }
  });

  it("ends a single page whose empty cursor restarts the list", async () => {
    const upstream = await startUpstream({
      listTools: () => ({ tools: [t("a")], nextCursor: "" }),
    });
    try {
      const result = await upstream.client.listTools();

      expect(result.tools.map((tool) => tool.name)).toEqual(["a"]);
      expect(cursorsOf(upstream.requests)).toEqual([undefined, ""]);
    } finally {
      await upstream.close();
    }
  });

  it("ends a walk whose last empty cursor restarts the list", async () => {
    const upstream = await startUpstream({
      listTools: ({ cursor }) =>
        cursor === "1"
          ? { tools: [t("b")], nextCursor: "" }
          : { tools: [t("a")], nextCursor: "1" },
    });
    try {
      const result = await upstream.client.listTools();

      expect(result.tools.map((tool) => tool.name)).toEqual(["a", "b"]);
      expect(cursorsOf(upstream.requests)).toEqual([undefined, "1", ""]);
    } finally {
      await upstream.close();
    }
  });

  it("ends the list when an empty cursor is rejected as invalid", async () => {
    const upstream = await startUpstream({
      listTools: ({ cursor }) => {
        if (cursor === "") {
          throw new McpError(ErrorCode.InvalidParams, "Invalid cursor");
        }
        return { tools: [t("a")], nextCursor: "" };
      },
    });
    try {
      const result = await upstream.client.listTools();

      expect(result.tools.map((tool) => tool.name)).toEqual(["a"]);
    } finally {
      await upstream.close();
    }
  });

  it("still fails when a non-empty cursor is rejected as invalid", async () => {
    const upstream = await startUpstream({
      listTools: ({ cursor }) => {
        if (cursor === "x") {
          throw new McpError(ErrorCode.InvalidParams, "Invalid cursor");
        }
        return { tools: [t("a")], nextCursor: "x" };
      },
    });
    try {
      await expect(upstream.client.listTools()).rejects.toMatchObject({
        code: ErrorCode.InvalidParams,
      });
    } finally {
      await upstream.close();
    }
  });

  it.each([
    ["a repeated tool", [t("same")]],
    ["no tools", []],
  ])(
    "throws when a page repeats the previous page and cursor (%s)",
    async (_label, tools) => {
      const upstream = await startUpstream({
        listTools: () => ({ tools, nextCursor: "more" }),
      });
      try {
        const failure = upstream.client.listTools();

        await expect(failure).rejects.toBeInstanceOf(
          ListPaginationNoProgressError,
        );
        await expect(failure).rejects.toMatchObject({
          code: "LIST_PAGINATION_NO_PROGRESS",
          data: { method: "tools/list", pages: 2 },
        });
        expect(upstream.requests).toHaveLength(2);
      } finally {
        await upstream.close();
      }
    },
  );

  it("throws after 64 pages", async () => {
    const upstream = await startUpstream({
      listTools: ({ cursor }) => {
        const n = cursor === undefined ? 0 : Number(cursor);
        return { tools: [t(`tool-${n}`)], nextCursor: String(n + 1) };
      },
    });
    try {
      const failure = upstream.client.listTools();

      await expect(failure).rejects.toBeInstanceOf(ListPaginationExceededError);
      await expect(failure).rejects.toMatchObject({
        code: "LIST_PAGINATION_EXCEEDED",
        data: { method: "tools/list", pages: 64 },
      });
      expect(upstream.requests).toHaveLength(64);
    } finally {
      await upstream.close();
    }
  });

  it("accepts exactly 64 pages", async () => {
    const upstream = await startUpstream({
      listTools: pagesOf({ tools: numberedTools(64), size: 1 }),
    });
    try {
      const result = await upstream.client.listTools();

      expect(result.tools).toHaveLength(64);
      expect(upstream.requests).toHaveLength(64);
    } finally {
      await upstream.close();
    }
  });

  it("propagates a later-page error and recovers", async () => {
    const pages = pagesOf({ tools: numberedTools(101), size: 50 });
    let failNextPageTwo = true;
    const upstream = await startUpstream({
      listTools: (req) => {
        if (req.cursor === "50" && failNextPageTwo) {
          failNextPageTwo = false;
          throw new McpError(ErrorCode.InternalError, "boom");
        }
        return pages(req);
      },
    });
    try {
      const failure = upstream.client.listTools();
      await expect(failure).rejects.toBeInstanceOf(McpError);
      await expect(failure).rejects.toThrow(/boom/);

      const result = await upstream.client.listTools();
      expect(result.tools).toHaveLength(101);
    } finally {
      await upstream.close();
    }
  });

  it("propagates a first-page MethodNotFound unchanged", async () => {
    const upstream = await startUpstream({
      listPrompts: () => ({ prompts: [] }),
    });
    try {
      const error: unknown = await upstream.client.listTools().then(
        () => undefined,
        (e: unknown) => e,
      );

      expect(isMethodNotFoundError(error)).toBe(true);
    } finally {
      await upstream.close();
    }
  });

  it("fails the walk when a page exceeds the timeout", async () => {
    const pages = pagesOf({ tools: numberedTools(101), size: 50 });
    const upstream = await startUpstream({
      listTools: async (req) => {
        if (req.cursor === "50") {
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        return pages(req);
      },
    });
    try {
      await expect(
        upstream.client.listTools(undefined, { timeout: 50 }),
      ).rejects.toMatchObject({ code: ErrorCode.RequestTimeout });
    } finally {
      await upstream.close();
    }
  });

  it("rejects a null nextCursor as before", async () => {
    const page = {
      tools: [t("a")],
      nextCursor: null,
    } as unknown as ListToolsResult;
    const paginated = await startUpstream({ listTools: () => page });
    const stock = await startUpstream({
      listTools: () => page,
      buildClient: () => new Client({ name: "stock", version: "1.0.0" }),
    });
    try {
      await expect(paginated.client.listTools()).rejects.toThrow();
      expect(paginated.requests).toHaveLength(1);
      await expect(stock.client.listTools()).rejects.toThrow();
    } finally {
      await paginated.close();
      await stock.close();
    }
  });

  it("rejects promptly when the connection closes mid-walk", async () => {
    const pages = pagesOf({ tools: numberedTools(101), size: 50 });
    const upstream = await startUpstream({
      listTools: (req) =>
        req.cursor === "50" ? new Promise<never>(() => {}) : pages(req),
    });
    try {
      const walk = upstream.client.listTools();
      await waitFor(() => upstream.requests.length === 2);
      await upstream.client.close();

      await expect(walk).rejects.toThrow();
    } finally {
      await upstream.close();
    }
  }, 1000);
});

async function waitFor(condition: () => boolean): Promise<void> {
  while (!condition()) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
