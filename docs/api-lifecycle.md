# Public REST API lifecycle

This document defines how public REST endpoints are versioned, deprecated and
retired. The implementation lives in `apps/api/src/lib/api-lifecycle.ts`, is
applied in `apps/api/src/app.ts`, and is checked in CI by
`scripts/check-api-lifecycle.ts` (`npm run api:lifecycle:check`).

## Versioned namespace

- Every public route is reachable under `/api/v1/<route>`.
- `/api/v1/<route>` is served by the unversioned route `/<route>` when no route
  is registered at the versioned path. The response body is identical.
- A route registered under `/api/v1` (for example `/api/v1/alerts/stream`) takes
  precedence over the alias.
- Unversioned paths keep working. Nothing is removed by introducing the
  namespace, so existing integrations do not break.

## Deprecation

A deprecation is declared in `API_LIFECYCLE_DECLARATIONS` with:

| Field | Meaning |
|---|---|
| `method`, `path` | The operation, using the unversioned Fastify route pattern. |
| `deprecatedOn` | ISO date (`YYYY-MM-DD`) from which the operation is deprecated. |
| `sunsetOn` | ISO date after which the operation may be removed. Must be after `deprecatedOn`. |
| `successorPath` | Optional unversioned path of the replacement. Must exist in the OpenAPI spec. |
| `migrationNote` | Required short migration instruction. |

Every response from a declared operation carries:

- `Deprecation: @<unix seconds of deprecatedOn>` (RFC 9745)
- `Sunset: <HTTP date of sunsetOn>` (RFC 8594)
- `Link: </api/v1<successorPath>>; rel="successor-version"` when a successor exists

Both the unversioned and the `/api/v1` forms of a declared operation carry the
headers.

## Consistency rules (CI)

`npm run api:lifecycle:check` fails when:

- a declared operation is missing from `openapi.json`;
- a declared operation is not marked `deprecated: true` in the spec;
- the spec marks an operation `deprecated: true` with no declaration;
- a date is malformed, or `sunsetOn` is not after `deprecatedOn`;
- the migration note is empty, or the successor path is not in the spec;
- the same operation is declared twice.

Removal of an operation is a breaking change and is caught separately by
`npm run openapi:check:breaking`. Its fixtures live in
`scripts/__fixtures__/openapi-lifecycle/` (additive, deprecated and breaking).

## Migration notes

No public operation is deprecated yet. `API_LIFECYCLE_DECLARATIONS` is empty,
so no `Deprecation` or `Sunset` header is emitted in production. When an
operation is deprecated, add a declaration, mark the route schema
`deprecated: true` so the generated `openapi.json` carries it (then run
`npm run generate:types` to refresh it), and add a dated entry below with the
migration steps.

| Operation | Deprecated on | Sunset on | Successor | Migration |
|---|---|---|---|---|
| _none_ | | | | |
