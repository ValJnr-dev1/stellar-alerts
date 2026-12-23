import React from 'react';
import { describe, it, expect, beforeEach } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import SorobanInspectorPage from './page';
import { WorkspaceModeProvider, type WorkspaceSummary } from '@/lib/workspace-mode';
import { isValidSorobanContractId, truncateLongXdr } from './soroban-helpers';
import { vi } from 'vitest';

vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { accessToken: 'test-token', user: { name: 'Alex', email: 'alex@example.com' } } }),
}));

const SOROBAN_WS: WorkspaceSummary = {
  id: 'ws_soroban',
  name: 'Protocol Labs',
  type: 'project',
  status: 'active',
  memberId: 'mem_soroban',
  membershipRole: 'owner',
  grantedExperiences: ['soroban'],
  permissions: ['wallets:read', 'payments:read', 'exports:read', 'contracts:read', 'rules:read', 'contracts:manage'],
};

const NO_SOROBAN_WS: WorkspaceSummary = {
  id: 'ws_merchant',
  name: 'Acme Business',
  type: 'business',
  status: 'active',
  memberId: 'mem_merchant',
  membershipRole: 'owner',
  grantedExperiences: ['merchant'],
  permissions: ['wallets:read', 'payments:read'],
};

function renderWithWorkspace(workspace: WorkspaceSummary) {
  return render(
    <WorkspaceModeProvider initialWorkspaces={[workspace]}>
      <SorobanInspectorPage />
    </WorkspaceModeProvider>,
  );
}

describe('Issue #267 / #1093: Soroban Contract Inspector inside the authenticated AppShell', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  describe('Contract ID Format Validation & Helpers', () => {
    it('validates 56-character Soroban contract IDs starting with C', () => {
      expect(isValidSorobanContractId('CCONTRACTSAC2222222222222222222222222222222222222222222')).toBe(true);
      expect(isValidSorobanContractId('CA3D5KRYM6CB7OWQ6TWYRR3Z4EK7C3Y244HJ5CXAWSWVRTZR4WMADE72')).toBe(true);
      expect(isValidSorobanContractId('invalid_contract_id')).toBe(false);
      expect(isValidSorobanContractId('')).toBe(false);
    });

    it('truncates long XDR values cleanly with expand toggle status', () => {
      const longXdr = 'AAAAEgAAAAAAAABAAAAAAACW+gAAAABAAAAIAAAAAG3vX9k4l1+Q0n5m2u8x9Z7y6w5v4u3t2s1r0q9p8o7n6m5l4k3j2i1h0g';
      const { truncated, isLong } = truncateLongXdr(longXdr, 30);
      expect(isLong).toBe(true);
      expect(truncated).toContain('...');
      expect(truncated.length).toBeLessThan(longXdr.length);
    });
  });

  describe('soroban:read granted workspace', () => {
    it('renders the inspector page with contract lookup input and tabs', () => {
      renderWithWorkspace(SOROBAN_WS);

      expect(screen.getByTestId('soroban-inspector-page')).toBeInTheDocument();
      expect(screen.getByTestId('soroban-contract-lookup-input')).toBeInTheDocument();
      expect(screen.getByTestId('soroban-view-tabs')).toBeInTheDocument();
    });

    it('shows validation error alert when invalid contract ID is submitted', () => {
      renderWithWorkspace(SOROBAN_WS);

      fireEvent.change(screen.getByTestId('soroban-contract-lookup-input'), {
        target: { value: 'not-a-valid-contract-id' },
      });
      fireEvent.click(screen.getByTestId('lookup-contract-btn'));

      expect(screen.getByTestId('contract-validation-error')).toBeInTheDocument();
    });

    it('renders the Contract Storage Explorer tab', () => {
      renderWithWorkspace(SOROBAN_WS);

      fireEvent.click(screen.getByTestId('tab-storage'));
      expect(screen.getByTestId('tab-storage')).toBeInTheDocument();
    });

    it('persists the watched contract ID scoped to the active workspace', () => {
      renderWithWorkspace(SOROBAN_WS);

      fireEvent.change(screen.getByTestId('soroban-contract-lookup-input'), {
        target: { value: 'CA3D5KRYM6CB7OWQ6TWYRR3Z4EK7C3Y244HJ5CXAWSWVRTZR4WMADE72' },
      });
      fireEvent.click(screen.getByTestId('lookup-contract-btn'));

      expect(window.localStorage.getItem('stellar-alerts:soroban-watched-contract:ws_soroban')).toBe(
        'CA3D5KRYM6CB7OWQ6TWYRR3Z4EK7C3Y244HJ5CXAWSWVRTZR4WMADE72',
      );
    });
  });

  describe('soroban experience not granted', () => {
    it('shows a non-destructive "not enabled" state instead of the inspector', () => {
      renderWithWorkspace(NO_SOROBAN_WS);

      expect(screen.getByTestId('soroban-experience-disabled')).toBeInTheDocument();
      expect(screen.queryByTestId('soroban-inspector-page')).not.toBeInTheDocument();
    });
  });
});
