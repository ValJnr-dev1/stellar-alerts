'use client';

import React, { useState } from 'react';
import MoneyFlowGraph from '@/components/analytics/MoneyFlowGraph';
import { PortfolioAnalyticsDashboard } from '@/components/analytics';
import NetworkVisualizer3D from '@/components/dashboard/NetworkVisualizer3D';
import { SankeyFlowDiagram, type PathPaymentFlow } from '@/components/dashboard';
import { useDashboardData } from '@/hooks/useDashboardData';
import type { GraphPayment } from '@/lib/graph/forceGraph';
import type { PaymentDTO, WalletDTO } from '@stellar-alerts/shared';

const INITIAL_SAMPLE_PAYMENTS: GraphPayment[] = [
  {
    txHash: 'tx_flow_001',
    from: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
    to: 'GAHK7EEG2WWHVKDNT4CEQFZGKF2LGDSW2IVM4S5DP42RBW3K6BTODB4A',
    amount: 15420,
    asset: 'XLM',
    at: Date.now() - 1000 * 60 * 12,
  },
  {
    txHash: 'tx_flow_002',
    from: 'GAHK7EEG2WWHVKDNT4CEQFZGKF2LGDSW2IVM4S5DP42RBW3K6BTODB4A',
    to: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
    amount: 10000,
    asset: 'USDC',
    at: Date.now() - 1000 * 60 * 8,
  },
  {
    txHash: 'tx_flow_003',
    from: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
    to: 'GCKFJ7V65W7KDP47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAUSD',
    amount: 9850,
    asset: 'USDC',
    at: Date.now() - 1000 * 60 * 5,
  },
  {
    txHash: 'tx_flow_004',
    from: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
    to: 'GCKFJ7V65W7KDP47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAUSD',
    amount: 2500,
    asset: 'AQUA',
    at: Date.now() - 1000 * 60 * 2,
  },
  {
    txHash: 'tx_flow_005',
    from: 'GCKFJ7V65W7KDP47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAUSD',
    to: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
    amount: 1200,
    asset: 'EURC',
    at: Date.now() - 1000 * 30,
  },
];

const MONITORED_TREASURY_WALLETS = [
  'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
  'GAHK7EEG2WWHVKDNT4CEQFZGKF2LGDSW2IVM4S5DP42RBW3K6BTODB4A',
];

const SAMPLE_WALLETS: WalletDTO[] = [
  {
    id: 'wallet_001',
    userId: 'user_123',
    publicKey: 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5',
    nickname: 'Treasury Hot Wallet',
    tags: ['Treasury', 'Hot Wallet'],
    createdAt: new Date(),
  },
  {
    id: 'wallet_002',
    userId: 'user_123',
    publicKey: 'GAHK7EEG2WWHVKDNT4CEQFZGKF2LGDSW2IVM4S5DP42RBW3K6BTODB4A',
    nickname: 'Treasury Cold Storage',
    tags: ['Treasury', 'Cold Wallet'],
    createdAt: new Date(),
  },
  {
    id: 'wallet_003',
    userId: 'user_123',
    publicKey: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
    nickname: 'Operations Wallet',
    tags: ['Operations'],
    createdAt: new Date(),
  },
];

const PATH_PAYMENT_FLOWS: PathPaymentFlow[] = [];

function generateSamplePayments(): PaymentDTO[] {
  const payments: PaymentDTO[] = [];
  const assets = ['XLM', 'USDC', 'EURC'];
  const walletIds = SAMPLE_WALLETS.map((w) => w.id);

  const now = Date.now();
  for (let day = 0; day < 30; day++) {
    const date = new Date(now - day * 24 * 60 * 60 * 1000);
    const transactionsPerDay = Math.floor(Math.random() * 5) + 2;

    for (let i = 0; i < transactionsPerDay; i++) {
      const asset = assets[Math.floor(Math.random() * assets.length)];
      const amount = Math.floor(Math.random() * 10000) + 100;

      payments.push({
        id: `payment_${day}_${i}`,
        walletId: walletIds[Math.floor(Math.random() * walletIds.length)],
        txHash: `tx_${Date.now()}_${Math.random()}`,
        fromAddress:
          MONITORED_TREASURY_WALLETS[
            Math.floor(Math.random() * MONITORED_TREASURY_WALLETS.length)
          ],
        amount,
        asset,
        receivedAt: date,
      });
    }
  }

  return payments;
}

type AnalyticsTab = 'portfolio' | 'sankey' | 'network3d';

export default function AnalyticsPage() {
  const [activeTab, setActiveTab] = useState<AnalyticsTab>('portfolio');
  const [graphPayments] = useState<GraphPayment[]>(INITIAL_SAMPLE_PAYMENTS);
  const [sampleWallets] = useState<WalletDTO[]>(SAMPLE_WALLETS);
  const [samplePayments] = useState<PaymentDTO[]>(() => generateSamplePayments());
  const { wallets: liveWallets, payments: livePayments } = useDashboardData();

  const effectiveWallets = liveWallets.length > 0 ? liveWallets : sampleWallets;
  const effectivePayments = livePayments.length > 0 ? livePayments : samplePayments;

  return (
    <div className="space-y-6">
      {/* Page Header */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-white/10 pb-6">
        <div>
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-cyan-500/10 border border-cyan-500/30 text-cyan-300 text-xs font-semibold mb-3">
            Payments &amp; Treasury Analytics
          </div>
          <h1 className="text-3xl font-extrabold tracking-tight text-white">
            Portfolio &amp; Money Flow Analytics
          </h1>
          <p className="text-sm text-gray-400 mt-1">
            Aggregated holdings, multi-hop payment routing, and interactive 3D network topology.
          </p>
        </div>

        <div className="flex items-center gap-3">
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-medium bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
            <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
            Live Ingestion Active
          </span>
        </div>
      </div>

      {/* View Switcher Tabs */}
      <div className="flex flex-wrap gap-2" role="tablist" aria-label="Analytics views">
        {(
          [
            { id: 'portfolio', label: 'Portfolio & Money Flow' },
            { id: 'sankey', label: 'Multi-Hop Sankey' },
            { id: 'network3d', label: '3D Network Stream' },
          ] as const
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={activeTab === tab.id}
            onClick={() => setActiveTab(tab.id)}
            className={`px-4 py-2 rounded-xl text-xs font-semibold border transition-colors cursor-pointer ${
              activeTab === tab.id
                ? 'bg-cyan-500/15 text-cyan-200 border-cyan-500/35'
                : 'bg-white/5 text-gray-400 border-white/10 hover:text-white hover:bg-white/10'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {activeTab === 'portfolio' && (
        <div className="space-y-8">
          <section className="space-y-2 border-b border-white/10 pb-8">
            <h2 className="text-lg font-semibold text-slate-200">Portfolio Overview</h2>
            <p className="text-sm text-slate-400">
              Aggregated holdings and net-flow analysis across your watched wallets
            </p>
            <PortfolioAnalyticsDashboard
              wallets={effectiveWallets}
              payments={effectivePayments}
            />
          </section>

          <section className="space-y-2">
            <h2 className="text-lg font-semibold text-slate-200">Transaction Topology</h2>
            <p className="text-sm text-slate-400">
              Interactive network graph of multi-hop fund routing
            </p>
            <MoneyFlowGraph
              payments={graphPayments}
              monitoredWallets={MONITORED_TREASURY_WALLETS}
              height={600}
            />
          </section>
        </div>
      )}

      {activeTab === 'sankey' && (
        <section className="space-y-3">
          <SankeyFlowDiagram flows={PATH_PAYMENT_FLOWS} />
        </section>
      )}

      {activeTab === 'network3d' && (
        <section className="space-y-3">
          <NetworkVisualizer3D payments={effectivePayments} />
        </section>
      )}
    </div>
  );
}
