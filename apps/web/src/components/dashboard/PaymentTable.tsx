import React, { useState, useMemo, useRef, useEffect } from 'react';
import { PaymentDTO, filterPayments, extractAvailableAssets, classifyMemo, isMissingMemo } from '@stellar-alerts/shared';
import { AddressTruncate } from '@/components/common/AddressTruncate';
import { CopyButton } from '@/components/ui/CopyButton';
import { EmptyState } from '@/components/common/EmptyState';
import { InvoiceMatchBadge } from '@/components/payments/InvoiceMatchBadge';
import { formatAssetAmount } from './currency';
import { useCurrencyPreference } from './CurrencyPreference';
import { useNetwork } from '@/lib/network-context';

type InvoiceFilter = 'ALL' | 'TAGGED' | 'MISSING_MEMO';

interface PaymentTableProps {
  payments: PaymentDTO[];
  isLoading: boolean;
  hasExternalFilters?: boolean;
  onClearFilters?: () => void;
}

export const PaymentTable: React.FC<PaymentTableProps> = ({
  payments = [],
  isLoading,
  hasExternalFilters = false,
  onClearFilters,
}) => {
  const { currency, rates } = useCurrencyPreference();
  const { getExplorerUrl } = useNetwork();
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedAsset, setSelectedAsset] = useState('ALL');
  const [invoiceFilter, setInvoiceFilter] = useState<InvoiceFilter>('ALL');

  // Track the previous payment count to detect newly arrived payments for
  // screen reader announcements via the ARIA live region below.
  const prevPaymentCountRef = useRef(0);
  const [liveAnnouncement, setLiveAnnouncement] = useState('');

  // Extract unique available assets from payments list
  const availableAssets = useMemo(() => {
    return extractAvailableAssets(payments);
  }, [payments]);

  // Client-side filtering logic
  const filteredPayments = useMemo(() => {
    const bySearchAndAsset = filterPayments(payments, searchQuery, selectedAsset);
    if (invoiceFilter === 'ALL') return bySearchAndAsset;
    if (invoiceFilter === 'MISSING_MEMO') return bySearchAndAsset.filter((p) => isMissingMemo(p.memo));
    // TAGGED: has a memo and it carries a parseable invoice reference.
    return bySearchAndAsset.filter((p) => !isMissingMemo(p.memo) && classifyMemo(p.memo).invoiceRef !== null);
  }, [payments, searchQuery, selectedAsset, invoiceFilter]);

  const quarantinedPayments = useMemo(() => {
    return filteredPayments.filter(
      (p) => Boolean(p.isQuarantined || p.securityWarning?.type === 'ADDRESS_POISONING'),
    );
  }, [filteredPayments]);

  // Detect newly arrived payments and announce them via the ARIA live region.
  // Only announces when the list grows (not on initial load or filtering).
  useEffect(() => {
    const prevCount = prevPaymentCountRef.current;
    if (payments.length > prevCount && prevCount > 0) {
      const newCount = payments.length - prevCount;
      const plural = newCount === 1 ? 'payment' : 'payments';
      setLiveAnnouncement(`${newCount} new ${plural} received.`);
    }
    prevPaymentCountRef.current = payments.length;
  }, [payments.length]);

  const handleResetFilters = () => {
    setSearchQuery('');
    setSelectedAsset('ALL');
    setInvoiceFilter('ALL');
  };

  const isFiltered = searchQuery.trim() !== '' || selectedAsset !== 'ALL' || invoiceFilter !== 'ALL';

  const handleClearAllFilters = () => {
    handleResetFilters();
    onClearFilters?.();
  };

  const exportToCSV = () => {
    const listToExport = filteredPayments.length > 0 || isFiltered ? filteredPayments : payments;
    if (!listToExport || listToExport.length === 0) return;

    const headers = ['ID', 'Wallet ID', 'Tx Hash', 'From Address', 'Amount', 'Asset', 'Memo', 'Invoice Ref', 'Received At'];
    const rows = listToExport.map((p) => [
      p.id,
      p.walletId,
      p.txHash,
      p.fromAddress || '',
      p.amount,
      p.asset,
      p.memo || '',
      classifyMemo(p.memo).invoiceRef || '',
      new Date(p.receivedAt).toISOString(),
    ]);

    const csvContent = [
      headers.join(','),
      ...rows.map((row) =>
        row
          .map((field) => {
            const stringified = String(field ?? '');
            if (stringified.includes(',') || stringified.includes('"') || stringified.includes('\n')) {
              return `"${stringified.replace(/"/g, '""')}"`;
            }
            return stringified;
          })
          .join(',')
      ),
    ].join('\n');

    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', 'stellar-payments.csv');
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const exportToJSON = () => {
    const listToExport = filteredPayments.length > 0 || isFiltered ? filteredPayments : payments;
    if (!listToExport || listToExport.length === 0) return;

    const jsonContent = JSON.stringify(listToExport, null, 2);
    const blob = new Blob([jsonContent], { type: 'application/json;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', 'stellar-payments.json');
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  return (
    <div className="min-w-0 p-4 sm:p-6 rounded-2xl bg-slate-900/60 border border-slate-800 backdrop-blur-xl shadow-xl space-y-6">
      {/* ARIA live region — announces newly arrived payments to screen readers
          without moving focus away from the user's current position. */}
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid="payment-live-region"
        className="sr-only"
      >
        {liveAnnouncement}
      </div>

      {/* Header & Title */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold text-white flex items-center gap-2">
            <span aria-hidden="true">⚡</span> Real-Time Payment Ledger
          </h2>
          <p className="text-sm text-slate-400 mt-1">
            Incoming blockchain operations ingested via Horizon stream &amp; deduplicated by transaction hash.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {payments.length > 0 && (
            <div className="text-xs text-slate-400 font-mono bg-slate-800/50 px-3 py-1.5 rounded-lg border border-slate-700/50" aria-hidden="true">
              Showing <span className="text-cyan-400 font-semibold">{filteredPayments.length}</span> of{' '}
              <span className="text-slate-300">{payments.length}</span> operations
            </div>
          )}
          <button
            type="button"
            onClick={exportToCSV}
            disabled={payments.length === 0}
            aria-label="Export payments as CSV file"
            className="px-3.5 py-1.5 rounded-xl bg-emerald-600/20 hover:bg-emerald-600/30 text-emerald-300 border border-emerald-500/30 text-xs font-semibold transition-all disabled:opacity-40 disabled:cursor-not-allowed flex items-center gap-1.5 shadow-md cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/70 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-900"
            title="Download payments as CSV file"
          >
            <span aria-hidden="true">📥</span> Export CSV
          </button>
          <button
            type="button"
            onClick={exportToJSON}
            disabled={payments.length === 0}
            aria-label="Export payments as JSON file"
            className="px-3.5 py-1.5 rounded-xl bg-blue-600/20 hover:bg-blue-600/30 text-blue-300 border border-blue-500/30 text-xs font-semibold transition-all disabled:opacity-40 disabled:cursor-not-allowed flex items-center gap-1.5 shadow-md cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/70 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-900"
            title="Download payments as JSON file"
          >
            <span aria-hidden="true">📄</span> Export JSON
          </button>
        </div>
      </div>

      {/* Filter Bar */}
      {payments.length > 0 && (
        <div className="flex flex-col md:flex-row items-stretch md:items-center justify-between gap-3 p-3 rounded-xl bg-slate-950/60 border border-slate-800">
          <div className="relative flex-1">
            <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-400" aria-hidden="true">
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
              </svg>
            </div>
            <input
              type="text"
              data-testid="search-input"
              id="payment-search-input"
              aria-label="Search payments by sender address, tx hash, or asset"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search by sender address (G...), tx hash, or asset..."
              className="w-full pl-10 pr-9 py-2 rounded-lg bg-slate-900 border border-slate-800 text-sm text-slate-200 placeholder-slate-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/70 focus-visible:border-cyan-500/80 transition-all"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="Clear search input"
                className="absolute inset-y-0 right-0 pr-3 flex items-center text-slate-400 hover:text-slate-200 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/70 focus-visible:rounded-lg"
                title="Clear search text"
              >
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            )}
          </div>

          <div className="flex items-center gap-3">
            <div className="relative min-w-[130px]">
              <select
                data-testid="asset-filter-select"
                id="asset-filter-select"
                aria-label="Filter payments by asset code"
                value={selectedAsset}
                onChange={(e) => setSelectedAsset(e.target.value)}
                className="w-full pl-3 pr-8 py-2 rounded-lg bg-slate-900 border border-slate-800 text-sm text-slate-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/70 focus-visible:border-cyan-500/80 appearance-none cursor-pointer"
              >
                {availableAssets.map((asset) => (
                  <option key={asset} value={asset}>
                    {asset === 'ALL' ? 'All Assets' : asset}
                  </option>
                ))}
              </select>
              <div className="absolute inset-y-0 right-0 pr-2.5 flex items-center pointer-events-none text-slate-400" aria-hidden="true">
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                </svg>
              </div>
            </div>

            <div className="relative min-w-[150px]">
              <select
                data-testid="invoice-filter-select"
                id="invoice-filter-select"
                aria-label="Filter payments by invoice memo status"
                value={invoiceFilter}
                onChange={(e) => setInvoiceFilter(e.target.value as InvoiceFilter)}
                className="w-full pl-3 pr-8 py-2 rounded-lg bg-slate-900 border border-slate-800 text-sm text-slate-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/70 focus-visible:border-cyan-500/80 appearance-none cursor-pointer"
              >
                <option value="ALL">All Memos</option>
                <option value="TAGGED">Tagged Invoices</option>
                <option value="MISSING_MEMO">Missing Memo</option>
              </select>
              <div className="absolute inset-y-0 right-0 pr-2.5 flex items-center pointer-events-none text-slate-400" aria-hidden="true">
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                </svg>
              </div>
            </div>

            {isFiltered && (
              <button
                type="button"
                data-testid="reset-filters-btn"
                onClick={handleResetFilters}
                aria-label="Reset search and asset filters"
                className="px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-medium text-slate-300 hover:text-white transition-colors flex items-center gap-1.5 whitespace-nowrap cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/70"
              >
                <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                </svg>
                <span>Reset</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* Phishing / Address-Poisoning Quarantine Banner (#994) */}
      {quarantinedPayments.length > 0 && (
        <div
          role="alert"
          data-testid="address-poisoning-banner"
          className="p-4 rounded-xl bg-red-950/80 border border-red-500/60 text-red-100 shadow-lg space-y-1.5"
        >
          <div className="flex items-center gap-2 font-bold text-sm tracking-wide text-red-200 uppercase">
            <span aria-hidden="true">🚨</span>
            <span>PHISHING / ADDRESS POISONING WARNING</span>
          </div>
          <p className="text-xs text-red-100/90 leading-relaxed">
            {quarantinedPayments.length === 1
              ? '1 suspected address-poisoning dust transaction has been quarantined.'
              : `${quarantinedPayments.length} suspected address-poisoning dust transactions have been quarantined.`}{' '}
            A first-time sender used a vanity lookalike address mimicking one of your trusted
            counterparties. Do not copy the sender address from your transaction history.
          </p>
        </div>
      )}

      {/* Table / Status Section */}
      {isLoading ? (
        <div className="p-12 text-center text-slate-400 text-sm" role="status" aria-live="polite">
          <div className="animate-pulse" aria-hidden="true">Loading transaction records...</div>
        </div>
      ) : payments.length === 0 && !hasExternalFilters ? (
        <EmptyState
          variant="no-data"
          title="No payments recorded yet"
          description="Trigger a payment on Stellar Testnet to see live ingestion."
          testId="payments-empty-state"
        />
      ) : filteredPayments.length === 0 ? (
        <EmptyState
          variant="no-results"
          title="No payments match your filters"
          description="Try a different search, asset or wallet tag, or clear every filter to see all payments."
          action={{ label: 'Clear all filters', onClick: handleClearAllFilters }}
          testId="payments-no-results"
        />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[760px] text-left text-sm border-collapse">
            <caption className="sr-only">
              Real-time payment ledger showing incoming Stellar transactions with timestamp,
              amount, asset, sender address, transaction hash, and receipt download link.
            </caption>
            <thead>
              <tr className="border-b border-slate-800 text-xs font-semibold uppercase tracking-wider text-slate-400">
                <th scope="col" className="py-3.5 px-4">Timestamp</th>
                <th scope="col" className="py-3.5 px-4">Amount</th>
                <th scope="col" className="py-3.5 px-4">Asset</th>
                <th scope="col" className="py-3.5 px-4">Sender Address</th>
                <th scope="col" className="py-3.5 px-4">Tx Hash</th>
                <th scope="col" className="py-3.5 px-4">Memo</th>
                <th scope="col" className="py-3.5 px-4">Receipt</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60 text-slate-300">
              {filteredPayments.map((payment) => {
                const isQuarantined = Boolean(
                  payment.isQuarantined || payment.securityWarning?.type === 'ADDRESS_POISONING',
                );
                return (
                  <tr
                    key={payment.id}
                    data-quarantined={isQuarantined ? 'true' : undefined}
                    className={
                      isQuarantined
                        ? 'bg-red-950/40 hover:bg-red-950/55 border-l-4 border-l-red-500 transition-colors'
                        : 'hover:bg-slate-800/30 transition-colors'
                    }
                  >
                    <td className="py-3.5 px-4 text-xs font-mono text-slate-400 whitespace-nowrap">
                      {new Date(payment.receivedAt).toLocaleString()}
                    </td>
                    <td
                      className={`py-3.5 px-4 font-semibold whitespace-nowrap ${
                        isQuarantined ? 'text-red-300' : 'text-emerald-400'
                      }`}
                    >
                      {formatAssetAmount(Number(payment.amount), payment.asset, currency, rates)}
                    </td>
                    <td className="py-3.5 px-4 whitespace-nowrap">
                      <span className="px-2.5 py-1 rounded-md text-xs font-medium bg-purple-500/10 text-purple-400 border border-purple-500/20">
                        {payment.asset}
                      </span>
                    </td>
                    <td className="py-3.5 px-4 font-mono text-xs text-slate-400 whitespace-nowrap">
                      {isQuarantined ? (
                        <div className="space-y-1">
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-red-600/30 text-red-200 border border-red-500/50 text-[10px] font-bold tracking-wide uppercase">
                            <span aria-hidden="true">⚠</span>
                            {payment.securityWarning?.banner || 'PHISHING / ADDRESS POISONING WARNING'}
                          </span>
                          <div className="flex items-center gap-1.5 text-red-200/90" title={payment.fromAddress}>
                            <span className="line-through">
                              <AddressTruncate value={payment.fromAddress} prefixChars={8} suffixChars={8} />
                            </span>
                            <span className="text-[10px] font-sans text-red-300 font-semibold">
                              (Copy blocked)
                            </span>
                          </div>
                        </div>
                      ) : payment.fromAddress ? (
                        <span className="flex items-center gap-1.5">
                          <AddressTruncate value={payment.fromAddress} prefixChars={8} suffixChars={8} />
                          <CopyButton
                            text={payment.fromAddress}
                            label="Copy sender address"
                          />
                        </span>
                      ) : (
                        'System / Genesis'
                      )}
                    </td>
                    <td className="py-3.5 px-4 font-mono text-xs text-slate-400 whitespace-nowrap">
                      <span className="flex items-center gap-1.5">
                        <a
                          href={getExplorerUrl('tx', payment.txHash)}
                          target="_blank"
                          rel="noopener noreferrer"
                          aria-label={`View transaction ${payment.txHash} on Stellar Explorer`}
                          className="text-blue-400 hover:text-blue-300 underline underline-offset-2 transition-colors flex items-center gap-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/70 focus-visible:rounded"
                        >
                          <span>
                            {payment.txHash ? (
                              <AddressTruncate value={payment.txHash} prefixChars={8} suffixChars={8} />
                            ) : (
                              'View Tx'
                            )}
                          </span>
                          <span className="text-[10px]" aria-hidden="true">↗</span>
                        </a>
                        {payment.txHash && (
                          <CopyButton
                            text={payment.txHash}
                            label="Copy transaction hash"
                          />
                        )}
                      </span>
                    </td>
                    <td className="py-3.5 px-4 whitespace-nowrap">
                      <InvoiceMatchBadge memo={payment.memo} />
                    </td>
                    <td className="py-3.5 px-4 whitespace-nowrap">
                      <a
                        href={`http://localhost:3001/payments/${payment.txHash}/receipt`}
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label={`Download PDF receipt for transaction ${payment.txHash}`}
                        className="px-2.5 py-1 rounded-md text-xs font-medium bg-cyan-500/10 hover:bg-cyan-500/20 text-cyan-300 border border-cyan-500/30 transition-colors inline-flex items-center gap-1 cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/70"
                        title="Download PDF Receipt"
                      >
                        <span aria-hidden="true">📄</span> Receipt
                      </a>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
