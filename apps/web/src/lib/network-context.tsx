'use client';

import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';

/**
 * Project-workspace network context (issue #1084).
 *
 * Project and developer workspaces test integrations on Stellar Testnet before
 * promoting rules and webhooks to Public Mainnet. This context keeps the
 * selected environment:
 *  - persistent in localStorage across reloads,
 *  - propagated on API requests as `X-Stellar-Network: testnet | public`,
 *  - wired into Stellar Expert explorer links so they switch dynamically.
 */

export type StellarNetwork = 'testnet' | 'public';
export type StellarExpertResource = 'tx' | 'contract' | 'account' | 'asset' | 'ledger';

export const STELLAR_NETWORK_STORAGE_KEY = 'stellar-alerts:stellar-network';
export const STELLAR_NETWORK_HEADER = 'X-Stellar-Network';
export const DEFAULT_STELLAR_NETWORK: StellarNetwork = 'public';

export function isStellarNetwork(value: unknown): value is StellarNetwork {
  return value === 'testnet' || value === 'public';
}

/** Normalizes a persisted/raw value; returns null for anything unsupported. */
export function parseStellarNetwork(value: string | null | undefined): StellarNetwork | null {
  if (!value) return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'testnet') return 'testnet';
  if (normalized === 'public') return 'public';
  return null;
}

/** Stellar Expert path segment for the selected network. */
export function stellarExpertSegment(network: StellarNetwork): 'testnet' | 'public' {
  return network === 'testnet' ? 'testnet' : 'public';
}

/** Builds a Stellar Expert URL for a resource on the selected network. */
export function getStellarExpertUrl(
  network: StellarNetwork,
  resource: StellarExpertResource,
  id: string,
): string {
  return `https://stellar.expert/explorer/${stellarExpertSegment(network)}/${resource}/${encodeURIComponent(id)}`;
}

/** Builds the scoped API header for the selected network. */
export function buildNetworkHeaders(network: StellarNetwork): Record<string, string> {
  return { [STELLAR_NETWORK_HEADER]: network };
}

export interface NetworkContextValue {
  network: StellarNetwork;
  isTestnet: boolean;
  isMainnet: boolean;
  label: 'TESTNET' | 'MAINNET';
  explorerBaseUrl: string;
  setNetwork: (network: StellarNetwork) => void;
  toggleNetwork: () => void;
  getExplorerUrl: (resource: StellarExpertResource, id: string) => string;
  getNetworkHeaders: () => Record<string, string>;
}

function createDefaultValue(network: StellarNetwork): NetworkContextValue {
  return {
    network,
    isTestnet: network === 'testnet',
    isMainnet: network === 'public',
    label: network === 'testnet' ? 'TESTNET' : 'MAINNET',
    explorerBaseUrl: `https://stellar.expert/explorer/${stellarExpertSegment(network)}`,
    setNetwork: () => {},
    toggleNetwork: () => {},
    getExplorerUrl: (resource, id) => getStellarExpertUrl(network, resource, id),
    getNetworkHeaders: () => buildNetworkHeaders(network),
  };
}

const NetworkContext = createContext<NetworkContextValue>(
  createDefaultValue(DEFAULT_STELLAR_NETWORK),
);

export function NetworkProvider({
  children,
  initialNetwork,
}: {
  children: React.ReactNode;
  initialNetwork?: StellarNetwork;
}) {
  const [network, setNetworkState] = useState<StellarNetwork>(
    initialNetwork ?? DEFAULT_STELLAR_NETWORK,
  );

  // Hydrate from localStorage after mount so SSR and the first client render
  // agree on the default network and never mismatch during hydration.
  useEffect(() => {
    if (initialNetwork) return;
    try {
      const saved = parseStellarNetwork(window.localStorage.getItem(STELLAR_NETWORK_STORAGE_KEY));
      if (saved) setNetworkState(saved);
    } catch {
      // ignore storage errors (private mode, disabled storage)
    }
  }, [initialNetwork]);

  const setNetwork = useCallback((next: StellarNetwork) => {
    if (!isStellarNetwork(next)) return;
    setNetworkState(next);
    try {
      window.localStorage.setItem(STELLAR_NETWORK_STORAGE_KEY, next);
    } catch {
      // ignore storage errors
    }
  }, []);

  const value = useMemo<NetworkContextValue>(() => {
    const base = createDefaultValue(network);
    return {
      ...base,
      setNetwork,
      toggleNetwork: () => setNetwork(network === 'testnet' ? 'public' : 'testnet'),
    };
  }, [network, setNetwork]);

  return <NetworkContext.Provider value={value}>{children}</NetworkContext.Provider>;
}

export function useNetwork(): NetworkContextValue {
  return useContext(NetworkContext);
}
