import React from 'react';
import { CURRENCY_OPTIONS } from './currency';
import { useCurrencyPreference } from './CurrencyPreference';

/** Compact, uncluttered top header for the dashboard. */
export const DashboardHeader: React.FC = () => {
  const { currency, setCurrency } = useCurrencyPreference();
  return (
    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-2 border-b border-white/10">
      <div className="space-y-1">
        <div className="flex items-center gap-2.5 flex-wrap">
          <h1 className="text-2xl sm:text-3xl font-extrabold text-white tracking-tight">
            Payments Overview
          </h1>
          <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-emerald-500/10 border border-emerald-500/25 text-emerald-400 text-[11px] font-semibold">
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
            Live
          </span>
        </div>
        <p className="text-gray-400 text-sm">
          Track incoming Stellar payments, manage watched wallets, and export clean history.
        </p>
      </div>

      <label className="flex items-center gap-2.5 text-xs font-medium text-slate-400 shrink-0">
        <span>Currency</span>
        <select
          aria-label="Display currency"
          data-testid="dashboard-currency-select"
          value={currency}
          onChange={(event) => setCurrency(event.target.value as typeof currency)}
          className="rounded-xl border border-white/10 bg-[#0d0d16] px-3 py-2 text-xs font-semibold text-white hover:border-cyan-500/40 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400 transition-colors cursor-pointer"
        >
          {CURRENCY_OPTIONS.map((option) => (
            <option key={option.code} value={option.code}>
              {option.label}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
};
