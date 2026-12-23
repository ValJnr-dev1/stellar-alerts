import React from 'react';
import { classifyMemo, isMissingMemo, type MemoCategory } from '@stellar-alerts/shared';

const CATEGORY_BADGE_CLASS: Record<MemoCategory, string> = {
  Retainer: 'bg-indigo-500/10 text-indigo-300 border-indigo-500/30',
  Milestone: 'bg-amber-500/10 text-amber-300 border-amber-500/30',
  Untagged: 'bg-slate-700/40 text-slate-400 border-slate-600/40',
};

interface InvoiceMatchBadgeProps {
  memo: string | null | undefined;
}

/**
 * Renders a payment's memo as a filterable classification pill (#1080):
 * the normalized invoice reference when one was parsed, the keyword-based
 * category (`Retainer`/`Milestone`/`Untagged`), and a distinct "Missing
 * Memo" state when the memo is blank entirely.
 */
export const InvoiceMatchBadge: React.FC<InvoiceMatchBadgeProps> = ({ memo }) => {
  if (isMissingMemo(memo)) {
    return (
      <span
        data-testid="invoice-match-badge"
        data-invoice-state="missing"
        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-medium bg-slate-800/60 text-slate-500 border border-slate-700/50"
      >
        Missing Memo
      </span>
    );
  }

  const { invoiceRef, category } = classifyMemo(memo);

  return (
    <span className="inline-flex items-center gap-1.5 flex-wrap" data-testid="invoice-match-badge" data-invoice-state="tagged">
      {invoiceRef && (
        <span
          data-testid="invoice-ref-pill"
          className="px-2 py-0.5 rounded-md text-[10px] font-mono font-semibold bg-cyan-500/10 text-cyan-300 border border-cyan-500/30"
        >
          {invoiceRef}
        </span>
      )}
      <span
        data-testid="invoice-category-pill"
        className={`px-2 py-0.5 rounded-md text-[10px] font-medium border ${CATEGORY_BADGE_CLASS[category]}`}
      >
        {category}
      </span>
    </span>
  );
};
