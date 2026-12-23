import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { SettlementsPage } from './SettlementsPage';

vi.mock('next-auth/react', () => ({ useSession: () => ({ data: { accessToken: 'session' } }) }));
vi.mock('@/lib/workspace-mode', () => ({
  useWorkspaceMode: () => ({
    activeWorkspace: { id: 'workspace', permissions: ['payments:read', 'wallets:manage'], grantedExperiences: ['freelancer'] },
  }),
}));

afterEach(() => vi.unstubAllGlobals());

it('opens the invoice creation form and filters invoices by status', async () => {
  const invoice = {
    id: 'a', memo: 'invoice-a', amount: '10', received: '0', asset: 'XLM', status: 'pending',
    expiresAt: '2027-01-01T00:00:00Z', paymentUrl: 'web+stellar:pay?memo=invoice-a', discrepancies: [],
  };
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    json: async () => ({
      wallets: [{ id: 'wallet', label: 'Treasury', publicKey: 'G' }],
      settlements: [invoice, { ...invoice, id: 'b', memo: 'invoice-b', status: 'paid', received: '10' }],
    }),
  })));
  render(<SettlementsPage />);
  await screen.findByText('invoice-a');
  fireEvent.click(screen.getByRole('button', { name: 'New invoice' }));
  expect(screen.getByRole('dialog', { name: 'New invoice' })).toBeInTheDocument();
  expect(screen.getByLabelText('Payment memo')).toBeRequired();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

  fireEvent.click(screen.getByRole('button', { name: 'paid' }));
  expect(screen.getByRole('button', { name: 'paid' })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.queryByText('invoice-a')).not.toBeInTheDocument();
  expect(screen.getByText('invoice-b')).toBeInTheDocument();
});
