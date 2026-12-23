'use client';

import React from 'react';
import type { IssuerRiskLevel } from '../../types/issuer-risk';

interface AssetIssuerRiskBadgeProps {
  riskLevel: IssuerRiskLevel;
  assetCode: string;
  /** Whether to show the full tooltip on hover. Defaults to true. */
  showTooltip?: boolean;
  /** Compact mode — show only the coloured dot, no text label. */
  compact?: boolean;
}

const RISK_CONFIG: Record<
  IssuerRiskLevel,
  { label: string; dot: string; badge: string; tooltip: string }
> = {
  IMMUTABLE: {
    label: 'Immutable',
    dot: 'bg-emerald-400',
    badge: 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30',
    tooltip:
      'AUTH_IMMUTABLE is set. The issuer cannot change flags, freeze trustlines, or enable clawback. Your holdings are protected.',
  },
  STANDARD: {
    label: 'Standard',
    dot: 'bg-blue-400',
    badge: 'bg-blue-500/10 text-blue-300 border-blue-500/30',
    tooltip:
      'No special risk flags are set on this issuer. Normal issued asset — no current freeze or clawback capability.',
  },
  REVOCABLE: {
    label: 'Revocable',
    dot: 'bg-amber-400',
    badge: 'bg-amber-500/10 text-amber-300 border-amber-500/30',
    tooltip:
      'AUTH_REVOCABLE is set. The issuer can freeze your trustline at any time, preventing you from sending or trading this asset.',
  },
  CLAWBACK: {
    label: 'Clawback Risk',
    dot: 'bg-red-400',
    badge: 'bg-red-500/10 text-red-300 border-red-500/30',
    tooltip:
      'AUTH_CLAWBACK_ENABLED is set. The issuer can reclaim (clawback) tokens directly from your wallet without your consent.',
  },
};

export const AssetIssuerRiskBadge: React.FC<AssetIssuerRiskBadgeProps> = ({
  riskLevel,
  assetCode,
  showTooltip = true,
  compact = false,
}) => {
  const config = RISK_CONFIG[riskLevel] ?? RISK_CONFIG.STANDARD;

  if (compact) {
    return (
      <span
        data-testid={`issuer-risk-dot-${assetCode}`}
        className="relative group inline-flex items-center"
        title={showTooltip ? config.tooltip : undefined}
      >
        <span
          className={`inline-block w-2 h-2 rounded-full ${config.dot}`}
          aria-label={`${assetCode} issuer risk: ${config.label}`}
        />
        {showTooltip && (
          <span className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 z-50 w-56 rounded-lg bg-slate-900 border border-slate-700 px-3 py-2 text-xs text-slate-200 shadow-xl opacity-0 group-hover:opacity-100 transition-opacity duration-150 whitespace-normal">
            <span className="font-semibold">{assetCode} · {config.label}</span>
            <br />
            {config.tooltip}
          </span>
        )}
      </span>
    );
  }

  return (
    <span
      data-testid={`issuer-risk-badge-${assetCode}`}
      className="relative group inline-flex items-center gap-1.5"
    >
      <span
        className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-semibold border ${config.badge}`}
      >
        <span className={`w-1.5 h-1.5 rounded-full ${config.dot}`} />
        {config.label}
      </span>
      {showTooltip && (
        <span className="pointer-events-none absolute left-full ml-2 top-1/2 -translate-y-1/2 z-50 w-60 rounded-lg bg-slate-900 border border-slate-700 px-3 py-2 text-xs text-slate-200 shadow-xl opacity-0 group-hover:opacity-100 transition-opacity duration-150 whitespace-normal">
          <span className="font-semibold block mb-1">{assetCode} Issuer Risk</span>
          {config.tooltip}
        </span>
      )}
    </span>
  );
};
