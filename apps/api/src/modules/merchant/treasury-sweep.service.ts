/**
 * treasury-sweep.service.ts  (#1156)
 *
 * TreasurySweepMonitor — evaluates hot wallet balances against configurable
 * max-exposure ceilings and minimum float floors, then produces unsigned
 * Stellar payment XDR templates for cold-wallet settlement.
 *
 * Key design decisions
 * ────────────────────
 * • XLM base reserve  = (2 + subentryCount) × 0.5 XLM  (Stellar protocol)
 * • Sweepable surplus = balance − base_reserve − min_float − fee_buffer
 * • The XDR is unsigned: signers inspect and sign out-of-band so the service
 *   never touches private keys.
 * • For non-XLM assets (e.g. USDC) the min_float and reserve are expressed
 *   in the asset's own unit; XLM reserves are still deducted from the XLM
 *   sub-balance of the same account (callers should track both).
 */

import * as StellarSdk from 'stellar-sdk';
import { prisma } from '../../lib/prisma';
import Decimal from 'decimal.js';

// ── Constants ─────────────────────────────────────────────────────────────

/** Minimum base reserve per account entry (stroops → XLM). */
export const BASE_RESERVE_XLM = new Decimal('0.5');
/** Base entries: account itself + trustline(s) counted via subentryCount. */
export const BASE_ENTRY_COUNT = 2;
/** Proposal TTL: 24 hours. */
export const PROPOSAL_TTL_MS = 24 * 60 * 60 * 1000;

// ── Types ─────────────────────────────────────────────────────────────────

export interface SweepEvaluation {
  hotBalance: Decimal;
  baseReserve: Decimal;
  sweepable: Decimal;
  triggersMet: boolean;
  reason: string;
}

export interface SweepProposalResult {
  proposalId: string;
  sweepAmount: Decimal;
  unsignedXdr: string;
  expiresAt: Date;
}

// ── Pure business logic (testable without DB / Horizon) ───────────────────

/**
 * Computes the XLM base reserve required for an account with `subentryCount`
 * subentries (trustlines, offers, signers, etc.).
 */
export function computeBaseReserve(subentryCount: number): Decimal {
  return BASE_RESERVE_XLM.mul(BASE_ENTRY_COUNT + subentryCount);
}

/**
 * Determines whether a hot wallet balance triggers a sweep and how much can
 * be safely swept to cold storage.
 *
 * @param balance        Current hot wallet balance (string or Decimal).
 * @param maxExposure    Maximum tolerated balance before sweep is triggered.
 * @param minFloat       Minimum operational reserve to leave in hot wallet.
 * @param subentryCount  Number of subentries for base reserve calculation (XLM asset only).
 * @param feeBuffer      Extra XLM buffer for transaction fees.
 * @param isXlm          True when the asset is native XLM (reserve applies).
 */
export function evaluateSweep(
  balance: string | Decimal,
  maxExposure: string | Decimal,
  minFloat: string | Decimal,
  subentryCount: number,
  feeBuffer: string | Decimal,
  isXlm: boolean,
): SweepEvaluation {
  const bal = new Decimal(balance);
  const maxExp = new Decimal(maxExposure);
  const minFlt = new Decimal(minFloat);
  const fee = new Decimal(feeBuffer);

  if (!bal.isFinite() || bal.isNegative()) {
    return { hotBalance: bal, baseReserve: new Decimal(0), sweepable: new Decimal(0), triggersMet: false, reason: 'Invalid balance' };
  }

  const reserve = isXlm ? computeBaseReserve(subentryCount) : new Decimal(0);
  const committed = reserve.add(minFlt).add(isXlm ? fee : new Decimal(0));
  const sweepable = bal.minus(committed);

  if (bal.lessThanOrEqualTo(maxExp)) {
    return { hotBalance: bal, baseReserve: reserve, sweepable: new Decimal(0), triggersMet: false, reason: `Balance ${bal.toFixed(7)} ≤ max-exposure ${maxExp.toFixed(7)} — no sweep needed` };
  }

  if (sweepable.lessThanOrEqualTo(0)) {
    return { hotBalance: bal, baseReserve: reserve, sweepable: new Decimal(0), triggersMet: false, reason: `Surplus exists but sweepable amount after reserves is ≤ 0` };
  }

  return {
    hotBalance: bal,
    baseReserve: reserve,
    sweepable,
    triggersMet: true,
    reason: `Balance ${bal.toFixed(7)} exceeds ceiling ${maxExp.toFixed(7)}; sweepable: ${sweepable.toFixed(7)}`,
  };
}

/**
 * Builds an unsigned Stellar payment transaction XDR transferring `amount`
 * from `sourceKey` to `destinationKey` for the given asset.
 *
 * The transaction has sequence number 0 and no signatures — it is a proposal
 * template for signer review, not a ready-to-submit envelope.
 */
export function buildUnsignedSweepXdr(
  sourceKey: string,
  destinationKey: string,
  amount: Decimal,
  asset: StellarSdk.Asset,
  networkPassphrase: string,
  sourceSequence: string = '0',
): string {
  const account = new StellarSdk.Account(sourceKey, sourceSequence);
  const tx = new StellarSdk.TransactionBuilder(account, {
    fee: StellarSdk.BASE_FEE,
    networkPassphrase,
  })
    .addOperation(
      StellarSdk.Operation.payment({
        destination: destinationKey,
        asset,
        amount: amount.toFixed(7),
      }),
    )
    .addMemo(StellarSdk.Memo.text('sweep'))
    .setTimeout(0)
    .build();

  return tx.toEnvelope().toXDR('base64');
}

// ── Service ───────────────────────────────────────────────────────────────

export class TreasurySweepService {
  /**
   * Register or update a sweep configuration for a hot→cold wallet pair.
   */
  async upsertConfig(
    userId: string,
    input: {
      hotWalletKey: string;
      coldWalletKey: string;
      asset?: string;
      assetIssuer?: string | null;
      maxExposure: string;
      minFloat?: string;
      subentryCount?: number;
      feeBufferXlm?: string;
      networkPassphrase?: string;
    },
  ) {
    if (!StellarSdk.StrKey.isValidEd25519PublicKey(input.hotWalletKey)) {
      throw new Error('Invalid hotWalletKey');
    }
    if (!StellarSdk.StrKey.isValidEd25519PublicKey(input.coldWalletKey)) {
      throw new Error('Invalid coldWalletKey');
    }

    return (prisma as any).treasurySweepConfig.upsert({
      where: { id: `${userId}:${input.hotWalletKey}:${input.asset ?? 'XLM'}` },
      create: {
        id: `${userId}:${input.hotWalletKey}:${input.asset ?? 'XLM'}`,
        userId,
        hotWalletKey: input.hotWalletKey,
        coldWalletKey: input.coldWalletKey,
        asset: input.asset ?? 'XLM',
        assetIssuer: input.assetIssuer ?? null,
        maxExposure: input.maxExposure,
        minFloat: input.minFloat ?? '10',
        subentryCount: input.subentryCount ?? 0,
        feeBufferXlm: input.feeBufferXlm ?? '0.00001',
        networkPassphrase: input.networkPassphrase ?? StellarSdk.Networks.TESTNET,
      },
      update: {
        coldWalletKey: input.coldWalletKey,
        maxExposure: input.maxExposure,
        minFloat: input.minFloat ?? '10',
        subentryCount: input.subentryCount ?? 0,
        feeBufferXlm: input.feeBufferXlm ?? '0.00001',
        networkPassphrase: input.networkPassphrase ?? StellarSdk.Networks.TESTNET,
        isActive: true,
      },
    });
  }

  /**
   * Evaluate a hot wallet balance and, if sweep is needed, create a proposal
   * with an unsigned XDR payment template.
   *
   * `currentBalance` is supplied by the caller (from Horizon or a watcher
   * cache) so this method has no I/O dependency and is easy to unit-test.
   */
  async evaluateAndPropose(
    configId: string,
    currentBalance: string,
    sourceSequence: string = '0',
  ): Promise<{ evaluation: SweepEvaluation; proposal: SweepProposalResult | null }> {
    const config = await (prisma as any).treasurySweepConfig.findUnique({ where: { id: configId } });
    if (!config) throw new Error(`TreasurySweepConfig ${configId} not found`);

    const isXlm = config.asset === 'XLM';
    const evaluation = evaluateSweep(
      currentBalance,
      String(config.maxExposure),
      String(config.minFloat),
      config.subentryCount,
      String(config.feeBufferXlm),
      isXlm,
    );

    if (!evaluation.triggersMet) return { evaluation, proposal: null };

    const asset = isXlm
      ? StellarSdk.Asset.native()
      : new StellarSdk.Asset(config.asset, config.assetIssuer ?? config.hotWalletKey);

    const xdr = buildUnsignedSweepXdr(
      config.hotWalletKey,
      config.coldWalletKey,
      evaluation.sweepable,
      asset,
      config.networkPassphrase,
      sourceSequence,
    );

    const expiresAt = new Date(Date.now() + PROPOSAL_TTL_MS);
    const created = await (prisma as any).treasurySweepProposal.create({
      data: {
        configId,
        hotBalance: currentBalance,
        sweepAmount: evaluation.sweepable.toFixed(7),
        reservedAmount: evaluation.baseReserve.add(config.minFloat).toFixed(7),
        unsignedXdr: xdr,
        status: 'pending',
        expiresAt,
      },
    });

    return {
      evaluation,
      proposal: {
        proposalId: created.id,
        sweepAmount: evaluation.sweepable,
        unsignedXdr: xdr,
        expiresAt,
      },
    };
  }

  async listConfigs(userId: string) {
    return (prisma as any).treasurySweepConfig.findMany({ where: { userId, isActive: true } });
  }

  async listProposals(configId: string) {
    return (prisma as any).treasurySweepProposal.findMany({
      where: { configId },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
  }
}

export const treasurySweepService = new TreasurySweepService();
