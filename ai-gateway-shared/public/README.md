# ai-gateway-shared (public)

Product-agnostic building blocks shared by the AI Gateway products. Anything MCP, MCPX or LLM specific stays in its product package.

This root has its own `package.json` and `package-lock.json`. Consumers use `file:` dependencies.

## `@aigw/core`

time, concurrency, config, app lifecycle, http, ip-access, data helpers + AES-GCM crypto, logger (incl. Loki telemetry), tenancy, test helpers.

### `@aigw/core/tenancy`

The tenant identity: `TenantId` (a branded UUIDv7), its `isTenantId` guard, `DEFAULT_TENANT_ID` (the tenant of every request in single-tenant mode) and `TENANT_ID_HEADER`, the header a product's own services name the tenant in when they call each other. Also the customer's account id, which services and products share: `AccountId` (branded, always lowercase) and `ACCOUNT_ID_HEADER`, the header a call names the account in.

It also holds the `{tenant}` host templates. Browser code bundles this entry, so its files import only `zod/v4` and each other; a test checks that.

## `@aigw/redis`

Redis client builder, codecs, resource/pub-sub/lock/ring-buffer clients, `createRedisClient`, in-memory test kit (`@aigw/redis/test`).

## Rules

- `@aigw/*` never imports MCPX packages (the `@mcpx` scope).
- Consumers import `@aigw/*` directly, with no re-export shims in product packages.
- Product layers stay out: MCPX `toolkit-core` keeps `oauth` and `normalizeServerName`.

## Working here

- Build: `npm run build:deps` builds `@aigw/core`, then `@aigw/redis`.
- Resource clients: `buildResourceClient` keeps an index set so `getAll` can list items; items that expire and are never listed use `buildUnindexedResourceClient`, otherwise each expired item leaves an index entry behind forever.
- `@aigw/redis` integration tests use `redis-it` from `docker-compose.it.yml` in this root. In `packages/redis`: `npm run it:prepare && npm run it:run`.
- Logger telemetry labels are a plain `Record<string, string>`; the caller decides the keys.

## Testing with Redis resources

- `InMemoryResourceClient` (`@aigw/redis/test`) stands in for a resource client in unit tests: a Map behind the real `ResourceRedisClientI`, with keys and values run through the resource's own codecs.
- Arrange with `seed`, assert on state (`get`, `ttlOf`) or on the `calls` log; add ops to `failing` to make them throw like a lost connection.
- Use it instead of a hand-made fake or a jest mock; behavior against real Redis stays covered by the ITs.
