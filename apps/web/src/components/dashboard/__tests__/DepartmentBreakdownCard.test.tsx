import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DepartmentDigest } from '@stellar-alerts/shared';
const mocks = vi.hoisted(() => ({ workspace: { id: 'workspace-a', type: 'business', permissions: ['analytics:read'], grantedExperiences: ['merchant'] }, experience: 'merchant', fetch: vi.fn() }));
vi.mock('next-auth/react', () => ({ useSession: () => ({ data: { accessToken: 'test-token' } }) }));
vi.mock('@/lib/workspace-mode', () => ({ useWorkspaceMode: () => ({ activeWorkspace: mocks.workspace, activeExperience: mocks.experience }) }));
import { DepartmentBreakdownCard } from '../DepartmentBreakdownCard';
const digest: DepartmentDigest = {
  workspaceId: 'workspace-a', windowStart: '2026-12-19T00:00:00.000Z', windowEnd: '2026-12-20T00:00:00.000Z', paymentCount: 2,
  assets: [{ asset: 'USDC', assetIssuer: 'issuer-a', paymentCount: 2, grossVolume: '9007199254740993.1234568' }],
  departments: [{ tag: 'Storefront', asset: 'USDC', assetIssuer: 'issuer-a', paymentCount: 2, grossVolume: '9007199254740993.1234568' }],
};
const response = (data = digest) => ({ ok: true, json: async () => data });
beforeEach(() => {
  mocks.workspace = { id: 'workspace-a', type: 'business', permissions: ['analytics:read'], grantedExperiences: ['merchant'] };
  mocks.experience = 'merchant'; mocks.fetch.mockReset().mockResolvedValue(response()); vi.stubGlobal('fetch', mocks.fetch);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('renders exact multi-asset strings without numeric conversion and scopes the request', async () => {
  render(<DepartmentBreakdownCard />);
  expect(await screen.findByText('Storefront')).toBeInTheDocument();
  expect(screen.getAllByText('9007199254740993.1234568')).toHaveLength(2);
  expect(mocks.fetch).toHaveBeenCalledWith(expect.stringContaining('/analytics/departments?period=24h'), expect.objectContaining({
    headers: { Authorization: 'Bearer test-token', 'x-workspace-id': 'workspace-a' }, cache: 'no-store',
  }));
});
it('fetches the selected 7d and 30d periods', async () => {
  render(<DepartmentBreakdownCard />); await screen.findByText('Storefront');
  for (const period of ['7d', '30d']) {
    fireEvent.change(screen.getByLabelText('Period'), { target: { value: period } });
    await waitFor(() => expect(mocks.fetch).toHaveBeenLastCalledWith(expect.stringContaining(`period=${period}`), expect.any(Object)));
    await screen.findByText('Storefront');
  }
});
it.each(['personal', 'missing-permission', 'non-merchant'])('does not load or render for %s', condition => {
  if (condition === 'personal') mocks.workspace.type = 'personal';
  if (condition === 'missing-permission') mocks.workspace.permissions = [];
  if (condition === 'non-merchant') mocks.experience = 'freelancer';
  render(<DepartmentBreakdownCard />);
  expect(screen.queryByRole('region')).not.toBeInTheDocument(); expect(mocks.fetch).not.toHaveBeenCalled();
});
it('shows an empty state', async () => {
  mocks.fetch.mockResolvedValue(response({ ...digest, paymentCount: 0, assets: [], departments: [] }));
  render(<DepartmentBreakdownCard />); expect(await screen.findByText('No payments in this period.')).toBeInTheDocument();
});
it('retries failed requests', async () => {
  mocks.fetch.mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce(response());
  render(<DepartmentBreakdownCard />); expect(await screen.findByRole('alert')).toHaveTextContent('Could not load');
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('Storefront')).toBeInTheDocument();
});
it('clears prior workspace data immediately and ignores late responses after switching tenants', async () => {
  let finish!: (value: ReturnType<typeof response>) => void;
  mocks.fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(response({ ...digest, workspaceId: 'workspace-b', departments: [{ ...digest.departments[0], tag: 'Workspace B' }] }));
  const view = render(<DepartmentBreakdownCard />);
  const signal = mocks.fetch.mock.calls[0][1].signal as AbortSignal;
  mocks.workspace = { ...mocks.workspace, id: 'workspace-b' }; view.rerender(<DepartmentBreakdownCard />);
  expect(signal.aborted).toBe(true);
  expect(await screen.findByText('Workspace B')).toBeInTheDocument();
  await act(async () => { finish(response()); });
  expect(screen.queryByText('Storefront')).not.toBeInTheDocument();
  expect(mocks.fetch).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ headers: expect.objectContaining({ 'x-workspace-id': 'workspace-b' }) }));
});
it('rejects a mismatched workspace response', async () => {
  mocks.fetch.mockResolvedValue(response({ ...digest, workspaceId: 'workspace-b' }));
  render(<DepartmentBreakdownCard />); await screen.findByRole('alert');
  expect(screen.queryByText('Storefront')).not.toBeInTheDocument();
});
it('hides loaded totals as soon as the workspace changes', async () => {
  const view = render(<DepartmentBreakdownCard />); await screen.findByText('Storefront');
  mocks.fetch.mockImplementationOnce(() => new Promise(() => {}));
  mocks.workspace = { ...mocks.workspace, id: 'workspace-b' }; view.rerender(<DepartmentBreakdownCard />);
  expect(screen.queryByText('Storefront')).not.toBeInTheDocument();
  expect(screen.getByRole('status')).toHaveTextContent('Loading');
});
