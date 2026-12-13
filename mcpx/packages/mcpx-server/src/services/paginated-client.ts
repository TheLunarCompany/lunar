import { stringifyEq } from "@aigw/core/data";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  AnySchema,
  SchemaOutput,
  safeParse,
} from "@modelcontextprotocol/sdk/server/zod-compat.js";
import { RequestOptions } from "@modelcontextprotocol/sdk/shared/protocol.js";
import {
  ClientRequest,
  ErrorCode,
  ListToolsResult,
  ListToolsResultSchema,
  McpError,
  Request,
} from "@modelcontextprotocol/sdk/types.js";
import {
  ListPaginationExceededError,
  ListPaginationNoProgressError,
} from "../errors.js";

// Same default as the SDK v2 client's `listMaxPages`.
export const TOOLS_LIST_MAX_PAGES = 64;

// Collects every tools/list page before the inherited listTools() caches tool
// metadata, so output validators cover all pages. Mirrors SDK v2 list semantics.
export class PaginatedClient extends Client {
  override async request<T extends AnySchema>(
    request: ClientRequest | Request,
    resultSchema: T,
    options?: RequestOptions,
  ): Promise<SchemaOutput<T>> {
    if (
      request.method !== "tools/list" ||
      request.params?.cursor !== undefined
    ) {
      return super.request(request, resultSchema, options);
    }

    const aggregate = await this.walkToolPages({ request, options });
    const parsed = safeParse(resultSchema, aggregate);
    if (!parsed.success) throw parsed.error;
    // eslint-disable-next-line @typescript-eslint/no-unsafe-return -- SchemaOutput<T> is a zod 3/4 conditional the linter reads as any
    return parsed.data;
  }

  private async walkToolPages(params: {
    request: ClientRequest | Request;
    options: RequestOptions | undefined;
  }): Promise<ListToolsResult> {
    const { request, options } = params;
    const firstPage = await super.request(
      request,
      ListToolsResultSchema,
      options,
    );
    const aggregate: ListToolsResult = {
      ...firstPage,
      tools: [...firstPage.tools],
    };
    delete aggregate.nextCursor;

    let previous = firstPage;
    for (let pages = 1; previous.nextCursor !== undefined; pages++) {
      if (pages === TOOLS_LIST_MAX_PAGES) {
        throw new ListPaginationExceededError({ method: "tools/list", pages });
      }
      const cursor = previous.nextCursor;
      const page = await super
        .request(
          { ...request, params: { ...request.params, cursor } },
          ListToolsResultSchema,
          options,
        )
        .catch((e: unknown) => {
          if (cursor === "" && isInvalidParamsError(e)) return undefined;
          throw e;
        });
      // Some upstreams send "" to mean "no more pages": it is rejected or restarts the list.
      if (
        page === undefined ||
        (cursor === "" && stringifyEq(page.tools, firstPage.tools))
      ) {
        break;
      }
      // Same cursor and same tools as the page before: the upstream made no progress.
      if (
        page.nextCursor === cursor &&
        stringifyEq(page.tools, previous.tools)
      ) {
        throw new ListPaginationNoProgressError({
          method: "tools/list",
          pages: pages + 1,
        });
      }
      aggregate.tools.push(...page.tools);
      previous = page;
    }
    return aggregate;
  }
}

function isInvalidParamsError(e: unknown): boolean {
  return e instanceof McpError && e.code === ErrorCode.InvalidParams;
}
