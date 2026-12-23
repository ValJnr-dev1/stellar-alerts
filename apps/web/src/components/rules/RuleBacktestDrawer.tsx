'use client';

import { useState } from 'react';
import { useSession } from 'next-auth/react';
import { useWorkspaceMode } from '@/lib/workspace-mode';
import type { ConditionGroup, RuleASTSchema } from './VisualRuleBuilder';
import type { RuleCondition } from './ConditionBlock';

const api = process.env.NEXT_PUBLIC_API_BASE_URL || 'http://localhost:3001';

/** Days of history the backtest replays by default (#1132). */
export const BACKTEST_DEFAULT_RANGE_DAYS = 30;
/** Matches/day at or above this is flagged as a noisy rule. */
export const BACKTEST_NOISY_THRESHOLD_PER_DAY = 50;

const FIELD_MAP: Record<RuleCondition['field'], string> = {
  amount: 'amount',
  asset: 'asset',
  sender: 'fromAddress',
  memo: 'memo',
  contractId: 'contractId',
};

const OPERATOR_MAP: Record<RuleCondition['operator'], string> = {
  eq: 'eq',
  neq: 'ne',
  gt: 'gt',
  gte: 'gte',
  lt: 'lt',
  lte: 'lte',
  contains: 'contains',
  in: 'in',
};

interface FilterRuleGroup {
  operator: 'AND' | 'OR';
  rules: (FilterRuleGroup | { field: string; operator: string; value?: string })[];
}

/** Converts the Visual Rule Builder's AST into the backend's `FilterRuleGroup` shape. */
export function toFilterRuleGroup(group: ConditionGroup): FilterRuleGroup {
  return {
    operator: group.logic,
    rules: group.children.map((child) =>
      'type' in child && child.type === 'group'
        ? toFilterRuleGroup(child)
        : {
            field: FIELD_MAP[(child as RuleCondition).field] ?? (child as RuleCondition).field,
            operator: OPERATOR_MAP[(child as RuleCondition).operator] ?? (child as RuleCondition).operator,
            value: (child as RuleCondition).value,
          },
    ),
  };
}

export interface BacktestSampleMatch {
  paymentId: string;
  txHash: string;
  asset: string;
  amount: string;
  fromAddress: string;
  memo: string | null;
  receivedAt: string;
}

export interface BacktestReport {
  totalEvaluated: number;
  totalMatches: number;
  matchRate: number;
  averageMatchesPerDay: number;
  sampleMatches: BacktestSampleMatch[];
  hourlyDistribution: number[];
}

export interface RuleBacktestDrawerProps {
  schema: RuleASTSchema;
  isOpen: boolean;
  onClose: () => void;
  /** Overrides the default last-30-days range; mainly for tests. */
  rangeDays?: number;
}

export function RuleBacktestDrawer({
  schema,
  isOpen,
  onClose,
  rangeDays = BACKTEST_DEFAULT_RANGE_DAYS,
}: RuleBacktestDrawerProps) {
  const { data: session } = useSession();
  const { activeWorkspace } = useWorkspaceMode();
  const token = session?.accessToken;
  const workspaceId = activeWorkspace.id;

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [report, setReport] = useState<BacktestReport | null>(null);

  async function runBacktest() {
    if (!token) return;
    setLoading(true);
    setError('');
    try {
      const to = new Date();
      const from = new Date(to.getTime() - rangeDays * 86_400_000);
      const response = await fetch(`${api}/alert-rules/backtest`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'x-workspace-id': workspaceId,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          rule: {
            name: schema.title,
            conditions: toFilterRuleGroup(schema.root),
          },
          from: from.toISOString(),
          to: to.toISOString(),
          sampleSize: 10,
        }),
      });
      if (!response.ok) {
        const result = await response.json();
        throw new Error(result.error?.message || 'Could not run backtest.');
      }
      const data = await response.json();
      setReport(data.report);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not run backtest.');
    } finally {
      setLoading(false);
    }
  }

  if (!isOpen) return null;

  const isNoisy = (report?.averageMatchesPerDay ?? 0) >= BACKTEST_NOISY_THRESHOLD_PER_DAY;
  const peakHourCount = report ? Math.max(1, ...report.hourlyDistribution) : 1;

  return (
    <div
      data-testid="rule-backtest-drawer"
      className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-sm"
    >
      <div className="w-full max-w-xl h-full bg-[#0a0c16] border-l border-white/10 shadow-2xl flex flex-col p-6 overflow-hidden">
        <div className="flex items-center justify-between pb-4 border-b border-white/10 shrink-0">
          <div>
            <h2 className="text-lg font-extrabold text-white">Backtest against history</h2>
            <p className="text-gray-400 text-xs mt-0.5">
              Dry-run against the last {rangeDays} days of workspace payments. Nothing is saved or
              dispatched.
            </p>
          </div>
          <button type="button" onClick={onClose} data-testid="rule-backtest-close">
            Close
          </button>
        </div>

        <div className="pt-4 shrink-0">
          <button type="button" onClick={runBacktest} disabled={loading} data-testid="rule-backtest-run">
            {loading ? 'Running...' : report ? 'Re-run backtest' : 'Run backtest'}
          </button>
        </div>

        {error && (
          <p role="alert" className="mt-3">
            {error}
          </p>
        )}

        {report && (
          <div className="flex-1 overflow-y-auto space-y-5 pt-4 pr-1" data-testid="rule-backtest-report">
            <div className="grid grid-cols-3 gap-3">
              <div>
                <div className="text-[11px] uppercase text-gray-400">Evaluated</div>
                <div data-testid="rule-backtest-evaluated" className="text-lg font-bold text-white">
                  {report.totalEvaluated}
                </div>
              </div>
              <div>
                <div className="text-[11px] uppercase text-cyan-400">Matched</div>
                <div data-testid="rule-backtest-matched" className="text-lg font-bold text-cyan-300">
                  {report.totalMatches}
                </div>
              </div>
              <div>
                <div className="text-[11px] uppercase text-gray-400">Matches / day</div>
                <div data-testid="rule-backtest-per-day" className="text-lg font-bold text-white">
                  {report.averageMatchesPerDay}
                </div>
              </div>
            </div>

            {isNoisy && (
              <p role="alert" data-testid="rule-backtest-noisy-warning">
                This rule matches {report.averageMatchesPerDay} payments/day on average, at or above
                the {BACKTEST_NOISY_THRESHOLD_PER_DAY}/day noisy-rule threshold. Consider narrowing
                the conditions before activating it.
              </p>
            )}

            <div data-testid="rule-backtest-sparkline" className="flex items-end gap-0.5 h-10">
              {report.hourlyDistribution.map((count, hour) => (
                <div
                  key={hour}
                  data-testid={`rule-backtest-sparkline-hour-${hour}`}
                  title={`${hour}:00 - ${count} matches`}
                  style={{ height: `${Math.max(2, (count / peakHourCount) * 100)}%` }}
                  className="flex-1 bg-cyan-500/60 rounded-sm"
                />
              ))}
            </div>

            <div className="space-y-2">
              <h3 className="text-xs font-bold uppercase text-gray-400">
                Sample matches ({report.sampleMatches.length})
              </h3>
              {report.sampleMatches.length === 0 ? (
                <div data-testid="rule-backtest-empty">No historical payments matched this rule.</div>
              ) : (
                <table data-testid="rule-backtest-sample-table">
                  <thead>
                    <tr>
                      <th scope="col">Amount</th>
                      <th scope="col">Asset</th>
                      <th scope="col">From</th>
                      <th scope="col">Memo</th>
                      <th scope="col">Received</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.sampleMatches.map((match) => (
                      <tr key={match.paymentId} data-testid={`rule-backtest-sample-${match.paymentId}`}>
                        <td>{match.amount}</td>
                        <td>{match.asset}</td>
                        <td>{match.fromAddress}</td>
                        <td>{match.memo ?? ''}</td>
                        <td>{new Date(match.receivedAt).toLocaleString()}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
