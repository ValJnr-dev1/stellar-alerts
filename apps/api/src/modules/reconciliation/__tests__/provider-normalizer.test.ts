import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  ProviderNormalizerService,
  type OnChainStellarPayment,
} from '../provider-normalizer.service';

function sign(body: string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

const payments: OnChainStellarPayment[] = [
  {
    id: 'pay-1',
    workspaceId: 'ws-1',
    walletAddress: 'GABC123',
    txHash: 'stellar-tx-1',
    amount: '100.00',
    asset: 'USDC',
    timestampMs: 1_700_000_000_000,
  },
];

describe('External Payment Provider Normalizer & Settlement Reconciler (#1112)', () => {
  const secret = 'anchor-secret';

  it('rejects invalid HMAC signatures and matches exact txHash + idempotent duplicates', () => {
    const service = new ProviderNormalizerService();
    const rawBody = JSON.stringify({
      external_id: 'ext-1',
      workspace_id: 'ws-1',
      destination: 'GABC123',
      stellar_tx_hash: 'stellar-tx-1',
      amount: '100.00',
      asset_code: 'USDC',
      timestamp_ms: 1_700_000_000_000,
    });

    expect(() =>
      service.ingestAndReconcile({
        provider: 'anchor-hmac',
        rawBody,
        signatureHeader: 'sha256=bad',
        secret,
        onChainPayments: payments,
      }),
    ).toThrow(/Invalid provider webhook signature/);

    const first = service.ingestAndReconcile({
      provider: 'anchor-hmac',
      rawBody,
      signatureHeader: sign(rawBody, secret),
      secret,
      onChainPayments: payments,
    });
    expect(first.duplicate).toBe(false);
    expect(first.record.status).toBe('MATCHED');
    expect(first.record.matchedPaymentId).toBe('pay-1');

    const replay = service.ingestAndReconcile({
      provider: 'anchor-hmac',
      rawBody,
      signatureHeader: sign(rawBody, secret),
      secret,
      onChainPayments: payments,
    });
    expect(replay.duplicate).toBe(true);
    expect(replay.record.matchedPaymentId).toBe('pay-1');
  });

  it('matches within fuzzy (wallet, amount, window) and flags orphaned payouts past SLA', () => {
    const service = new ProviderNormalizerService();
    const fuzzyBody = JSON.stringify({
      external_id: 'ext-fuzzy',
      workspace_id: 'ws-1',
      destination: 'GABC123',
      amount: '100',
      asset_code: 'USDC',
      timestamp_ms: 1_700_000_060_000,
    });

    const fuzzy = service.ingestAndReconcile({
      provider: 'anchor-hmac',
      rawBody: fuzzyBody,
      signatureHeader: sign(fuzzyBody, secret),
      secret,
      onChainPayments: payments,
      nowMs: 1_700_000_100_000,
    });
    expect(fuzzy.record.status).toBe('MATCHED');
    expect(fuzzy.record.txHash).toBe('stellar-tx-1');

    const orphanBody = JSON.stringify({
      external_id: 'ext-orphan',
      workspace_id: 'ws-1',
      destination: 'GOTHER',
      amount: '250',
      asset_code: 'USDC',
      timestamp_ms: 1_700_000_000_000,
    });

    const orphan = service.ingestAndReconcile({
      provider: 'anchor-hmac',
      rawBody: orphanBody,
      signatureHeader: sign(orphanBody, secret),
      secret,
      onChainPayments: payments,
      nowMs: 1_700_003_600_000,
      slaMs: 1_800_000,
    });
    expect(orphan.record.status).toBe('ORPHANED');
  });
});
