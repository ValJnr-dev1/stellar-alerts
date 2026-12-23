import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BACKTEST_NOISY_THRESHOLD_PER_DAY,
  RuleBacktestDrawer,
  toFilterRuleGroup,
} from './RuleBacktestDrawer';
import type { ConditionGroup, RuleASTSchema } from './VisualRuleBuilder';
import { WorkspaceModeProvider, type WorkspaceSummary } from '@/lib/workspace-mode';

vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { accessToken: 'test-token', user: { name: 'Alex' } } }),
}));

const WORKSPACE: WorkspaceSummary = {
  id: 'ws_business',
  name: 'Acme Business',
  type: 'business',
  status: 'active',
  memberId: 'mem_1',
  membershipRole: 'owner',
  grantedExperiences: ['merchant'],
  permissions: ['rules:read'],
};

const SCHEMA: RuleASTSchema = {
  version: '1.0',
  title: 'Large USDC transfers',
  root: {
    id: 'root',
    type: 'group',
    logic: 'AND',
    children: [{ id: 'c1', field: 'amount', operator: 'gt', value: '1000' }],
  },
};

function renderDrawer(isOpen = true, onClose = vi.fn()) {
  return render(
    <WorkspaceModeProvider initialWorkspaces={[WORKSPACE]}>
      <RuleBacktestDrawer schema={SCHEMA} isOpen={isOpen} onClose={onClose} />
    </WorkspaceModeProvider>,
  );
}

describe('toFilterRuleGroup', () => {
  it('converts a flat AND group of conditions', () => {
    const group: ConditionGroup = {
      id: 'g1',
      type: 'group',
      logic: 'AND',
      children: [
        { id: 'c1', field: 'sender', operator: 'neq', value: 'GABC' },
        { id: 'c2', field: 'amount', operator: 'gte', value: '100' },
      ],
    };
    expect(toFilterRuleGroup(group)).toEqual({
      operator: 'AND',
      rules: [
        { field: 'fromAddress', operator: 'ne', value: 'GABC' },
        { field: 'amount', operator: 'gte', value: '100' },
      ],
    });
  });

  it('converts a nested group recursively', () => {
    const group: ConditionGroup = {
      id: 'g1',
      type: 'group',
      logic: 'OR',
      children: [
        {
          id: 'g2',
          type: 'group',
          logic: 'AND',
          children: [{ id: 'c1', field: 'memo', operator: 'contains', value: 'invoice' }],
        },
      ],
    };
    expect(toFilterRuleGroup(group)).toEqual({
      operator: 'OR',
      rules: [
        {
          operator: 'AND',
          rules: [{ field: 'memo', operator: 'contains', value: 'invoice' }],
        },
      ],
    });
  });
});

describe('RuleBacktestDrawer', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  it('renders nothing when closed', () => {
    const { container } = renderDrawer(false);
    expect(container.querySelector('[data-testid="rule-backtest-drawer"]')).toBeNull();
  });

  it('runs the backtest and renders the report', async () => {
    (fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        report: {
          totalEvaluated: 1000,
          totalMatches: 3,
          averageMatchesPerDay: 0.1,
          hourlyDistribution: new Array(24).fill(0),
          sampleMatches: [
            {
              paymentId: 'pay-1',
              txHash: 'tx-1',
              asset: 'XLM',
              amount: '1500',
              fromAddress: 'GSENDER1',
              memo: null,
              receivedAt: '2026-01-01T00:00:00.000Z',
            },
          ],
        },
      }),
    });

    renderDrawer();
    fireEvent.click(screen.getByTestId('rule-backtest-run'));

    expect(await screen.findByTestId('rule-backtest-report')).toBeInTheDocument();
    expect(screen.getByTestId('rule-backtest-matched')).toHaveTextContent('3');
    expect(screen.getByTestId('rule-backtest-sample-pay-1')).toBeInTheDocument();
    expect(screen.queryByTestId('rule-backtest-noisy-warning')).toBeNull();

    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining('/alert-rules/backtest'),
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ 'x-workspace-id': 'ws_business' }),
      }),
    );
    const body = JSON.parse((fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1].body);
    expect(body.rule.conditions).toEqual({
      operator: 'AND',
      rules: [{ field: 'amount', operator: 'gt', value: '1000' }],
    });
  });

  it('shows an empty state when nothing matched', async () => {
    (fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        report: {
          totalEvaluated: 500,
          totalMatches: 0,
          averageMatchesPerDay: 0,
          hourlyDistribution: new Array(24).fill(0),
          sampleMatches: [],
        },
      }),
    });

    renderDrawer();
    fireEvent.click(screen.getByTestId('rule-backtest-run'));

    expect(await screen.findByTestId('rule-backtest-empty')).toBeInTheDocument();
  });

  it('shows the noisy-rule warning once the threshold is reached', async () => {
    (fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        report: {
          totalEvaluated: 10_000,
          totalMatches: 150,
          averageMatchesPerDay: BACKTEST_NOISY_THRESHOLD_PER_DAY,
          hourlyDistribution: new Array(24).fill(0),
          sampleMatches: [],
        },
      }),
    });

    renderDrawer();
    fireEvent.click(screen.getByTestId('rule-backtest-run'));

    expect(await screen.findByTestId('rule-backtest-noisy-warning')).toBeInTheDocument();
  });

  it('shows an error message when the request fails', async () => {
    (fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: false,
      json: async () => ({ error: { message: 'Backtest range exceeds limit' } }),
    });

    renderDrawer();
    fireEvent.click(screen.getByTestId('rule-backtest-run'));

    expect(await screen.findByText('Backtest range exceeds limit')).toBeInTheDocument();
  });

  it('closes via the close button', () => {
    const onClose = vi.fn();
    renderDrawer(true, onClose);
    fireEvent.click(screen.getByTestId('rule-backtest-close'));
    expect(onClose).toHaveBeenCalled();
  });
});
