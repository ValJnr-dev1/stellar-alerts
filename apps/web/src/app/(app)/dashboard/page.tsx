'use client';

import { useCallback, useMemo } from 'react';
import Link from 'next/link';
import { useSession } from 'next-auth/react';
import { DepartmentBreakdownCard } from '@/components/dashboard/DepartmentBreakdownCard';
import { WatcherForm } from '@/components/WatcherForm';
import {
  DashboardGrid,
  DashboardHeader,
  DeliveryToast,
  SummaryStats,
  VolumeChart,
  WalletList,
  EmptyWatchersState,
  PaymentTable,
  ActivityHeatmap,
  type DashboardWidgetItem,
} from '@/components/dashboard';
import { FilterChips } from '@/components/alerts/FilterChips';
import { useDashboardData } from '@/hooks/useDashboardData';
import { useLiveDashboardStream } from '@/hooks/useLiveDashboardStream';
import { useTagFilters } from '@/hooks/useTagFilters';
import { CurrencyPreferenceProvider } from '@/components/dashboard/CurrencyPreference';
import { useWorkspaceMode } from '@/lib/workspace-mode';

function ProtocolLaunchpadCard() {
  return (
    <div className="rounded-3xl border border-violet-500/25 bg-gradient-to-br from-violet-950/35 via-[#0c0c14]/90 to-[#0c0c14]/90 p-6 space-y-4">
      <div>
        <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-violet-500/15 text-violet-300 border border-violet-500/30">
          Soroban &amp; Protocol Workspace
        </span>
        <h2 className="text-lg font-bold text-white mt-2">Contract &amp; Protocol Tools</h2>
        <p className="text-xs text-gray-400 mt-0.5">
          Inspect live Soroban contract events, decode ScVal/XDR payloads, and simulate invocations.
        </p>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <Link
          href="/soroban"
          className="p-4 rounded-2xl bg-white/[0.03] hover:bg-white/[0.07] border border-white/10 hover:border-violet-400/40 transition-colors space-y-1"
        >
          <div className="text-sm font-semibold text-white">Soroban Inspector →</div>
          <p className="text-xs text-gray-400">Decode ScVal events, inspect storage XDR, and simulate calls.</p>
        </Link>
        <Link
          href="/dashboard/rules/new"
          className="p-4 rounded-2xl bg-white/[0.03] hover:bg-white/[0.07] border border-white/10 hover:border-violet-400/40 transition-colors space-y-1"
        >
          <div className="text-sm font-semibold text-white">Alert Rule Builder →</div>
          <p className="text-xs text-gray-400">Create threshold alerts for swaps or contract activity.</p>
        </Link>
      </div>
    </div>
  );
}

function DeveloperQuickstartCard() {
  return (
    <div className="rounded-3xl border border-violet-500/25 bg-gradient-to-br from-violet-950/30 via-[#0c0c14]/90 to-[#0c0c14]/90 p-6 space-y-4">
      <div>
        <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-violet-500/15 text-violet-300 border border-violet-500/30">
          Developer Console
        </span>
        <h2 className="text-lg font-bold text-white mt-2">Webhooks, Rules &amp; API Explorer</h2>
        <p className="text-xs text-gray-400 mt-0.5">
          Test signed webhook deliveries, replay dead letters, and explore REST endpoints.
        </p>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <Link
          href="/inspectors"
          className="p-4 rounded-2xl bg-white/[0.03] hover:bg-white/[0.07] border border-white/10 hover:border-violet-400/40 transition-colors space-y-1"
        >
          <div className="text-sm font-semibold text-white">Webhooks &amp; DLQ →</div>
          <p className="text-xs text-gray-400">Inspect delivery failures and test webhook payloads.</p>
        </Link>
        <Link
          href="/api-hub"
          className="p-4 rounded-2xl bg-white/[0.03] hover:bg-white/[0.07] border border-white/10 hover:border-violet-400/40 transition-colors space-y-1"
        >
          <div className="text-sm font-semibold text-white">API Explorer →</div>
          <p className="text-xs text-gray-400">Browse endpoint schemas and sample payloads.</p>
        </Link>
        <Link
          href="/dashboard/rules/new"
          className="p-4 rounded-2xl bg-white/[0.03] hover:bg-white/[0.07] border border-white/10 hover:border-violet-400/40 transition-colors space-y-1"
        >
          <div className="text-sm font-semibold text-white">Alert Rules →</div>
          <p className="text-xs text-gray-400">Compose AND/OR detection conditions with dry-runs.</p>
        </Link>
      </div>
    </div>
  );
}

export default function DashboardPage() {
  const { data: session } = useSession();
  const { activeWorkspace, activeExperience } = useWorkspaceMode();
  const {
    wallets,
    payments,
    selectedWalletId,
    setSelectedWalletId,
    isLoadingPayments,
    hasLoadedPortfolio,
    totalPaymentsCount,
    totalVolumeXLM,
    applyLivePayment,
    refreshAfterMutation,
    updateWalletMetadata,
    removeWallet,
  } = useDashboardData();
  const { isStreamConnected, latestDelivery } = useLiveDashboardStream(
    session?.accessToken,
    selectedWalletId,
    applyLivePayment,
  );

  const { selectedTags, filterTags, visiblePayments, toggleTag, clearTags } = useTagFilters(
    wallets,
    payments,
  );

  const openAddWalletForm = useCallback(() => {
    const section = document.getElementById('add-wallet-section');
    if (!section) return;
    section.scrollIntoView({ behavior: 'smooth', block: 'start' });
    section.querySelector<HTMLInputElement>('#address')?.focus({ preventScroll: true });
  }, []);

  const isZeroWalletDayOne = hasLoadedPortfolio && wallets.length === 0;
  const isFreelancer = activeExperience === 'freelancer';

  const dashboardItems = useMemo<DashboardWidgetItem[]>(() => {
    const items: DashboardWidgetItem[] = [];

    if (activeExperience === 'soroban') {
      items.push({
        id: 'protocol-launchpad',
        label: 'Soroban & Protocol Tools',
        content: <ProtocolLaunchpadCard />,
      });
    }

    if (activeExperience === 'developer') {
      items.push({
        id: 'developer-quickstart',
        label: 'Developer Console',
        content: <DeveloperQuickstartCard />,
      });
    }

    items.push({
      id: 'summary',
      label: isFreelancer ? 'Payment Overview' : 'Summary Overview',
      content: (
        <SummaryStats
          totalPaymentsCount={totalPaymentsCount}
          totalVolumeXLM={totalVolumeXLM}
          activeWalletsCount={wallets.length}
        />
      ),
    });

    if (wallets.length > 0) {
      items.push({
        id: 'wallets',
        label: isFreelancer ? 'Your Watched Wallets' : 'Monitored Wallets',
        content: (
          <WalletList
            wallets={wallets}
            selectedWalletId={selectedWalletId}
            onSelectWallet={setSelectedWalletId}
            onRemoveWallet={removeWallet}
            onOpenAddModal={openAddWalletForm}
            onUpdateWalletMetadata={updateWalletMetadata}
          />
        ),
      });
    }

    items.push({
      id: 'watcher-and-payments',
      label: isFreelancer ? 'Add Wallet & Payment History' : 'Watcher & Payment Ledger',
      content: (
        <div id="add-wallet-section" className="min-w-0 grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
          <div className="min-w-0 lg:col-span-4 bg-[#0c0c14]/80 backdrop-blur-md rounded-3xl border border-white/10 p-7 shadow-2xl hover:border-cyan-500/30 transition-all duration-500">
            <WatcherForm onWalletAdded={refreshAfterMutation} isStreamConnected={isStreamConnected} />
          </div>
          <div className="min-w-0 lg:col-span-8">
            <PaymentTable
              payments={visiblePayments}
              isLoading={isLoadingPayments}
              hasExternalFilters={selectedTags.length > 0}
              onClearFilters={clearTags}
            />
          </div>
        </div>
      ),
    });

    // Keep Freelancer dashboard uncluttered: show analytics charts only in Merchant/Treasury view
    if (activeExperience === 'merchant') {
      items.push(
        {
          id: 'volume-chart',
          label: 'Currency Volume',
          content: <VolumeChart payments={visiblePayments} totalVolumeXLM={totalVolumeXLM} />,
        },
        {
          id: 'activity-heatmap',
          label: 'Activity Heatmap',
          content: <ActivityHeatmap payments={visiblePayments} />,
        },
      );
    }

    return items;
  }, [
    activeExperience,
    isFreelancer,
    totalPaymentsCount,
    totalVolumeXLM,
    wallets,
    selectedWalletId,
    setSelectedWalletId,
    removeWallet,
    openAddWalletForm,
    updateWalletMetadata,
    refreshAfterMutation,
    isStreamConnected,
    visiblePayments,
    isLoadingPayments,
    selectedTags.length,
    clearTags,
  ]);

  return (
    <CurrencyPreferenceProvider>
      <div className="min-w-0 space-y-8">
        <DeliveryToast delivery={latestDelivery} />

        <DashboardHeader />

        <DepartmentBreakdownCard />

        {/* Clean Day-1 Above-the-Fold Grid: side-by-side welcome + Add Wallet form with zero nested boxes */}
        {isZeroWalletDayOne ? (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
            <div className="lg:col-span-7">
              <EmptyWatchersState walletCount={0} onAddWallet={openAddWalletForm} />
            </div>

            <div
              id="add-wallet-section"
              className="lg:col-span-5 bg-[#0c0c14]/90 backdrop-blur-md rounded-3xl border border-white/10 p-6 sm:p-7 shadow-2xl hover:border-cyan-500/30 transition-all"
            >
              <WatcherForm onWalletAdded={refreshAfterMutation} isStreamConnected={isStreamConnected} />
            </div>
          </div>
        ) : (
          <>
            {!isFreelancer && filterTags.length > 0 ? (
              <div className="rounded-2xl border border-slate-800 bg-slate-900/50 p-4">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-slate-200">Filter by wallet tag</h2>
                  <span className="text-xs text-slate-400">
                    {visiblePayments.length} matching {visiblePayments.length === 1 ? 'alert' : 'alerts'}
                  </span>
                </div>
                <FilterChips
                  tags={filterTags}
                  selectedTags={selectedTags}
                  onToggle={toggleTag}
                  onClear={clearTags}
                />
              </div>
            ) : null}

            <DashboardGrid
              key={`${activeWorkspace.id}:${activeExperience}`}
              storageKey={`stellar-alerts:dashboard-layout:${activeWorkspace.id}:${activeExperience}`}
              items={dashboardItems}
            />
          </>
        )}
      </div>
    </CurrencyPreferenceProvider>
  );
}
