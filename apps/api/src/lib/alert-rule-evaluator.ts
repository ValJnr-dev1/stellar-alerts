import { FilterRuleGroup, PaymentContext, evaluateRuleGroup } from './rules-engine';

/**
 * A normalized payment event, independent of the Horizon/Soroban record
 * shape it originated from. Everything the evaluator needs to decide
 * whether a persisted AlertRule fires.
 */
export interface NormalizedPaymentEvent {
  paymentId: string;
  txHash: string;
  walletId: string;
  userId: string;
  amount: number | string;
  asset: string;
  assetIssuer?: string | null;
  fromAddress: string;
  memo?: string | null;
  receivedAt: string;
}

/**
 * The subset of the persisted AlertRule row the evaluator reasons about.
 * Kept as a plain interface (rather than importing the generated Prisma
 * type) so this module has no runtime dependency on the Prisma client and
 * stays trivially unit-testable.
 */
export interface AlertRuleRecord {
  id: string;
  userId: string;
  walletId: string | null;
  name?: string | null;
  assets: string[];
  minAmount: number | string | null;
  maxAmount?: number | string | null;
  memo?: string | null;
  channels?: string[];
  conditions: FilterRuleGroup | null;
  version?: number;
  isActive: boolean;
}

/** A rule with no walletId applies across all of the user's wallets. */
export function ruleAppliesToWallet(rule: AlertRuleRecord, walletId: string): boolean {
  return rule.walletId === null || rule.walletId === undefined || rule.walletId === walletId;
}

/** An empty (or absent) assets list means "match any asset". */
export function ruleAppliesToAsset(rule: AlertRuleRecord, asset: string): boolean {
  return !rule.assets || rule.assets.length === 0 || rule.assets.includes(asset);
}

/** A null/undefined minAmount means "no minimum threshold". Boundary is inclusive (>=). */
export function meetsMinimumAmount(rule: AlertRuleRecord, amount: number | string): boolean {
  if (rule.minAmount === null || rule.minAmount === undefined) return true;
  return Number(amount) >= Number(rule.minAmount);
}

/** A null/undefined maxAmount means "no maximum threshold". Boundary is inclusive (<=). */
export function meetsMaximumAmount(rule: AlertRuleRecord, amount: number | string): boolean {
  if (rule.maxAmount === null || rule.maxAmount === undefined) return true;
  return Number(amount) <= Number(rule.maxAmount);
}

/** A null/undefined or empty memo condition matches any memo. Case-insensitive substring match. */
export function ruleAppliesToMemo(rule: AlertRuleRecord, memo?: string | null): boolean {
  if (!rule.memo || rule.memo.trim() === '') return true;
  if (!memo) return false;
  return memo.toLowerCase().includes(rule.memo.toLowerCase());
}

/**
 * Evaluates a single AlertRule against a normalized payment event. Inactive
 * rules never match, regardless of their other conditions.
 */
export function matchesAlertRule(rule: AlertRuleRecord, event: NormalizedPaymentEvent): boolean {
  if (!rule.isActive) return false;
  if (!ruleAppliesToWallet(rule, event.walletId)) return false;
  if (!ruleAppliesToAsset(rule, event.asset)) return false;
  if (!meetsMinimumAmount(rule, event.amount)) return false;
  if (!meetsMaximumAmount(rule, event.amount)) return false;
  if (!ruleAppliesToMemo(rule, event.memo)) return false;

  if (rule.conditions) {
    const context: PaymentContext = {
      amount: event.amount,
      asset: event.asset,
      fromAddress: event.fromAddress,
      memo: event.memo ?? null,
    };
    if (!evaluateRuleGroup(rule.conditions, context)) return false;
  }

  return true;
}

/** Returns the subset of `rules` that match `event`, preserving input order. */
export function evaluateAlertRules(
  rules: AlertRuleRecord[],
  event: NormalizedPaymentEvent,
): AlertRuleRecord[] {
  return rules.filter((rule) => matchesAlertRule(rule, event));
}

export interface AlertRuleEvaluationResult {
  /** IDs of every active rule that matched this event. */
  matchedRuleIds: string[];
  /** True if a notification job was newly enqueued for this event. */
  enqueued: boolean;
  /** Deterministic per-rule explanations for diagnostics. */
  traces: AlertRuleDecisionTrace[];
}

export type AlertRuleTraceReasonCode =
  | 'MATCHED'
  | 'RULE_DISABLED'
  | 'UNSUPPORTED_EVENT'
  | 'WALLET_MISMATCH'
  | 'ASSET_MISMATCH'
  | 'MIN_AMOUNT_NOT_MET'
  | 'MAX_AMOUNT_NOT_MET'
  | 'MEMO_MISMATCH'
  | 'CONDITION_MISMATCH'
  | 'MALFORMED_CONDITION';

export interface AlertRuleDecisionTrace {
  ruleId: string;
  ruleVersion: number;
  paymentId: string;
  txHash: string;
  walletId: string;
  matched: boolean;
  reasonCodes: AlertRuleTraceReasonCode[];
  evaluatedAt: string;
}

export interface AlertRuleEvaluatorDeps {
  /** Loads the candidate rules for the event's user (typically all of them; filtering happens here). */
  findRules: (userId: string) => Promise<AlertRuleRecord[]>;
  /** True if this paymentId already has a recorded dispatch (duplicate delivery guard). */
  hasDispatched: (paymentId: string) => Promise<boolean>;
  /** Persists the idempotency record for this paymentId and its matched rule IDs. */
  recordDispatch: (paymentId: string, matchedRuleIds: string[]) => Promise<void>;
  /** Enqueues exactly one notification job for the matched event. */
  enqueueAlert: (event: NormalizedPaymentEvent) => Promise<unknown>;
  /** Persists one bounded diagnostic trace per evaluated rule. Collection failures must be isolated. */
  recordTrace?: (trace: AlertRuleDecisionTrace) => Promise<void>;
  /** Optional workspace id for traces and workspace-scoped authorization. */
  workspaceId?: string;
}

export function explainAlertRule(
  rule: AlertRuleRecord,
  event: NormalizedPaymentEvent,
): AlertRuleDecisionTrace {
  const reasonCodes: AlertRuleTraceReasonCode[] = [];
  const invalidAmount = Number.isNaN(Number(event.amount));

  if (!event.paymentId || !event.txHash || !event.walletId || invalidAmount) {
    reasonCodes.push('UNSUPPORTED_EVENT');
  }
  if (!rule.isActive) reasonCodes.push('RULE_DISABLED');
  if (!ruleAppliesToWallet(rule, event.walletId)) reasonCodes.push('WALLET_MISMATCH');
  if (!ruleAppliesToAsset(rule, event.asset)) reasonCodes.push('ASSET_MISMATCH');
  if (!meetsMinimumAmount(rule, event.amount)) reasonCodes.push('MIN_AMOUNT_NOT_MET');
  if (!meetsMaximumAmount(rule, event.amount)) reasonCodes.push('MAX_AMOUNT_NOT_MET');
  if (!ruleAppliesToMemo(rule, event.memo)) reasonCodes.push('MEMO_MISMATCH');

  if (rule.conditions) {
    try {
      const context: PaymentContext = {
        amount: event.amount,
        asset: event.asset,
        fromAddress: event.fromAddress,
        memo: event.memo ?? null,
      };
      if (!evaluateRuleGroup(rule.conditions, context)) reasonCodes.push('CONDITION_MISMATCH');
    } catch {
      reasonCodes.push('MALFORMED_CONDITION');
    }
  }

  const matched = reasonCodes.length === 0;
  if (matched) reasonCodes.push('MATCHED');

  return {
    ruleId: rule.id,
    ruleVersion: rule.version ?? 1,
    paymentId: event.paymentId,
    txHash: event.txHash,
    walletId: event.walletId,
    matched,
    reasonCodes,
    evaluatedAt: new Date().toISOString(),
  };
}

/**
 * Loads a user's persisted AlertRules, evaluates them against `event`, and
 * enqueues a single notification job if any rule matches — skipping
 * dispatch entirely when no rule matches, and skipping re-dispatch when
 * this exact payment was already processed (duplicate event delivery).
 */
export async function evaluateAndDispatch(
  event: NormalizedPaymentEvent,
  deps: AlertRuleEvaluatorDeps,
): Promise<AlertRuleEvaluationResult> {
  const rules = await deps.findRules(event.userId);
  const matched = evaluateAlertRules(rules, event);
  const traces = rules.map((rule) => explainAlertRule(rule, event));

  if (deps.recordTrace) {
    await Promise.allSettled(traces.map(async (trace) => {
      try {
        await deps.recordTrace!(trace);
      } catch (error) {
        console.error('[AlertRuleEvaluator] Decision trace collection failed', {
          ruleId: trace.ruleId,
          paymentId: trace.paymentId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }));
  }

  if (matched.length === 0) {
    return { matchedRuleIds: [], enqueued: false, traces };
  }

  const matchedRuleIds = matched.map((rule) => rule.id);

  if (await deps.hasDispatched(event.paymentId)) {
    return { matchedRuleIds, enqueued: false, traces };
  }

  await deps.recordDispatch(event.paymentId, matchedRuleIds);
  await deps.enqueueAlert(event);

  return { matchedRuleIds, enqueued: true, traces };
}
