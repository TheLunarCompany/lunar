// src/playwrightMcp.ts
import http, { IncomingMessage, ServerResponse } from 'http';
import { AddressInfo } from 'net';
import { randomUUID } from 'crypto';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';

/** Handle returned to testRunner so it can shut the server down. */
export interface PlaywrightMcpHandle {
  baseUrl: string; // host:port (NO path)
  shutdown(): Promise<void>;
  closeTransport(): void;
}

/**
 * Start an in-process Playwright-MCP server.
 *  • Binds on 127.0.0.1:0  (OS chooses a free port)
 *  • Exposes one route  /mcp  (Streamable HTTP, one stateful session)
 */
export async function startPlaywrightMcp(): Promise<PlaywrightMcpHandle> {
  /* ── 1.  Create bare HTTP server on a free port ─────────────────── */
  const server = http.createServer();
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  /* ── 2.  Dynamically import the ESM-only @playwright/mcp ─────────── */
  // Done via Function wrapper so ts-node (CommonJS) doesn’t rewrite to require().
  const { createConnection } = await (new Function('spec', 'return import(spec)')(
    '@playwright/mcp'
  ) as Promise<{ createConnection: any }>);

  /* ── 3.  Spin up the headless browser MCP connection ────────────── */
  const mcp = await createConnection({
    browser: {
      isolated: true, // no persistent profile
      launchOptions: { headless: true },
    },
    capabilities: ['tabs'],
  });

  /* ── 4.  One Streamable HTTP transport for the whole session ────── */
  // The transport reads the request body itself and routes GET / POST / DELETE.
  const transport = new NodeStreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
  });
  await mcp.connect(transport);

  server.on('request', (req: IncomingMessage, res: ServerResponse) => {
    if (!req.url?.startsWith('/mcp')) {
      res.writeHead(404).end('Not found');
      return;
    }
    transport.handleRequest(req, res).catch((e: unknown) => {
      if (!res.headersSent) {
        res.writeHead(500).end(e instanceof Error ? e.message : 'internal error');
      }
    });
  });

  console.log(`[playwright-mcp] listening on ${baseUrl}/mcp`);
  return {
    baseUrl, // testRunner adds /mcp
    shutdown: () => new Promise<void>((ok) => server.close(() => ok())),
    closeTransport: () => {
      transport
        .close()
        .catch((e: unknown) =>
          console.warn('[cleanup] playwright transport:', e instanceof Error ? e.message : e)
        );
    },
  };
}
