/**
 * Golden vectors produced by the platform's own signers
 * (`signWebhookPayload` in apps/api/src/utils/webhook-signer.ts and
 * `signWebhookEd25519` in apps/api/src/modules/webhooks/ed25519-signer.ts),
 * so these tests fail if the SDK drifts from what the server really sends.
 */
export const GOLDEN = {
  body: '{"event":"payment.received","timestamp":"2026-01-01T00:00:00.000Z","data":{"txHash":"abc","asset":"XLM","amount":"1.0000000","memo":"héllo"}}',
  timestamp: 1767225600000,
  secret: 'whsec_test_secret',
  hmacWithNonce:
    't=1767225600000,n=nonce-123,v1=af06c303d5b6df51e0aefbd15ada1ed752895f50c92d0dbb67da7b57fa21e974',
  hmacNoNonce:
    't=1767225600000,v1=705503c84c067190e172aad74a4f636940e6a0aae9600d7787b2366e73e7ef22',
  ed25519Header:
    't=1767225600000,s=3c7d07868af666a922fedfad77d32ce2e0374c016adbc239ed85e9662699ecfb53aed81496136374b31afca18a719091d3200b4d48a86b7982c501d08723ef05,pk=GD6ROJBYLKQMOW3E7N4M2YBPUHMZD7PL65VRHRMO24BOVSBV5H3BQRSL',
  ed25519PublicKey: 'GD6ROJBYLKQMOW3E7N4M2YBPUHMZD7PL65VRHRMO24BOVSBV5H3BQRSL',
} as const;
