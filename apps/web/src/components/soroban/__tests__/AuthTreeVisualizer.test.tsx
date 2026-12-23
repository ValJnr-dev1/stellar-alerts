import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { axe } from 'jest-axe';
import { AuthTreeVisualizer } from '../AuthTreeVisualizer';
import { AuthTreeInspector } from '../AuthTreeInspector';
import { SAMPLE_AUTH_TREE } from '../authTreeModel';
import type { AuthTreeNode, AuthTreeParseResult } from '../authTreeModel';

vi.mock('next-auth/react', () => ({ getSession: vi.fn().mockResolvedValue(null) }));

const SMART_WALLET = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';

function leaf(id: string, depth: number, fn: string, risky = false): AuthTreeNode {
  return {
    id,
    depth,
    kind: 'contractFn',
    contractId: 'CCTOKEN2222222222222222222222222222222222222222222222AB',
    functionName: fn,
    args: [{ type: 'i128', value: '42' }],
    risk: risky ? { level: 'high', reason: 'Replaces the contract’s WASM code.' } : null,
    children: [],
    truncatedChildren: 0,
  };
}

const smartWalletResult: AuthTreeParseResult = {
  source: 'authEntries',
  totalNodes: 2,
  highRiskCount: 1,
  truncated: true,
  limits: { maxDepth: 16, maxNodes: 1000 },
  entries: [
    {
      index: 0,
      credentials: {
        type: 'address',
        address: SMART_WALLET,
        addressType: 'contract',
        nonce: '9007199254740993',
        signatureExpirationLedger: 5000,
        signature: { present: false, type: 'void' },
      },
      root: { ...leaf('0', 0, 'execute'), children: [leaf('0.0', 1, 'upgrade', true)], truncatedChildren: 3 },
      nodeCount: 2,
      maxDepth: 1,
      highRiskCount: 1,
      truncated: true,
    },
    {
      index: 1,
      credentials: { type: 'sourceAccount' },
      root: leaf('1', 0, 'mint'),
      nodeCount: 1,
      maxDepth: 0,
      highRiskCount: 0,
      truncated: false,
    },
  ],
};

describe('AuthTreeVisualizer', () => {
  it('renders signer badges and credential details for account, contract and source-account signers', () => {
    render(<AuthTreeVisualizer result={smartWalletResult} />);
    const contractEntry = screen.getByTestId('auth-entry-0');
    expect(within(contractEntry).getByText(/Contract signer/)).toBeInTheDocument();
    expect(screen.getByTestId('auth-credentials-0')).toHaveTextContent('9007199254740993');
    expect(screen.getByTestId('auth-credentials-0')).toHaveTextContent('Not signed yet');
    expect(within(screen.getByTestId('auth-entry-1')).getByText('Transaction source account')).toBeInTheDocument();

    render(<AuthTreeVisualizer result={SAMPLE_AUTH_TREE} />);
    expect(screen.getAllByText(/Account signer/).length).toBeGreaterThan(0);
  });

  it('highlights high-risk calls with an accessible label naming the risk', () => {
    render(<AuthTreeVisualizer result={smartWalletResult} />);
    expect(screen.getByTestId('auth-node-risk-0.0')).toHaveTextContent('High risk');
    expect(
      screen.getByRole('group', { name: /High-risk call upgrade\(\) on CCTOKEN.*Replaces the contract’s WASM code/ }),
    ).toBeInTheDocument();
    expect(screen.getByTestId('auth-tree-summary')).toHaveTextContent('1 high-risk');
  });

  it('expands and collapses nodes, updating aria-expanded', () => {
    render(<AuthTreeVisualizer result={smartWalletResult} />);
    const toggle = screen.getByTestId('auth-node-toggle-0');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('auth-node-0.0')).toBeInTheDocument();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('auth-node-0.0')).not.toBeInTheDocument();

    fireEvent.click(toggle);
    expect(screen.getByTestId('auth-node-0.0')).toBeInTheDocument();
  });

  it('expand all / collapse all reveal and hide nested arguments', () => {
    render(<AuthTreeVisualizer result={smartWalletResult} />);
    fireEvent.click(screen.getByTestId('auth-tree-collapse-all'));
    expect(screen.queryByTestId('auth-node-0.0')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('auth-tree-expand-all'));
    expect(screen.getByTestId('auth-node-details-0.0')).toHaveTextContent('42');
  });

  it('shows truncation notices when the API cut the tree short', () => {
    render(<AuthTreeVisualizer result={smartWalletResult} />);
    expect(screen.getByTestId('auth-tree-truncated')).toBeInTheDocument();
    expect(screen.getByTestId('auth-node-truncated-0')).toHaveTextContent('3 more sub-invocations');
  });

  it('renders an empty state when there are no entries', () => {
    render(<AuthTreeVisualizer result={{ ...smartWalletResult, entries: [], totalNodes: 0, highRiskCount: 0 }} />);
    expect(screen.getByTestId('auth-tree-empty')).toBeInTheDocument();
  });

  it('has no detectable accessibility violations', async () => {
    const { container } = render(<AuthTreeVisualizer result={SAMPLE_AUTH_TREE} defaultExpandAll />);
    expect((await axe(container)).violations).toEqual([]);
  });
});

describe('AuthTreeInspector', () => {
  it('sends a transaction hash to the lookup and pasted XDR to the parser', async () => {
    const fetcher = vi.fn().mockResolvedValue(smartWalletResult);
    render(<AuthTreeInspector fetcher={fetcher} />);

    fireEvent.change(screen.getByTestId('auth-tree-input'), { target: { value: 'a'.repeat(64) } });
    fireEvent.click(screen.getByTestId('auth-tree-submit'));
    await waitFor(() => expect(screen.getByTestId('auth-entry-1')).toBeInTheDocument());
    expect(fetcher).toHaveBeenLastCalledWith({ txHash: 'a'.repeat(64) });

    fireEvent.change(screen.getByTestId('auth-tree-input'), { target: { value: 'AAAAAQ==' } });
    fireEvent.click(screen.getByTestId('auth-tree-submit'));
    await waitFor(() => expect(fetcher).toHaveBeenLastCalledWith({ xdr: 'AAAAAQ==' }));
  });

  it('shows API errors in an alert', async () => {
    const fetcher = vi.fn().mockRejectedValue(new Error('Input is not valid base64 XDR'));
    render(<AuthTreeInspector fetcher={fetcher} />);
    fireEvent.change(screen.getByTestId('auth-tree-input'), { target: { value: '???' } });
    fireEvent.click(screen.getByTestId('auth-tree-submit'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Input is not valid base64 XDR');
  });
});
