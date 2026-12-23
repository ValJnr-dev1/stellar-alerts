import { createHmac, timingSafeEqual } from 'node:crypto';

export type CanonicalSettlementStatus =
  | 'PENDING'
  | 'MATCHED'
  | 'ORPHANED'
  | 'FAILED';

export interface CanonicalExternalSettlement {
  provider: string;
  externalId: string;
  workspaceId: string;
  walletAddress: string;
  txHash?: string;
  expectedAmount: string;
  asset: string;
  status: CanonicalSettlementStatus;
  createdAtMs: number;
  matchedPaymentId?: string;
}

export interface OnChainStellarPayment {
  id: string;
  workspaceId: string;
  walletAddress: string;
  txHash: string;
  amount: string;
  asset: string;
  timestampMs: number;
}

export interface PaymentProviderAdapter {
  readonly providerName: string;
  verifySignature(rawBody: string, signatureHeader: string | undefined, secret: string): boolean;
  normalize(payload: Record<string, any>): Omit<CanonicalExternalSettlement, 'provider' | 'status'>;
}

export class AnchorHmacProviderAdapter implements PaymentProviderAdapter {
  readonly providerName = 'anchor-hmac';

  verifySignature(rawBody: string, signatureHeader: string | undefined, secret: string): boolean {
    if (!signatureHeader || !secret) return false;
    const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
    const provided = signatureHeader.replace(/^sha256=/i, '').trim();
    if (expected.length !== provided.length) return false;
    return timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(provided, 'utf8'));
  }

  normalize(payload: Record<string, any>) {
    return {
      externalId: String(payload.external_id ?? payload.id),
      workspaceId: String(payload.workspace_id ?? payload.workspaceId),
      walletAddress: String(payload.destination ?? payload.walletAddress),
      txHash: payload.stellar_tx_hash ? String(payload.stellar_tx_hash) : undefined,
      expectedAmount: String(payload.amount ?? payload.expectedAmount),
      asset: String(payload.asset_code ?? payload.asset ?? 'USDC'),
      createdAtMs:
        typeof payload.timestamp_ms === 'number'
          ? payload.timestamp_ms
          : Date.parse(String(payload.created_at ?? new Date().toISOString())),
    };
  }
}

export class ProviderNormalizerService {
  private readonly adapters = new Map<string, PaymentProviderAdapter>();
  private readonly records = new Map<string, CanonicalExternalSettlement>();

  constructor(adapters: PaymentProviderAdapter[] = [new AnchorHmacProviderAdapter()]) {
    for (const adapter of adapters) {
      this.adapters.set(adapter.providerName, adapter);
    }
  }

  ingestAndReconcile(params: {
    provider: string;
    rawBody: string;
    signatureHeader: string | undefined;
    secret: string;
    onChainPayments: OnChainStellarPayment[];
    nowMs?: number;
    windowMs?: number;
    slaMs?: number;
  }): { duplicate: boolean; record: CanonicalExternalSettlement } {
    const adapter = this.adapters.get(params.provider);
    if (!adapter) {
      throw new Error(`Unsupported payment provider: ${params.provider}`);
    }

    if (!adapter.verifySignature(params.rawBody, params.signatureHeader, params.secret)) {
      throw new Error('Invalid provider webhook signature');
    }

    const parsed = JSON.parse(params.rawBody) as Record<string, any>;
    const normalized = adapter.normalize(parsed);
    const dedupeKey = `${params.provider}:${normalized.externalId}`;

    const existing = this.records.get(dedupeKey);
    if (existing) {
      return { duplicate: true, record: existing };
    }

    const nowMs = params.nowMs ?? Date.now();
    const windowMs = params.windowMs ?? 15 * 60 * 1000;
    const slaMs = params.slaMs ?? 30 * 60 * 1000;

    // 1. Exact txHash match
    let matched = normalized.txHash
      ? params.onChainPayments.find(
          (p) =>
            p.workspaceId === normalized.workspaceId &&
            p.txHash === normalized.txHash,
        )
      : undefined;

    // 2. Fuzzy (wallet, amount, asset, window) match
    if (!matched) {
      matched = params.onChainPayments.find(
        (p) =>
          p.workspaceId === normalized.workspaceId &&
          p.walletAddress === normalized.walletAddress &&
          p.asset === normalized.asset &&
          Number(p.amount) === Number(normalized.expectedAmount) &&
          Math.abs(p.timestampMs - normalized.createdAtMs) <= windowMs,
      );
    }

    let status: CanonicalSettlementStatus = 'PENDING';
    if (matched) {
      status = 'MATCHED';
    } else if (nowMs - normalized.createdAtMs > slaMs) {
      status = 'ORPHANED';
    }

    const record: CanonicalExternalSettlement = {
      provider: params.provider,
      ...normalized,
      status,
      ...(matched ? { matchedPaymentId: matched.id, txHash: matched.txHash } : {}),
    };

    this.records.set(dedupeKey, record);
    return { duplicate: false, record };
  }
}
