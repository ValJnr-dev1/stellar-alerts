# @stellar-alerts/rest-client

Typed TypeScript REST transport for the Stellar Alerts API.

```ts
import { StellarAlertsClient } from '@stellar-alerts/rest-client';

const client = new StellarAlertsClient({
  baseUrl: 'https://api.stellar-alerts.example',
  bearerToken: process.env.STELLAR_ALERTS_TOKEN,
  workspaceId: 'ws_123',
});

const wallets = await client.wallets();
await client.createExport({ type: 'ledger_csv' });

for await (const page of client.paginate(
  () => client.deadLetters({ limit: 20 }),
  (cursor) => client.deadLetters({ limit: 20, cursor }),
)) {
  console.log(page.items);
}
```

Pass a custom `fetch` implementation to the constructor for testing or alternate runtimes. Non-2xx responses throw `StellarAlertsApiError` with `status`, `code`, `message`, `details`, and `requestId`.
