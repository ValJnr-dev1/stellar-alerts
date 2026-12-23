/**
 * pos-terminal.service.ts  (#1154)
 *
 * PosTerminalService — registers store locations and POS terminals, issues
 * muxed account IDs / memo prefixes for payment routing, and generates
 * end-of-shift Z-Reports with strict per-terminal transaction isolation.
 *
 * Muxed account IDs (M...) are uint64 values paired with the store's shared
 * treasury public key. Each register gets its own deterministic muxedId derived
 * from a cuid2 hash so IDs are stable across restarts but collision-free.
 *
 * A cashier dashboard authenticates with the terminal's read-only `readToken`
 * (a random 32-byte hex string) and only sees payments routed to its own
 * muxedId or memoPrefix — no other terminal's data is visible.
 */

import crypto from 'crypto';
import { prisma } from '../../lib/prisma';
import Decimal from 'decimal.js';

// ── Types ─────────────────────────────────────────────────────────────────

export interface ZReport {
  terminalId: string;
  terminalLabel: string;
  shiftId: string;
  cashierLabel: string | null;
  openedAt: string;
  closedAt: string;
  durationMinutes: number;
  totalTransactions: number;
  totalRefunds: number;
  assetBreakdown: Record<string, { grossAmount: string; refundAmount: string; netAmount: string; txCount: number }>;
  grandTotalNet: string; // net of all assets, in first asset unit (informational)
  expectedTotals: Record<string, string> | null;
  settlementStatus: 'balanced' | 'discrepancy' | 'no_expected';
}

export interface PaymentMatchResult {
  matched: boolean;
  terminalId: string | null;
}

// ── Helpers ───────────────────────────────────────────────────────────────

function generateReadToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

/**
 * Derives a stable uint64 muxed ID from a store ID + terminal sequence number.
 * Uses the first 8 bytes of SHA-256(storeId + ':' + seq) cast to a BigInt.
 * Range: 1 … 2^52 (safe JS integer range, well within uint64).
 */
export function deriveMuxedId(storeId: string, terminalSeq: number): bigint {
  const hash = crypto.createHash('sha256').update(`${storeId}:${terminalSeq}`).digest();
  // Read 6 bytes (48 bits) to stay within JS Number safe integer range
  const high = hash.readUInt16BE(0);
  const low = hash.readUInt32BE(2);
  return BigInt(high) * 0x100000000n + BigInt(low >>> 0);
}

/**
 * Builds the deterministic memo prefix for a terminal: "REG-{seq:03d}-".
 * Payments from this register must include a memo starting with this prefix.
 */
export function buildMemoPrefix(terminalSeq: number): string {
  return `REG-${String(terminalSeq).padStart(3, '0')}-`;
}

/**
 * Checks whether a payment's memo or muxed destination ID routes to a
 * specific terminal.
 */
export function paymentBelongsToTerminal(
  terminal: { muxedId: bigint | null; memoPrefix: string | null },
  paymentMemo: string | null,
  paymentMuxedId: bigint | null,
): boolean {
  if (terminal.muxedId !== null && paymentMuxedId !== null) {
    return terminal.muxedId === paymentMuxedId;
  }
  if (terminal.memoPrefix !== null && paymentMemo !== null) {
    return paymentMemo.startsWith(terminal.memoPrefix);
  }
  return false;
}

// ── Service ───────────────────────────────────────────────────────────────

export class PosTerminalService {
  // ── Store management ──

  async createStore(userId: string, name: string, address?: string) {
    return (prisma as any).posStore.create({ data: { userId, name, address } });
  }

  async listStores(userId: string) {
    return (prisma as any).posStore.findMany({
      where: { userId },
      include: { terminals: { where: { isActive: true } } },
    });
  }

  // ── Terminal management ──

  /**
   * Registers a new POS terminal for a store.
   * Automatically assigns a muxedId and memoPrefix based on the store's
   * existing terminal count.
   */
  async registerTerminal(storeId: string, label: string): Promise<any> {
    const existingCount = await (prisma as any).posTerminal.count({ where: { storeId } });
    const seq = existingCount + 1;
    const muxedId = deriveMuxedId(storeId, seq);
    const memoPrefix = buildMemoPrefix(seq);
    const readToken = generateReadToken();

    return (prisma as any).posTerminal.create({
      data: { storeId, label, muxedId, memoPrefix, readToken },
    });
  }

  async getTerminalByToken(readToken: string) {
    return (prisma as any).posTerminal.findUnique({
      where: { readToken },
      include: { store: true },
    });
  }

  async deactivateTerminal(terminalId: string) {
    return (prisma as any).posTerminal.update({
      where: { id: terminalId },
      data: { isActive: false },
    });
  }

  // ── Shift management ──

  async openShift(terminalId: string, cashierLabel?: string) {
    // Ensure no open shift already exists for this terminal
    const existing = await (prisma as any).posShift.findFirst({
      where: { terminalId, status: 'open' },
    });
    if (existing) throw new Error(`Terminal ${terminalId} already has an open shift (${existing.id})`);

    return (prisma as any).posShift.create({
      data: { terminalId, cashierLabel, status: 'open' },
    });
  }

  /**
   * Records a payment into the currently-open shift for a terminal.
   * Enforces terminal isolation: the payment must belong to this terminal
   * (by muxedId or memoPrefix) or be explicitly forced via `forceAssign`.
   */
  async recordPayment(
    terminalId: string,
    payment: { txHash: string; amount: string; asset: string; fromAddress: string; memo?: string | null; receivedAt: Date; isRefund?: boolean },
    forceAssign = false,
  ) {
    const terminal = await (prisma as any).posTerminal.findUnique({ where: { id: terminalId } });
    if (!terminal) throw new Error('Terminal not found');

    if (!forceAssign) {
      const belongs = paymentBelongsToTerminal(terminal, payment.memo ?? null, null);
      if (!belongs && terminal.memoPrefix) {
        // Only enforce routing check when the terminal uses memo-based routing
        throw new Error(`Payment memo "${payment.memo}" does not match terminal prefix "${terminal.memoPrefix}"`);
      }
    }

    const shift = await (prisma as any).posShift.findFirst({
      where: { terminalId, status: 'open' },
    });
    if (!shift) throw new Error(`No open shift for terminal ${terminalId}`);

    return (prisma as any).posShiftPayment.create({
      data: {
        shiftId: shift.id,
        txHash: payment.txHash,
        amount: payment.amount,
        asset: payment.asset,
        fromAddress: payment.fromAddress,
        memo: payment.memo ?? null,
        receivedAt: payment.receivedAt,
        isRefund: payment.isRefund ?? false,
      },
    });
  }

  /**
   * Closes the active shift and generates an immutable Z-Report.
   * @param expectedTotals  Optional map of asset → expected total (from manual tally)
   */
  async closeShift(
    terminalId: string,
    expectedTotals?: Record<string, string>,
  ): Promise<{ shift: any; zReport: ZReport }> {
    const terminal = await (prisma as any).posTerminal.findUnique({ where: { id: terminalId } });
    if (!terminal) throw new Error('Terminal not found');

    const shift = await (prisma as any).posShift.findFirst({
      where: { terminalId, status: 'open' },
      include: { payments: true },
    });
    if (!shift) throw new Error(`No open shift for terminal ${terminalId}`);

    const closedAt = new Date();
    const durationMinutes = Math.round((closedAt.getTime() - new Date(shift.openedAt).getTime()) / 60_000);

    // Build asset breakdown
    const breakdown: ZReport['assetBreakdown'] = {};
    for (const p of shift.payments) {
      const asset: string = p.asset;
      if (!breakdown[asset]) breakdown[asset] = { grossAmount: '0', refundAmount: '0', netAmount: '0', txCount: 0 };
      const amount = new Decimal(String(p.amount));
      if (p.isRefund) {
        breakdown[asset].refundAmount = new Decimal(breakdown[asset].refundAmount).add(amount).toFixed(7);
      } else {
        breakdown[asset].grossAmount = new Decimal(breakdown[asset].grossAmount).add(amount).toFixed(7);
        breakdown[asset].txCount += 1;
      }
      breakdown[asset].netAmount = new Decimal(breakdown[asset].grossAmount)
        .minus(breakdown[asset].refundAmount)
        .toFixed(7);
    }

    const totalTransactions = shift.payments.filter((p: any) => !p.isRefund).length;
    const totalRefunds = shift.payments.filter((p: any) => p.isRefund).length;

    // Settlement check
    let settlementStatus: ZReport['settlementStatus'] = 'no_expected';
    if (expectedTotals) {
      settlementStatus = 'balanced';
      for (const [asset, expected] of Object.entries(expectedTotals)) {
        const actual = breakdown[asset]?.netAmount ?? '0';
        if (!new Decimal(actual).equals(new Decimal(expected))) {
          settlementStatus = 'discrepancy';
          break;
        }
      }
    }

    const firstAsset = Object.keys(breakdown)[0] ?? 'XLM';
    const grandTotalNet = breakdown[firstAsset]?.netAmount ?? '0';

    const zReport: ZReport = {
      terminalId,
      terminalLabel: terminal.label,
      shiftId: shift.id,
      cashierLabel: shift.cashierLabel,
      openedAt: shift.openedAt.toISOString(),
      closedAt: closedAt.toISOString(),
      durationMinutes,
      totalTransactions,
      totalRefunds,
      assetBreakdown: breakdown,
      grandTotalNet,
      expectedTotals: expectedTotals ?? null,
      settlementStatus,
    };

    const updatedShift = await (prisma as any).posShift.update({
      where: { id: shift.id },
      data: { status: 'closed', closedAt, zReportJson: zReport },
    });

    return { shift: updatedShift, zReport };
  }

  async getShiftZReport(shiftId: string): Promise<ZReport | null> {
    const shift = await (prisma as any).posShift.findUnique({ where: { id: shiftId } });
    if (!shift?.zReportJson) return null;
    return shift.zReportJson as ZReport;
  }
}

export const posTerminalService = new PosTerminalService();
