import type { CounterpartyRiskResult } from '../../analytics/counterparty-risk.service';

export interface RiskScoreRuleConfig {
  id: string;
  name: string;
  /** Minimum score that raises an alert. Defaults to 1, so any flagged link alerts. */
  minScore?: number;
}

export interface RiskScoreAlertPayload {
  ruleId: string;
  ruleName: string;
  severity: 'critical';
  title: string;
  message: string;
  risk: {
    target: string;
    score: number;
    distance: 0 | 1 | 2;
    flaggedAddresses: string[];
    truncated: boolean;
  };
}

export interface RiskScoreRuleEvaluation {
  matched: boolean;
  alert: RiskScoreAlertPayload | null;
  reason?: string;
}

const DISTANCE_LABEL: Record<0 | 1 | 2, string> = {
  0: 'the account itself is flagged',
  1: 'direct counterparty link to a flagged account',
  2: 'indirect (2-hop) link to a flagged account',
};

export class RiskScoreRule {
  constructor(readonly config: RiskScoreRuleConfig) {}

  evaluate(result: CounterpartyRiskResult): RiskScoreRuleEvaluation {
    const minScore = this.config.minScore ?? 1;
    if (result.distance === null) {
      return { matched: false, alert: null, reason: 'no flagged link within two hops' };
    }
    if (result.score < minScore) {
      return { matched: false, alert: null, reason: 'score below threshold' };
    }

    const distance = result.distance;
    const title = 'Critical: counterparty exposure to a flagged account';
    const message = [
      `${title}.`,
      `Account ${result.target} risk score ${result.score}/100 (${DISTANCE_LABEL[distance]}).`,
      `Flagged accounts: ${result.flaggedAddresses.join(', ') || 'none listed'}.`,
      result.truncated ? 'Traversal was truncated by the graph size limits; the score is a lower bound.' : '',
    ]
      .filter(Boolean)
      .join(' ');

    return {
      matched: true,
      alert: {
        ruleId: this.config.id,
        ruleName: this.config.name,
        severity: 'critical',
        title,
        message,
        risk: {
          target: result.target,
          score: result.score,
          distance,
          flaggedAddresses: result.flaggedAddresses,
          truncated: result.truncated,
        },
      },
    };
  }
}
