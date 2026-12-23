import React, { useMemo, useState } from 'react';
import type { RuleField, RuleOperator } from './RuleBuilder';
import {
  ALLOWED_OPERATORS,
  RULE_FIELDS,
  addNode,
  childrenOf,
  connectNode,
  newNodeId,
  previewRuleTree,
  removeNode,
  serializeRuleTree,
  updateNode,
  validateRuleTree,
  type CanvasNode,
  type GroupLogic,
  type RuleCanvasTree,
  type RuleTreeAST,
  type ValidationIssue,
} from './ruleTree';

const OPERATOR_LABELS: Record<RuleOperator, string> = {
  gt: '>',
  gte: '≥',
  lt: '<',
  lte: '≤',
  eq: '=',
  neq: '≠',
  contains: 'contains',
};

const FIELD_LABELS: Record<RuleField, string> = { amount: 'Amount', asset: 'Asset', sender: 'Sender' };

function initialTree(): RuleCanvasTree {
  const rootId = newNodeId();
  const conditionId = newNodeId();
  return {
    nodes: [
      { id: rootId, kind: 'group', logic: 'AND', parentId: null },
      { id: conditionId, kind: 'condition', field: 'amount', operator: 'gt', value: '', parentId: rootId },
    ],
  };
}

function depthOf(tree: RuleCanvasTree, node: CanvasNode): number {
  let depth = 0;
  let parent = node.parentId;
  const seen = new Set<string>();
  while (parent !== null && !seen.has(parent)) {
    seen.add(parent);
    depth += 1;
    parent = tree.nodes.find((n) => n.id === parent)?.parentId ?? null;
  }
  return depth;
}

interface RuleBuilderCanvasProps {
  /** Called with the serialized tree when the tree passes validation. */
  onSave?: (ast: RuleTreeAST) => void;
}

/**
 * Visual AND / OR / NOT condition tree. Nodes are cards. Each card can be
 * connected under another group with its "Connect to" control. Validation runs on
 * save and flags disconnected nodes and missing or invalid thresholds.
 */
export const RuleBuilderCanvas: React.FC<RuleBuilderCanvasProps> = ({ onSave }) => {
  const [tree, setTree] = useState<RuleCanvasTree>(initialTree);
  const [issues, setIssues] = useState<ValidationIssue[]>([]);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [savedAst, setSavedAst] = useState<RuleTreeAST | null>(null);

  const preview = useMemo(() => previewRuleTree(tree), [tree]);
  const groups = tree.nodes.filter((node) => node.kind === 'group');

  const addCondition = (parentId: string | null) => {
    const node: CanvasNode = {
      id: newNodeId(),
      kind: 'condition',
      field: 'amount',
      operator: 'gt',
      value: '',
      parentId: parentId ?? (tree.nodes.find((n) => n.parentId === null)?.id ?? null),
    };
    setTree((prev) => addNode(prev, node));
    setIssues([]);
    setSavedAst(null);
  };

  const addGroup = (logic: GroupLogic) => {
    const node: CanvasNode = {
      id: newNodeId(),
      kind: 'group',
      logic,
      parentId: tree.nodes.find((n) => n.parentId === null)?.id ?? null,
    };
    setTree((prev) => addNode(prev, node));
    setIssues([]);
    setSavedAst(null);
  };

  const connect = (childId: string, value: string) => {
    const parentId = value === '' ? null : value;
    const result = connectNode(tree, childId, parentId);
    if (result.ok) {
      setTree(result.tree);
      setConnectError(null);
    } else {
      setConnectError(result.error);
    }
    setIssues([]);
    setSavedAst(null);
  };

  const patch = (id: string, changes: Partial<CanvasNode>) => {
    setTree((prev) => updateNode(prev, id, changes));
    setIssues([]);
    setSavedAst(null);
  };

  const remove = (id: string) => {
    setTree((prev) => removeNode(prev, id));
    setIssues([]);
    setSavedAst(null);
  };

  const handleSave = () => {
    const found = validateRuleTree(tree);
    setIssues(found);
    if (found.length > 0) {
      setSavedAst(null);
      return;
    }
    const ast = serializeRuleTree(tree);
    if (!ast) return;
    setSavedAst(ast);
    onSave?.(ast);
  };

  const issuesFor = (id: string) => issues.filter((issue) => issue.nodeId === id);

  return (
    <div className="space-y-4" data-testid="rule-canvas">
      <div className="flex flex-wrap gap-2" role="toolbar" aria-label="Add nodes">
        <button type="button" onClick={() => addCondition(null)} className="px-3 py-1.5 rounded-lg text-xs font-semibold border border-slate-800 text-purple-300 hover:border-purple-500/50">
          + Condition
        </button>
        {(['AND', 'OR', 'NOT'] as GroupLogic[]).map((logic) => (
          <button
            key={logic}
            type="button"
            onClick={() => addGroup(logic)}
            className="px-3 py-1.5 rounded-lg text-xs font-semibold border border-slate-800 text-purple-300 hover:border-purple-500/50"
          >
            + {logic} group
          </button>
        ))}
      </div>

      {connectError && (
        <p className="text-sm text-red-400" role="alert">
          {connectError}
        </p>
      )}

      <ul className="space-y-2" aria-label="Rule nodes">
        {tree.nodes.map((node) => {
          const depth = depthOf(tree, node);
          const nodeIssues = issuesFor(node.id);
          const parentOptions = groups.filter((group) => group.id !== node.id);
          return (
            <li key={node.id} style={{ marginLeft: depth * 16 }}>
              <div
                className={`p-3 rounded-xl bg-slate-950 border ${nodeIssues.length ? 'border-red-500/60' : 'border-slate-800'} space-y-2`}
                data-node-kind={node.kind}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    {node.kind === 'group' ? `${node.logic} group` : 'Condition'}
                  </span>
                  <select
                    aria-label="Connect to"
                    value={node.parentId ?? ''}
                    onChange={(e) => connect(node.id, e.target.value)}
                    className="px-2 py-1 rounded-lg bg-slate-900 border border-slate-800 text-white text-xs"
                  >
                    <option value="">Detached</option>
                    {parentOptions.map((group) => (
                      <option key={group.id} value={group.id}>
                        Under {group.logic} group
                      </option>
                    ))}
                  </select>
                  <button type="button" onClick={() => remove(node.id)} aria-label="Remove node" className="ml-auto px-2 py-1 text-xs text-slate-400 hover:text-red-400">
                    ✕
                  </button>
                </div>

                {node.kind === 'group' && node.logic && (
                  <select
                    aria-label="Group logic"
                    value={node.logic}
                    onChange={(e) => patch(node.id, { logic: e.target.value as GroupLogic })}
                    className="px-2 py-1 rounded-lg bg-slate-900 border border-slate-800 text-white text-xs"
                  >
                    {(['AND', 'OR', 'NOT'] as GroupLogic[]).map((logic) => (
                      <option key={logic} value={logic}>
                        {logic}
                      </option>
                    ))}
                  </select>
                )}

                {node.kind === 'condition' && (
                  <div className="flex flex-wrap gap-2">
                    <select
                      aria-label="Node field"
                      value={node.field}
                      onChange={(e) => {
                        const field = e.target.value as RuleField;
                        patch(node.id, { field, operator: ALLOWED_OPERATORS[field][0] });
                      }}
                      className="px-2 py-1 rounded-lg bg-slate-900 border border-slate-800 text-white text-xs"
                    >
                      {RULE_FIELDS.map((field) => (
                        <option key={field} value={field}>
                          {FIELD_LABELS[field]}
                        </option>
                      ))}
                    </select>
                    <select
                      aria-label="Node operator"
                      value={node.operator}
                      onChange={(e) => patch(node.id, { operator: e.target.value as RuleOperator })}
                      className="px-2 py-1 rounded-lg bg-slate-900 border border-slate-800 text-white text-xs"
                    >
                      {ALLOWED_OPERATORS[node.field as RuleField].map((op) => (
                        <option key={op} value={op}>
                          {OPERATOR_LABELS[op]}
                        </option>
                      ))}
                    </select>
                    <input
                      aria-label="Node value"
                      type="text"
                      value={node.value ?? ''}
                      onChange={(e) => patch(node.id, { value: e.target.value })}
                      placeholder={node.field === 'amount' ? 'e.g. 100' : 'e.g. USDC'}
                      className="flex-1 min-w-[8rem] px-2 py-1 rounded-lg bg-slate-900 border border-slate-800 text-white text-xs font-mono"
                    />
                  </div>
                )}

                {node.kind === 'group' && childrenOf(tree, node.id).length === 0 && (
                  <button type="button" onClick={() => addCondition(node.id)} className="text-xs text-purple-400 hover:text-purple-300">
                    + Add condition here
                  </button>
                )}

                {nodeIssues.map((issue) => (
                  <p key={`${issue.code}-${issue.nodeId}`} className="text-xs text-red-400" role="alert">
                    {issue.message}
                  </p>
                ))}
              </div>
            </li>
          );
        })}
      </ul>

      {issues.some((issue) => issue.nodeId === null) && (
        <p className="text-sm text-red-400" role="alert">
          {issues.find((issue) => issue.nodeId === null)?.message}
        </p>
      )}

      <div className="flex justify-end">
        <button type="button" onClick={handleSave} className="px-4 py-2 rounded-xl bg-purple-600 hover:bg-purple-500 text-white font-medium text-sm">
          Validate &amp; save tree
        </button>
      </div>

      <div>
        <div className="text-xs font-semibold uppercase tracking-wider text-slate-400 mb-2">Live JSON AST</div>
        <pre aria-label="Live AST preview" className="p-3.5 rounded-xl bg-slate-950 border border-slate-800 text-xs text-slate-300 overflow-x-auto">
          {preview ? JSON.stringify(preview, null, 2) : 'Add a node to see the AST.'}
        </pre>
      </div>

      {savedAst && (
        <p className="text-xs text-emerald-400" role="status">
          Tree is valid and was passed to save.
        </p>
      )}
    </div>
  );
};
