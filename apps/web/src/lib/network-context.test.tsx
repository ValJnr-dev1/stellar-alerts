import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_STELLAR_NETWORK,
  NetworkProvider,
  STELLAR_NETWORK_HEADER,
  STELLAR_NETWORK_STORAGE_KEY,
  getStellarExpertUrl,
  parseStellarNetwork,
  useNetwork,
} from './network-context';

function NetworkProbe() {
  const {
    network,
    label,
    isTestnet,
    isMainnet,
    setNetwork,
    toggleNetwork,
    getExplorerUrl,
    getNetworkHeaders,
  } = useNetwork();

  return (
    <div>
      <span data-testid="network">{network}</span>
      <span data-testid="network-label">{label}</span>
      <span data-testid="network-flags">{`${isTestnet}/${isMainnet}`}</span>
      <span data-testid="network-header">{getNetworkHeaders()[STELLAR_NETWORK_HEADER]}</span>
      <a data-testid="tx-link" href={getExplorerUrl('tx', 'deadbeef')}>
        View tx
      </a>
      <a data-testid="contract-link" href={getExplorerUrl('contract', 'CABC123')}>
        View contract
      </a>
      <button type="button" onClick={() => setNetwork('testnet')}>
        Set Testnet
      </button>
      <button type="button" onClick={() => setNetwork('public')}>
        Set Mainnet
      </button>
      <button type="button" onClick={toggleNetwork}>
        Toggle Network
      </button>
    </div>
  );
}

describe('NetworkContext (Project workspace network toggle)', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('defaults to Public Mainnet with public explorer links and header', () => {
    expect(DEFAULT_STELLAR_NETWORK).toBe('public');
    render(
      <NetworkProvider>
        <NetworkProbe />
      </NetworkProvider>,
    );

    expect(screen.getByTestId('network')).toHaveTextContent('public');
    expect(screen.getByTestId('network-label')).toHaveTextContent('MAINNET');
    expect(screen.getByTestId('network-flags')).toHaveTextContent('false/true');
    expect(screen.getByTestId('network-header')).toHaveTextContent('public');
    expect(screen.getByTestId('tx-link')).toHaveAttribute(
      'href',
      'https://stellar.expert/explorer/public/tx/deadbeef',
    );
    expect(screen.getByTestId('contract-link')).toHaveAttribute(
      'href',
      'https://stellar.expert/explorer/public/contract/CABC123',
    );
  });

  it('switches explorer URLs and propagated header when toggling to Testnet and persists the choice', () => {
    render(
      <NetworkProvider>
        <NetworkProbe />
      </NetworkProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Set Testnet' }));

    expect(screen.getByTestId('network')).toHaveTextContent('testnet');
    expect(screen.getByTestId('network-label')).toHaveTextContent('TESTNET');
    expect(screen.getByTestId('network-flags')).toHaveTextContent('true/false');
    expect(screen.getByTestId('network-header')).toHaveTextContent('testnet');
    expect(screen.getByTestId('tx-link')).toHaveAttribute(
      'href',
      'https://stellar.expert/explorer/testnet/tx/deadbeef',
    );
    expect(screen.getByTestId('contract-link')).toHaveAttribute(
      'href',
      'https://stellar.expert/explorer/testnet/contract/CABC123',
    );
    expect(window.localStorage.getItem(STELLAR_NETWORK_STORAGE_KEY)).toBe('testnet');
  });

  it('hydrates the persisted network across remounts', () => {
    window.localStorage.setItem(STELLAR_NETWORK_STORAGE_KEY, 'testnet');

    render(
      <NetworkProvider>
        <NetworkProbe />
      </NetworkProvider>,
    );

    expect(screen.getByTestId('network')).toHaveTextContent('testnet');
    expect(screen.getByTestId('tx-link')).toHaveAttribute(
      'href',
      'https://stellar.expert/explorer/testnet/tx/deadbeef',
    );

    fireEvent.click(screen.getByRole('button', { name: 'Toggle Network' }));
    expect(screen.getByTestId('network')).toHaveTextContent('public');
    expect(window.localStorage.getItem(STELLAR_NETWORK_STORAGE_KEY)).toBe('public');
  });

  it('ignores unsupported persisted values and falls back to the default network', () => {
    window.localStorage.setItem(STELLAR_NETWORK_STORAGE_KEY, 'futurenet');

    render(
      <NetworkProvider>
        <NetworkProbe />
      </NetworkProvider>,
    );

    expect(screen.getByTestId('network')).toHaveTextContent('public');
  });

  it('builds explorer URLs and parses values deterministically', () => {
    expect(getStellarExpertUrl('public', 'tx', 'abc')).toBe(
      'https://stellar.expert/explorer/public/tx/abc',
    );
    expect(getStellarExpertUrl('testnet', 'contract', 'C123')).toBe(
      'https://stellar.expert/explorer/testnet/contract/C123',
    );
    expect(parseStellarNetwork(' TESTNET ')).toBe('testnet');
    expect(parseStellarNetwork('mainnet')).toBeNull();
    expect(parseStellarNetwork(null)).toBeNull();
  });
});
