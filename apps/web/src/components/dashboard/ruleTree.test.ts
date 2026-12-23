import { describe, it, expect } from 'vitest';
import {
  ALLOWED_OPERATORS,
  addNode,
  connectNode,
  isRuleTreeAST,
  removeNode,
  serializeRuleTree,
  toFlatRuleAST,
  validateRuleTree,
  type CanvasNode,
  type RuleCanvasTree,
} from './ruleTree';
import type { RuleOperator } from './RuleBuilder';

const group = (id: string, logic: 'AND' | 'OR' | 'NOT', parentId: string | null = null): CanvasNode => ({
  id,
  kind: 'group',
  logic,
  parentId,
});
const cond = (id: string, parentId: string | null, value = '100', field: CanvasNode['field'] = 'amount', operator: RuleOperator = 'gt'): CanvasNode => ({
  id,
  kind: 'condition',
  field,
  operator,
  value,
  parentId,
});

/** AND( amount > 100, OR( asset is USDC, NOT( sender is GX ) ) ) */
function nestedTree(): RuleCanvasTree {
  return {
    nodes: [
      group('root', 'AND'),
      cond('c1', 'root', '100'),
      group('or', 'OR', 'root'),
      cond('c2', 'or', 'USDC', 'asset', 'eq'),
      group('not', 'NOT', 'or'),
      cond('c3', 'not', 'GXYZ', 'sender', 'eq'),
    ],
  };
}

describe('validateRuleTree', () => {
  it('accepts a nested, fully connected tree', () => {
    expect(validateRuleTree(nestedTree())).toEqual([]);
  });

  it('flags an empty canvas', () => {
    expect(validateRuleTree({ nodes: [] })).toEqual([
      expect.objectContaining({ code: 'empty', nodeId: null }),
    ]);
  });

  it('flags nodes that are not connected to the root', () => {
    const tree = { nodes: [group('root', 'AND'), cond('c1', 'root'), cond('loose', null, '5')] };
    const issues = validateRuleTree(tree);
    expect(issues).toEqual([expect.objectContaining({ code: 'disconnected', nodeId: 'loose' })]);
  });

  it('flags a node whose parent no longer exists as disconnected', () => {
    const tree = { nodes: [group('root', 'AND'), cond('c1', 'root'), cond('orphan', 'gone')] };
    expect(validateRuleTree(tree)).toEqual([expect.objectContaining({ code: 'disconnected', nodeId: 'orphan' })]);
  });

  it('flags a missing threshold and a non-numeric amount threshold', () => {
    const tree = { nodes: [group('root', 'AND'), cond('blank', 'root', '   '), cond('bad', 'root', 'lots')] };
    const codes = validateRuleTree(tree).map((issue) => [issue.nodeId, issue.code]);
    expect(codes).toEqual([
      ['blank', 'missing_threshold'],
      ['bad', 'invalid_threshold'],
    ]);
  });

  it('does not require a numeric value for non-amount fields', () => {
    const tree = { nodes: [group('root', 'AND'), cond('asset', 'root', 'USDC', 'asset', 'eq')] };
    expect(validateRuleTree(tree)).toEqual([]);
  });

  it('flags an empty AND group and a NOT group without exactly one child', () => {
    expect(validateRuleTree({ nodes: [group('root', 'AND')] })).toEqual([
      expect.objectContaining({ code: 'empty_group', nodeId: 'root' }),
    ]);
    const twoChildren = { nodes: [group('not', 'NOT'), cond('a', 'not'), cond('b', 'not')] };
    expect(validateRuleTree(twoChildren)).toEqual([expect.objectContaining({ code: 'not_arity', nodeId: 'not' })]);
  });
});

describe('connectNode and removeNode', () => {
  it('rejects a condition as a parent', () => {
    const tree = { nodes: [group('root', 'AND'), cond('c1', 'root'), cond('c2', null)] };
    expect(connectNode(tree, 'c2', 'c1')).toEqual({ ok: false, error: 'Conditions cannot have child nodes.' });
  });

  it('rejects a second input for a NOT group', () => {
    const tree = { nodes: [group('not', 'NOT'), cond('a', 'not'), cond('b', null)] };
    expect(connectNode(tree, 'b', 'not')).toEqual({ ok: false, error: 'A NOT group takes exactly one input.' });
  });

  it('rejects a connection that would create a loop', () => {
    const tree = { nodes: [group('a', 'AND'), group('b', 'OR', 'a')] };
    expect(connectNode(tree, 'a', 'b')).toEqual({ ok: false, error: 'That connection would create a loop.' });
    expect(connectNode(tree, 'a', 'a')).toEqual({ ok: false, error: 'That connection would create a loop.' });
  });

  it('connects a detached node under a group and can detach it again', () => {
    const tree = { nodes: [group('root', 'AND'), cond('loose', null)] };
    const attached = connectNode(tree, 'loose', 'root');
    expect(attached.ok && attached.tree.nodes.find((n) => n.id === 'loose')?.parentId).toBe('root');
    const detached = attached.ok ? connectNode(attached.tree, 'loose', null) : null;
    expect(detached?.ok && detached.tree.nodes.find((n) => n.id === 'loose')?.parentId).toBe(null);
  });

  it('removes a node together with everything below it', () => {
    const next = removeNode(nestedTree(), 'or');
    expect(next.nodes.map((n) => n.id).sort()).toEqual(['c1', 'root']);
  });

  it('adds a node without changing the input tree', () => {
    const base = { nodes: [group('root', 'AND')] };
    const next = addNode(base, cond('c', 'root'));
    expect(base.nodes).toHaveLength(1);
    expect(next.nodes).toHaveLength(2);
  });
});

describe('serialized AST against the rule schema', () => {
  it('serializes the nested tree to the schema', () => {
    const ast = serializeRuleTree(nestedTree());
    expect(ast).toEqual({
      root: {
        type: 'group',
        logic: 'AND',
        children: [
          { type: 'condition', field: 'amount', operator: 'gt', value: '100' },
          {
            type: 'group',
            logic: 'OR',
            children: [
              { type: 'condition', field: 'asset', operator: 'eq', value: 'USDC' },
              {
                type: 'group',
                logic: 'NOT',
                children: [{ type: 'condition', field: 'sender', operator: 'eq', value: 'GXYZ' }],
              },
            ],
          },
        ],
      },
    });
    expect(isRuleTreeAST(ast)).toBe(true);
  });

  it('refuses to serialize an invalid tree', () => {
    expect(serializeRuleTree({ nodes: [group('root', 'AND')] })).toBeNull();
  });

  it('rejects malformed ASTs', () => {
    const good = serializeRuleTree(nestedTree());
    expect(isRuleTreeAST(good)).toBe(true);
    expect(isRuleTreeAST({ root: { type: 'condition', field: 'amount', operator: 'contains', value: '1' } })).toBe(false);
    expect(isRuleTreeAST({ root: { type: 'condition', field: 'token', operator: 'eq', value: 'x' } })).toBe(false);
    expect(isRuleTreeAST({ root: { type: 'condition', field: 'amount', operator: 'gt', value: 'abc' } })).toBe(false);
    expect(isRuleTreeAST({ root: { type: 'group', logic: 'NOT', children: [] } })).toBe(false);
    expect(isRuleTreeAST({ root: { type: 'group', logic: 'AND', children: [] } })).toBe(false);
    expect(isRuleTreeAST({ root: { type: 'group', logic: 'XOR', children: [] } })).toBe(false);
    expect(isRuleTreeAST({ root: good?.root, extra: true })).toBe(false);
  });

  it('converts a flat AND/OR group of conditions to the flat RuleAST', () => {
    const ast = serializeRuleTree({
      nodes: [group('root', 'OR'), cond('a', 'root', '50'), cond('b', 'root', 'USDC', 'asset', 'eq')],
    });
    expect(ast && toFlatRuleAST(ast)).toEqual({
      logic: 'OR',
      conditions: [
        { field: 'amount', operator: 'gt', value: '50' },
        { field: 'asset', operator: 'eq', value: 'USDC' },
      ],
    });
  });

  it('returns no flat AST for nested or NOT trees', () => {
    const nested = serializeRuleTree(nestedTree());
    expect(nested && toFlatRuleAST(nested)).toBeNull();
    const not = serializeRuleTree({ nodes: [group('root', 'NOT'), cond('a', 'root')] });
    expect(not && toFlatRuleAST(not)).toBeNull();
  });

  it('keeps the operator table in step with the flat builder', () => {
    expect(ALLOWED_OPERATORS).toEqual({
      amount: ['gt', 'gte', 'lt', 'lte', 'eq'],
      asset: ['eq', 'neq'],
      sender: ['eq', 'neq', 'contains'],
    });
  });
});
