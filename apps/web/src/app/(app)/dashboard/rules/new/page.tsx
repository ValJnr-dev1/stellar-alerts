'use client';

import { VisualRuleBuilder } from '@/components/rules/VisualRuleBuilder';

export default function NewRulePage() {
  return (
    <div className="space-y-6">
      <div>
        <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-amber-500/10 border border-amber-500/30 text-amber-300 text-xs font-semibold mb-3">
          Detection Engineering
        </div>
        <h1 className="text-3xl font-extrabold text-white tracking-tight">Visual Alert Rule Builder</h1>
        <p className="text-gray-400 text-sm mt-1 max-w-2xl">
          Compose nested AND/OR alert conditions, dry-run them against recent ledger transactions, and export rule schemas.
        </p>
      </div>

      <VisualRuleBuilder />
    </div>
  );
}
