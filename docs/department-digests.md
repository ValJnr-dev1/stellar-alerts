# Department settlement digests

Business workspaces with the Merchant experience can view **Department breakdown**
on the dashboard. Edit each watched wallet's existing tags to assign a storefront
or cost center. The card supports rolling 24-hour, 7-day and 30-day windows.

## API

`GET /analytics/departments?period=24h` (also `7d` or `30d`) requires the existing
Bearer authentication and `analytics:read` workspace permission. Supply the active
workspace in `x-workspace-id`; membership is resolved on the server. Query-string
workspace IDs are never used to select data. Responses use `private, no-store`.

For a UTC calendar day, use `GET /analytics/departments?day=2026-12-19` instead of
`period`. Both bounds are UTC and the upper bound is exclusive. A retained daily
snapshot is returned when available; otherwise the service recomputes that day.

Each response contains `workspaceId`, `windowStart`, `windowEnd`, `paymentCount`,
`assets`, and `departments`. Every asset row contains `asset`, `assetIssuer`,
`paymentCount`, and an exact decimal string `grossVolume`. Department rows also
contain `tag` (`null` means untagged). Do not convert these amounts to floating
point. Counts represent recorded payment operations, not distinct transaction
hashes. Issuers remain separate even when their asset codes match.

A wallet with multiple distinct tags contributes its entire volume to **each**
tag. Department rows therefore overlap and must not be summed together. The
separate asset totals and overall payment count count each payment once. Deleted
wallets and wallets outside the resolved workspace are excluded. Aggregation
happens in PostgreSQL by wallet/asset before exact decimal addition across tags.
Historical recomputation uses the wallet's current tags and active status; cached
daily snapshots preserve the grouping that existed when the job ran.

## Scheduled daily builder

Run one instance per deployment alongside the API:

```sh
npm run dev:department-digest --workspace=api
```

For built deployments the entry point is
`apps/api/dist/src/workers/department-digest.worker.js`. The worker uses the normal
API database/Redis configuration and schedules `0 0 * * *` explicitly in UTC,
building the previous calendar day for active Business workspaces in batches of
100. It prevents overlapping runs within the process and isolates failures per
workspace. Re-running the job overwrites the same workspace/day keys.

Daily snapshots use `analytics:departments:<workspaceId>:<YYYY-MM-DD>` and expire
after 35 days. This is a best-effort Redis cache, not an accounting ledger: the
existing Redis helper uses process-local memory when Redis is unavailable, and
the API recomputes a cache miss. No email or notification is sent by this worker.
The dashboard's rolling windows always query current data.

## Verification

```sh
npm run test --workspace=api -- src/modules/analytics/__tests__/department-digest src/workers/__tests__/department-digest.worker.test.ts
npm run test --workspace=web -- src/components/dashboard/__tests__/DepartmentBreakdownCard.test.tsx
```

Coverage includes decimal accuracy beyond JavaScript's safe integer range,
multi-asset/issuer and multi-tag accounting, workspace-scoped queries, permission
denial, date validation, UTC scheduling, cache isolation, and UI period changes.
