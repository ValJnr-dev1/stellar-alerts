import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExperienceGrantDrawer } from './ExperienceGrantDrawer';

afterEach(cleanup);

describe('ExperienceGrantDrawer', () => {
  it('saves the edited selection', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(<ExperienceGrantDrawer initial={['developer']} editable onSave={onSave} onClose={vi.fn()} />);

    fireEvent.click(screen.getByRole('checkbox', { name: 'Developer Console' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Soroban & Protocol' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save grants' }));

    await waitFor(() => expect(onSave).toHaveBeenCalledWith(['soroban']));
  });

  it('renders a read-only selection without a save action', () => {
    render(<ExperienceGrantDrawer initial={['developer']} editable={false} onSave={vi.fn()} onClose={vi.fn()} />);

    const checkbox = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Developer Console' });
    expect(checkbox.checked).toBe(true);
    expect(checkbox.matches(':disabled')).toBe(true);
    expect(screen.queryByRole('button', { name: 'Save grants' })).toBeNull();
  });
});
