import { describe, it, expect } from 'vitest';
import { RiskScoreRule } from '../risk-score.rule';
import type { CounterpartyRiskResult } from '../../../analytics/counterparty-risk.service';

function result(overrides: Partial<CounterpartyRiskResult>): CounterpartyRiskResult {
  return {
    target: 'GTARGET',
    score: 79,
    distance: 1,
    flaggedAddresses: ['GFLAGGED'],
    exposedVolumeStroops: '3000',
    totalVolumeStroops: '10000',
    truncated: false,
    ...overrides,
  };
}

const rule = new RiskScoreRule({ id: 'risk-1', name: 'Counterparty risk' });

describe('RiskScoreRule', () => {
  it('raises a critical alert for a direct flagged link', () => {
    const evaluation = rule.evaluate(result({}));
    expect(evaluation.matched).toBe(true);
    expect(evaluation.alert).toMatchObject({
      ruleId: 'risk-1',
      severity: 'critical',
      title: 'Critical: counterparty exposure to a flagged account',
      risk: { target: 'GTARGET', score: 79, distance: 1, flaggedAddresses: ['GFLAGGED'] },
    });
    expect(evaluation.alert?.message).toContain('79/100');
    expect(evaluation.alert?.message).toContain('direct counterparty link');
  });

  it('raises a critical alert for an indirect 2-hop link', () => {
    const evaluation = rule.evaluate(result({ score: 43, distance: 2 }));
    expect(evaluation.matched).toBe(true);
    expect(evaluation.alert?.message).toContain('indirect (2-hop) link');
  });

  it('does not alert when no flagged account is within two hops', () => {
    const evaluation = rule.evaluate(result({ score: 0, distance: null, flaggedAddresses: [] }));
    expect(evaluation.matched).toBe(false);
    expect(evaluation.reason).toBe('no flagged link within two hops');
  });

  it('respects a configured minimum score', () => {
    const strict = new RiskScoreRule({ id: 'r', name: 'n', minScore: 90 });
    expect(strict.evaluate(result({ score: 79 })).reason).toBe('score below threshold');
  });

  it('notes when traversal was truncated', () => {
    const evaluation = rule.evaluate(result({ truncated: true }));
    expect(evaluation.alert?.message).toContain('lower bound');
  });
});
