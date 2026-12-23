/**
 * Condition-tree model behind the visual rule builder (#741).
 *
 * The canvas stores nodes as a flat list. Each node points at its parent, so a
 * connection is just a `parentId`. The root is the first node without a parent.
 * Nodes that cannot be reached from the root are disconnected and block saving.
 *
 * Serialized form (`RuleTreeAST`):
 *   { root: { type: 'group', logic: 'AND' | 'OR' | 'NOT', children: [...] } }
 *   { type: 'condition', field, operator, value }
 * A NOT group takes exactly one child. A tree with one AND/OR group of plain
 * conditions also converts to the flat `RuleAST` the existing endpoint accepts.
 */
import type { RuleAST, RuleField, RuleLogic, RuleOperator } from './RuleBuilder';

export type GroupLogic = 'AND' | 'OR' | 'NOT';

export interface CanvasNode {
  id: string;
  kind: 'condition' | 'group';
  /** Group nodes only. */
  logic?: GroupLogic;
  /** Condition nodes only. */
  field?: RuleField;
  operator?: RuleOperator;
  value?: string;
  parentId: string | null;
}

export interface RuleCanvasTree {
  nodes: CanvasNode[];
}

export type RuleTreeNode =
  | { type: 'condition'; field: RuleField; operator: RuleOperator; value: string }
  | { type: 'group'; logic: GroupLogic; children: RuleTreeNode[] };

export interface RuleTreeAST {
  root: RuleTreeNode;
}

export type ValidationCode =
  | 'empty'
  | 'disconnected'
  | 'missing_threshold'
  | 'invalid_threshold'
  | 'empty_group'
  | 'not_arity';

export interface ValidationIssue {
  nodeId: string | null;
  code: ValidationCode;
  message: string;
}

/** Operators that each field accepts. Kept in step with the flat builder's table. */
export const ALLOWED_OPERATORS: Record<RuleField, RuleOperator[]> = {
  amount: ['gt', 'gte', 'lt', 'lte', 'eq'],
  asset: ['eq', 'neq'],
  sender: ['eq', 'neq', 'contains'],
};

export const RULE_FIELDS: RuleField[] = ['amount', 'asset', 'sender'];

export function emptyTree(): RuleCanvasTree {
  return { nodes: [] };
}

let counter = 0;
export function newNodeId(): string {
  counter += 1;
  return `node-${Date.now().toString(36)}-${counter}`;
}

export function addNode(tree: RuleCanvasTree, node: CanvasNode): RuleCanvasTree {
  return { nodes: [...tree.nodes, node] };
}

export function updateNode(tree: RuleCanvasTree, id: string, patch: Partial<CanvasNode>): RuleCanvasTree {
  return { nodes: tree.nodes.map((node) => (node.id === id ? { ...node, ...patch } : node)) };
}

/** Removes a node together with everything connected below it. */
export function removeNode(tree: RuleCanvasTree, id: string): RuleCanvasTree {
  const doomed = new Set<string>([id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const node of tree.nodes) {
      if (node.parentId !== null && doomed.has(node.parentId) && !doomed.has(node.id)) {
        doomed.add(node.id);
        grew = true;
      }
    }
  }
  return { nodes: tree.nodes.filter((node) => !doomed.has(node.id)) };
}

/** Returns true when `candidateParent` is `nodeId` or lies below it. */
function isDescendantOrSelf(tree: RuleCanvasTree, nodeId: string, candidateParent: string): boolean {
  let current: string | null = candidateParent;
  const seen = new Set<string>();
  while (current !== null && !seen.has(current)) {
    if (current === nodeId) return true;
    seen.add(current);
    current = tree.nodes.find((node) => node.id === current)?.parentId ?? null;
  }
  return false;
}

export type ConnectResult = { ok: true; tree: RuleCanvasTree } | { ok: false; error: string };

/**
 * Connects `childId` under `parentId` (or detaches it when `parentId` is null).
 * Rejects: a condition as parent, a second child for a NOT group, and any
 * connection that would create a cycle.
 */
export function connectNode(tree: RuleCanvasTree, childId: string, parentId: string | null): ConnectResult {
  const child = tree.nodes.find((node) => node.id === childId);
  if (!child) return { ok: false, error: 'Unknown node.' };
  if (parentId === null) return { ok: true, tree: updateNode(tree, childId, { parentId: null }) };

  const parent = tree.nodes.find((node) => node.id === parentId);
  if (!parent) return { ok: false, error: 'Unknown parent node.' };
  if (parent.kind === 'condition') return { ok: false, error: 'Conditions cannot have child nodes.' };
  if (parentId === childId || isDescendantOrSelf(tree, childId, parentId)) {
    return { ok: false, error: 'That connection would create a loop.' };
  }
  if (parent.logic === 'NOT') {
    const existing = tree.nodes.filter((node) => node.parentId === parentId && node.id !== childId);
    if (existing.length >= 1) return { ok: false, error: 'A NOT group takes exactly one input.' };
  }
  return { ok: true, tree: updateNode(tree, childId, { parentId }) };
}

/** The root is the first parentless node in insertion order. */
export function findRootId(tree: RuleCanvasTree): string | null {
  return tree.nodes.find((node) => node.parentId === null)?.id ?? null;
}

/** Ids reachable from the root by following child links. */
export function reachableIds(tree: RuleCanvasTree): Set<string> {
  const rootId = findRootId(tree);
  const reached = new Set<string>();
  if (rootId === null) return reached;
  const queue = [rootId];
  while (queue.length > 0) {
    const id = queue.shift() as string;
    if (reached.has(id)) continue;
    reached.add(id);
    for (const node of tree.nodes) {
      if (node.parentId === id) queue.push(node.id);
    }
  }
  return reached;
}

export function childrenOf(tree: RuleCanvasTree, id: string): CanvasNode[] {
  return tree.nodes.filter((node) => node.parentId === id);
}

/** Returns every problem that blocks saving. An empty list means the tree is valid. */
export function validateRuleTree(tree: RuleCanvasTree): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (tree.nodes.length === 0) {
    return [{ nodeId: null, code: 'empty', message: 'Add at least one condition.' }];
  }

  const reached = reachableIds(tree);
  for (const node of tree.nodes) {
    if (!reached.has(node.id)) {
      issues.push({
        nodeId: node.id,
        code: 'disconnected',
        message: 'This node is not connected to the rule. Connect it under the root.',
      });
      continue;
    }

    if (node.kind === 'condition') {
      const value = (node.value ?? '').trim();
      if (!value) {
        issues.push({ nodeId: node.id, code: 'missing_threshold', message: 'A value is required.' });
      } else if (node.field === 'amount' && !isNonNegativeNumber(value)) {
        issues.push({ nodeId: node.id, code: 'invalid_threshold', message: 'Amount must be a number of zero or more.' });
      }
      continue;
    }

    const childCount = childrenOf(tree, node.id).length;
    if (node.logic === 'NOT' && childCount !== 1) {
      issues.push({ nodeId: node.id, code: 'not_arity', message: 'NOT needs exactly one condition or group.' });
    } else if ((node.logic === 'AND' || node.logic === 'OR') && childCount === 0) {
      issues.push({ nodeId: node.id, code: 'empty_group', message: `${node.logic} group has no conditions.` });
    }
  }
  return issues;
}

function isNonNegativeNumber(value: string): boolean {
  if (!/^\d+(\.\d+)?$/.test(value)) return false;
  return Number.isFinite(Number(value));
}

function serializeNode(tree: RuleCanvasTree, node: CanvasNode): RuleTreeNode {
  if (node.kind === 'condition') {
    return {
      type: 'condition',
      field: node.field as RuleField,
      operator: node.operator as RuleOperator,
      value: (node.value ?? '').trim(),
    };
  }
  return {
    type: 'group',
    logic: node.logic ?? 'AND',
    children: childrenOf(tree, node.id).map((child) => serializeNode(tree, child)),
  };
}

/**
 * Serializes the tree reachable from the root. Returns null when the tree has
 * no root or does not pass validation, so callers cannot save a broken tree.
 */
export function serializeRuleTree(tree: RuleCanvasTree): RuleTreeAST | null {
  if (validateRuleTree(tree).length > 0) return null;
  const rootId = findRootId(tree);
  const root = tree.nodes.find((node) => node.id === rootId);
  if (!root) return null;
  return { root: serializeNode(tree, root) };
}

/** Converts a single AND/OR group of plain conditions to the flat RuleAST. Null otherwise. */
export function toFlatRuleAST(ast: RuleTreeAST): RuleAST | null {
  const { root } = ast;
  if (root.type !== 'group' || root.logic === 'NOT') return null;
  if (!root.children.every((child) => child.type === 'condition')) return null;
  const logic: RuleLogic = root.logic;
  return {
    logic,
    conditions: root.children.map((child) => {
      const condition = child as Extract<RuleTreeNode, { type: 'condition' }>;
      return { field: condition.field, operator: condition.operator, value: condition.value };
    }),
  };
}

const GROUP_LOGICS: GroupLogic[] = ['AND', 'OR', 'NOT'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Structural schema check for a serialized tree. It runs the same rules the
 * server should apply: known node types, known fields and operators per field,
 * non-empty values, numeric amounts, and one child for NOT.
 */
export function isRuleTreeAST(value: unknown): value is RuleTreeAST {
  if (!isRecord(value) || !isRuleTreeNode(value.root)) return false;
  return Object.keys(value).every((key) => key === 'root');
}

function isRuleTreeNode(value: unknown): value is RuleTreeNode {
  if (!isRecord(value)) return false;
  if (value.type === 'condition') {
    const { field, operator } = value;
    const threshold = value.value;
    if (typeof field !== 'string' || !(RULE_FIELDS as string[]).includes(field)) return false;
    const allowed = ALLOWED_OPERATORS[field as RuleField];
    if (typeof operator !== 'string' || !(allowed as string[]).includes(operator)) return false;
    if (typeof threshold !== 'string' || threshold.trim() === '') return false;
    if (field === 'amount' && !isNonNegativeNumber(threshold.trim())) return false;
    return Object.keys(value).every((key) => ['type', 'field', 'operator', 'value'].includes(key));
  }
  if (value.type === 'group') {
    if (typeof value.logic !== 'string' || !(GROUP_LOGICS as string[]).includes(value.logic)) return false;
    if (!Array.isArray(value.children)) return false;
    if (value.logic === 'NOT' && value.children.length !== 1) return false;
    if (value.logic !== 'NOT' && value.children.length === 0) return false;
    return value.children.every((child) => isRuleTreeNode(child));
  }
  return false;
}

/**
 * Live preview of the tree reachable from the root, with no validation. The
 * canvas shows it while the user edits, and it stays null when there is no root.
 */
export function previewRuleTree(tree: RuleCanvasTree): RuleTreeAST | null {
  const rootId = findRootId(tree);
  const root = tree.nodes.find((node) => node.id === rootId);
  if (!root) return null;
  return { root: serializeNode(tree, root) };
}
