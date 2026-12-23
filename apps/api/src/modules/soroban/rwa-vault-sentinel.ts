/**
 * RWA Vault Sentinel (#1031)
 *
 * Tracks tokenized treasury / Real-World Asset vault contracts for:
 *  - per-ledger NAV share price drift (totalAssets / totalSupply), alerting
 *    on a negative repricing beyond a configurable threshold;
 *  - a redemption queue backlog growing faster than the vault's liquid
 *    (stablecoin) reserve can cover;
 *  - a compliance allowlist/freeze-list mutation, reported instantly since a
 *    single freeze can be time-sensitive for the affected holder.
 *
 * Mirrors the DaoGovernanceSentinel pattern: a pure, DB-free class that
 * consumes normalized events and dispatches alerts to subscribers.
 */

export interface RwaVaultSentinelConfig {
  /** Negative NAV drift, in basis points, that raises a WARNING. */
  navDropWarningBps: number;
  /** Negative NAV drift, in basis points, that raises a CRITICAL alert. */
  navDropCriticalBps: number;
  /** queued redemptions / liquid reserve ratio that raises a WARNING. */
  redemptionLiquidityWarningRatio: number;
  /** queued redemptions / liquid reserve ratio that raises a CRITICAL alert. */
  redemptionLiquidityCriticalRatio: number;
}

export const RWA_VAULT_SENTINEL_DEFAULTS: RwaVaultSentinelConfig = {
  navDropWarningBps: 50,
  navDropCriticalBps: 200,
  redemptionLiquidityWarningRatio: 0.8,
  redemptionLiquidityCriticalRatio: 1,
};

export type RwaVaultSeverity = 'INFO' | 'WARNING' | 'CRITICAL';

interface RwaVaultEventBase {
  contractId: string;
  ledgerSeq: number;
  txHash: string;
  /** Ledger close time, epoch milliseconds. */
  timestampMs: number;
}

export interface NavUpdateEvent extends RwaVaultEventBase {
  kind: 'nav_update';
  totalAssets: bigint | string | number;
  totalSupply: bigint | string | number;
}

export interface RedemptionQueueUpdateEvent extends RwaVaultEventBase {
  kind: 'redemption_queue_update';
  queuedRedemptions: bigint | string | number;
  liquidReserve: bigint | string | number;
}

export interface ComplianceFreezeEvent extends RwaVaultEventBase {
  kind: 'compliance_freeze';
  address: string;
  /** `true` when the address was added to the freeze list, `false` when removed. */
  frozen: boolean;
}

export type RwaVaultEvent = NavUpdateEvent | RedemptionQueueUpdateEvent | ComplianceFreezeEvent;

export type RwaVaultAlertType = 'NAV_DRIFT' | 'REDEMPTION_LIQUIDITY' | 'COMPLIANCE_FREEZE';

export interface RwaVaultAlert {
  type: RwaVaultAlertType;
  severity: RwaVaultSeverity;
  contractId: string;
  ledgerSeq: number;
  txHash: string;
  sharePrice?: number;
  previousSharePrice?: number;
  driftBps?: number;
  liquidityRatio?: number;
  address?: string;
  frozen?: boolean;
  summary: string;
  timestamp: string;
}

export type RwaVaultAlertHandler = (alert: RwaVaultAlert) => void | Promise<void>;

interface VaultState {
  lastSharePrice?: number;
}

function toSafeNumber(value: bigint | string | number): number {
  const raw = typeof value === 'bigint' ? Number(value) : typeof value === 'string' ? Number(value) : value;
  if (!Number.isFinite(raw)) throw new Error('Invalid vault value');
  return raw;
}

export class RwaVaultSentinel {
  private readonly config: RwaVaultSentinelConfig;
  private readonly vaults = new Map<string, VaultState>();
  private readonly handlers = new Set<RwaVaultAlertHandler>();

  constructor(config: Partial<RwaVaultSentinelConfig> = {}) {
    this.config = { ...RWA_VAULT_SENTINEL_DEFAULTS, ...config };
  }

  public subscribe(handler: RwaVaultAlertHandler): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  public clear(): void {
    this.vaults.clear();
    this.handlers.clear();
  }

  /** The last share price recorded for a vault, or `null` if none has been seen yet. */
  public getLastSharePrice(contractId: string): number | null {
    return this.vaults.get(contractId)?.lastSharePrice ?? null;
  }

  /** `totalAssets / totalSupply`. Throws for a non-positive supply (no shares outstanding). */
  public calculateSharePrice(
    totalAssets: bigint | string | number,
    totalSupply: bigint | string | number
  ): number {
    const assets = toSafeNumber(totalAssets);
    const supply = toSafeNumber(totalSupply);
    if (supply <= 0) throw new Error('Vault total supply must be positive');
    if (assets < 0) throw new Error('Vault total assets cannot be negative');
    return assets / supply;
  }

  /**
   * Change from `previousPrice` to `currentPrice`, in basis points. Negative
   * when the share price dropped.
   */
  public calculateNavDriftBps(previousPrice: number, currentPrice: number): number {
    if (!Number.isFinite(previousPrice) || previousPrice <= 0) {
      throw new Error('Previous share price must be positive');
    }
    return ((currentPrice - previousPrice) / previousPrice) * 10_000;
  }

  /** Classifies a NAV drift. Only a *negative* drift (a drop) is ever WARNING/CRITICAL. */
  public classifyNavDrift(driftBps: number): RwaVaultSeverity {
    if (driftBps >= 0) return 'INFO';
    const drop = Math.abs(driftBps);
    if (drop >= this.config.navDropCriticalBps) return 'CRITICAL';
    if (drop >= this.config.navDropWarningBps) return 'WARNING';
    return 'INFO';
  }

  /**
   * `queuedRedemptions / liquidReserve`. A reserve of zero with any queued
   * redemptions is reported as `Infinity` (no liquidity at all to cover the
   * backlog) rather than throwing, since that is itself the alert-worthy
   * condition, not an invalid input.
   */
  public redemptionLiquidityRatio(
    queuedRedemptions: bigint | string | number,
    liquidReserve: bigint | string | number
  ): number {
    const queued = toSafeNumber(queuedRedemptions);
    const liquid = toSafeNumber(liquidReserve);
    if (queued < 0 || liquid < 0) throw new Error('Redemption queue and liquid reserve cannot be negative');
    if (liquid === 0) return queued > 0 ? Number.POSITIVE_INFINITY : 0;
    return queued / liquid;
  }

  public classifyRedemptionLiquidity(ratio: number): RwaVaultSeverity {
    if (ratio >= this.config.redemptionLiquidityCriticalRatio) return 'CRITICAL';
    if (ratio >= this.config.redemptionLiquidityWarningRatio) return 'WARNING';
    return 'INFO';
  }

  /** Processes one normalized vault event, notifies subscribers and returns the alerts raised. */
  public async processEvent(event: RwaVaultEvent): Promise<RwaVaultAlert[]> {
    let alerts: RwaVaultAlert[];
    switch (event.kind) {
      case 'nav_update':
        alerts = this.onNavUpdate(event);
        break;
      case 'redemption_queue_update':
        alerts = this.onRedemptionQueueUpdate(event);
        break;
      case 'compliance_freeze':
        alerts = this.onComplianceFreeze(event);
        break;
      default:
        alerts = [];
    }

    for (const alert of alerts) await this.dispatch(alert);
    return alerts;
  }

  private onNavUpdate(event: NavUpdateEvent): RwaVaultAlert[] {
    const sharePrice = this.calculateSharePrice(event.totalAssets, event.totalSupply);
    const state = this.vaults.get(event.contractId) ?? {};
    const previousSharePrice = state.lastSharePrice;
    this.vaults.set(event.contractId, { ...state, lastSharePrice: sharePrice });

    if (previousSharePrice === undefined) return [];

    const driftBps = this.calculateNavDriftBps(previousSharePrice, sharePrice);
    const severity = this.classifyNavDrift(driftBps);
    if (severity === 'INFO') return [];

    return [
      {
        type: 'NAV_DRIFT',
        severity,
        contractId: event.contractId,
        ledgerSeq: event.ledgerSeq,
        txHash: event.txHash,
        sharePrice,
        previousSharePrice,
        driftBps,
        summary: `Vault ${event.contractId} NAV share price dropped ${Math.abs(driftBps).toFixed(1)} bps (${previousSharePrice} -> ${sharePrice})`,
        timestamp: new Date(event.timestampMs).toISOString(),
      },
    ];
  }

  private onRedemptionQueueUpdate(event: RedemptionQueueUpdateEvent): RwaVaultAlert[] {
    const liquidityRatio = this.redemptionLiquidityRatio(event.queuedRedemptions, event.liquidReserve);
    const severity = this.classifyRedemptionLiquidity(liquidityRatio);
    if (severity === 'INFO') return [];

    return [
      {
        type: 'REDEMPTION_LIQUIDITY',
        severity,
        contractId: event.contractId,
        ledgerSeq: event.ledgerSeq,
        txHash: event.txHash,
        liquidityRatio,
        summary: Number.isFinite(liquidityRatio)
          ? `Vault ${event.contractId} queued redemptions are ${(liquidityRatio * 100).toFixed(0)}% of liquid reserve`
          : `Vault ${event.contractId} has queued redemptions but zero liquid reserve`,
        timestamp: new Date(event.timestampMs).toISOString(),
      },
    ];
  }

  private onComplianceFreeze(event: ComplianceFreezeEvent): RwaVaultAlert[] {
    return [
      {
        type: 'COMPLIANCE_FREEZE',
        severity: event.frozen ? 'WARNING' : 'INFO',
        contractId: event.contractId,
        ledgerSeq: event.ledgerSeq,
        txHash: event.txHash,
        address: event.address,
        frozen: event.frozen,
        summary: event.frozen
          ? `Vault ${event.contractId} froze transfers for ${event.address}`
          : `Vault ${event.contractId} unfroze transfers for ${event.address}`,
        timestamp: new Date(event.timestampMs).toISOString(),
      },
    ];
  }

  private async dispatch(alert: RwaVaultAlert): Promise<void> {
    for (const handler of this.handlers) await handler(alert);
  }
}
