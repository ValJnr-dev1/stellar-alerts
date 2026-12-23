import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RuleBuilderCanvas } from './RuleBuilderCanvas';
import { isRuleTreeAST } from './ruleTree';
import { RuleBuilder } from './RuleBuilder';

function nodeCards() {
  return within(screen.getByRole('list', { name: 'Rule nodes' })).getAllByRole('listitem');
}

describe('RuleBuilderCanvas', () => {
  it('starts with an AND root and one empty condition attached to it', () => {
    render(<RuleBuilderCanvas />);
    expect(nodeCards()).toHaveLength(2);
    expect(screen.getByText('AND group')).toBeInTheDocument();
    expect(screen.getByText('Condition')).toBeInTheDocument();
  });

  it('creates a condition node and a NOT group from the toolbar', async () => {
    const user = userEvent.setup();
    render(<RuleBuilderCanvas />);

    await user.click(screen.getByRole('button', { name: '+ Condition' }));
    await user.click(screen.getByRole('button', { name: '+ NOT group' }));

    expect(nodeCards()).toHaveLength(4);
    expect(screen.getByText('NOT group')).toBeInTheDocument();
  });

  it('connects a condition under a NOT group and refuses a second input for it', async () => {
    const user = userEvent.setup();
    render(<RuleBuilderCanvas />);

    await user.click(screen.getByRole('button', { name: '+ NOT group' }));
    await user.click(screen.getByRole('button', { name: '+ Condition' }));

    // New cards are appended. The last card is the new condition, attached to the root by default.
    const lastCard = () => nodeCards()[nodeCards().length - 1];
    await user.selectOptions(within(lastCard()).getByRole('combobox', { name: 'Connect to' }), 'Under NOT group');
    expect(screen.queryByRole('alert')).toBeNull();

    // A third node tries to join the NOT group, which already has one input.
    await user.click(screen.getByRole('button', { name: '+ Condition' }));
    await user.selectOptions(within(lastCard()).getByRole('combobox', { name: 'Connect to' }), 'Under NOT group');
    expect(screen.getByRole('alert')).toHaveTextContent('A NOT group takes exactly one input.');
  });

  it('flags a disconnected node and blocks saving until it is connected', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    render(<RuleBuilderCanvas onSave={onSave} />);

    await user.type(screen.getByLabelText('Node value'), '100');
    // Detach the condition from the root. It is now a second parentless node.
    const conditionCard = document.querySelector('[data-node-kind="condition"]') as HTMLElement;
    await user.selectOptions(within(conditionCard).getByRole('combobox', { name: 'Connect to' }), 'Detached');
    await user.click(screen.getByRole('button', { name: 'Validate & save tree' }));

    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByText(/not connected to the rule/)).toBeInTheDocument();
  });

  it('flags a missing threshold on a condition', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    render(<RuleBuilderCanvas onSave={onSave} />);

    await user.click(screen.getByRole('button', { name: 'Validate & save tree' }));
    expect(screen.getByText('A value is required.')).toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();
  });

  it('saves a valid nested tree as an AST that passes the schema', async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    render(<RuleBuilderCanvas onSave={onSave} />);

    await user.type(screen.getByLabelText('Node value'), '1000');
    await user.click(screen.getByRole('button', { name: 'Validate & save tree' }));

    expect(onSave).toHaveBeenCalledTimes(1);
    const ast = onSave.mock.calls[0][0];
    expect(isRuleTreeAST(ast)).toBe(true);
    expect(ast.root).toEqual({
      type: 'group',
      logic: 'AND',
      children: [{ type: 'condition', field: 'amount', operator: 'gt', value: '1000' }],
    });
    expect(screen.getByLabelText('Live AST preview').textContent).toContain('"value": "1000"');
  });

  it('shows the visual tree option only when no wallet signature is required', async () => {
    const user = userEvent.setup();
    const { unmount } = render(<RuleBuilder onSave={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Visual tree' }));
    expect(screen.getByTestId('rule-canvas')).toBeInTheDocument();
    unmount();

    render(<RuleBuilder onSave={vi.fn()} requireWalletSignature walletPublicKey="GABC" />);
    await user.click(screen.getByRole('button', { name: 'Visual tree' }));
    expect(screen.queryByTestId('rule-canvas')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Visual trees cannot be saved');
  });
});
