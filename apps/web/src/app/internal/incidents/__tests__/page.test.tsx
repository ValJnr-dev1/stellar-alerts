import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { SecOpsIncidentsConsole } from '../page';

let mockRole = 'user';

vi.mock('next-auth/react', () => ({
  useSession: () => ({
    data: {
      user: {
        email: 'operator@stellar-alerts.local',
        platformRole: mockRole,
      },
    },
  }),
}));

describe('SecOpsIncidentsConsole (#1105)', () => {
  beforeEach(() => {
    mockRole = 'user';
  });

  it('renders access-denied gate for standard customer users', () => {
    mockRole = 'user';
    render(
      <SecOpsIncidentsConsole
        initialIncidents={[
          {
            id: 'inc-1',
            title: 'Horizon stream stall',
            description: 'SSE stall detected',
            status: 'open',
            severity: 'high',
            slaMinutes: 60,
          },
        ]}
      />,
    );

    expect(screen.getByText('Access Denied')).toBeInTheDocument();
    expect(screen.queryByText('Horizon stream stall')).not.toBeInTheDocument();
  });

  it('allows secops role to view and transition incident status', async () => {
    mockRole = 'secops';
    const onTransition = vi.fn();

    render(
      <SecOpsIncidentsConsole
        initialIncidents={[
          {
            id: 'inc-1',
            title: 'Horizon stream stall',
            description: 'SSE stall detected',
            status: 'open',
            severity: 'high',
            slaMinutes: 60,
          },
        ]}
        onTransition={onTransition}
      />,
    );

    expect(screen.getByText('Horizon stream stall')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Mark investigating' }));

    expect(onTransition).toHaveBeenCalledWith('inc-1', 'investigating');
    expect(await screen.findByText(/investigating · high/i)).toBeInTheDocument();
  });
});
