import {
  DocumentNode,
  FieldNode,
  FragmentDefinitionNode,
  GraphQLError,
  Kind,
  OperationDefinitionNode,
  SelectionSetNode,
} from 'graphql';

export type GraphqlPermission = 'payments:read' | 'webhooks:read' | 'soroban:read';

export interface GraphqlWorkspaceContext {
  workspaceId: string;
  userId: string;
  role: string;
  experience: string;
  permissions: Set<GraphqlPermission>;
}

export interface WalletPaymentsLoader {
  load(walletId: string): Promise<any[]>;
}

export interface GraphqlContext {
  workspaceContext?: GraphqlWorkspaceContext;
  loaders?: {
    paymentsByWalletId: WalletPaymentsLoader;
  };
}

export function resolveGraphqlWorkspaceContext(input: {
  workspaceId?: string;
  userId?: string;
  role?: string;
  experience?: string;
}): GraphqlWorkspaceContext | undefined {
  if (!input.workspaceId || !input.userId) {
    return undefined;
  }

  const role = (input.role ?? 'viewer').toLowerCase();
  const experience = (input.experience ?? 'treasury').toLowerCase();
  const permissions = new Set<GraphqlPermission>(['payments:read']);

  if (role === 'owner' || role === 'admin' || role === 'developer') {
    permissions.add('webhooks:read');
  }

  if (role === 'owner' || role === 'admin' || (role === 'developer' && experience === 'developer')) {
    permissions.add('soroban:read');
  }

  return {
    workspaceId: input.workspaceId,
    userId: input.userId,
    role,
    experience,
    permissions,
  };
}

export function requireFieldPermission(
  ctx: GraphqlContext | undefined,
  permission: GraphqlPermission,
): GraphqlWorkspaceContext {
  const ws = ctx?.workspaceContext;
  if (!ws) {
    throw new GraphQLError('Authentication and workspace context required', {
      extensions: { code: 'UNAUTHENTICATED' },
    });
  }
  if (!ws.permissions.has(permission)) {
    throw new GraphQLError(`Missing required permission: ${permission}`, {
      extensions: { code: 'FORBIDDEN', requiredPermission: permission },
    });
  }
  return ws;
}

const LIST_FIELD_WEIGHT = 10;

export function validateQueryLimits(
  document: DocumentNode,
  options: { maxDepth?: number; maxComplexity?: number } = {},
): { depth: number; complexity: number } {
  const maxDepth = options.maxDepth ?? 6;
  const maxComplexity = options.maxComplexity ?? 250;

  const fragments = new Map<string, FragmentDefinitionNode>();
  const operations: OperationDefinitionNode[] = [];

  for (const def of document.definitions) {
    if (def.kind === Kind.FRAGMENT_DEFINITION) {
      fragments.set(def.name.value, def);
    } else if (def.kind === Kind.OPERATION_DEFINITION) {
      operations.push(def);
    }
  }

  function measureSelectionSet(
    selectionSet: SelectionSetNode | undefined,
    currentDepth: number,
    visitedFragments: Set<string>,
  ): { depth: number; complexity: number } {
    if (!selectionSet) {
      return { depth: currentDepth, complexity: 0 };
    }

    let deepest = currentDepth;
    let totalComplexity = 0;

    for (const sel of selectionSet.selections) {
      if (sel.kind === Kind.FIELD) {
        const field = sel as FieldNode;
        const fieldDepth = currentDepth + 1;
        const name = field.name.value;
        const baseWeight =
          name === 'wallets' || name === 'payments' || name === 'sorobanEvents'
            ? LIST_FIELD_WEIGHT
            : 1;

        const child = measureSelectionSet(field.selectionSet, fieldDepth, visitedFragments);
        deepest = Math.max(deepest, child.depth);
        totalComplexity += baseWeight + child.complexity;
      } else if (sel.kind === Kind.INLINE_FRAGMENT) {
        const child = measureSelectionSet(sel.selectionSet, currentDepth, visitedFragments);
        deepest = Math.max(deepest, child.depth);
        totalComplexity += child.complexity;
      } else if (sel.kind === Kind.FRAGMENT_SPREAD) {
        const fragName = sel.name.value;
        if (visitedFragments.has(fragName)) continue;
        const frag = fragments.get(fragName);
        if (!frag) continue;
        const nextVisited = new Set(visitedFragments);
        nextVisited.add(fragName);
        const child = measureSelectionSet(frag.selectionSet, currentDepth, nextVisited);
        deepest = Math.max(deepest, child.depth);
        totalComplexity += child.complexity;
      }
    }

    return { depth: deepest, complexity: totalComplexity };
  }

  let overallDepth = 0;
  let overallComplexity = 0;

  for (const op of operations) {
    const res = measureSelectionSet(op.selectionSet, 0, new Set());
    overallDepth = Math.max(overallDepth, res.depth);
    overallComplexity += res.complexity;
  }

  if (overallDepth > maxDepth) {
    throw new GraphQLError(
      `Query depth ${overallDepth} exceeds maximum allowed depth of ${maxDepth}`,
      { extensions: { code: 'GRAPHQL_VALIDATION_FAILED', depth: overallDepth, maxDepth } },
    );
  }

  if (overallComplexity > maxComplexity) {
    throw new GraphQLError(
      `Query complexity ${overallComplexity} exceeds maximum allowed complexity of ${maxComplexity}`,
      {
        extensions: {
          code: 'GRAPHQL_VALIDATION_FAILED',
          complexity: overallComplexity,
          maxComplexity,
        },
      },
    );
  }

  return { depth: overallDepth, complexity: overallComplexity };
}

export function createWalletPaymentsLoader(
  fetchPaymentsForWallets: (walletIds: readonly string[], workspaceId: string) => Promise<any[]>,
  workspaceId: string,
): WalletPaymentsLoader {
  let pending: Array<{
    walletId: string;
    resolve: (rows: any[]) => void;
    reject: (err: unknown) => void;
  }> = [];
  let scheduled = false;

  const dispatch = async () => {
    const batch = pending;
    pending = [];
    scheduled = false;

    const uniqueIds = Array.from(new Set(batch.map((item) => item.walletId)));
    try {
      const rows = await fetchPaymentsForWallets(uniqueIds, workspaceId);
      const grouped = new Map<string, any[]>();
      for (const id of uniqueIds) {
        grouped.set(id, []);
      }
      for (const row of rows) {
        const list = grouped.get(row.walletId);
        if (list) list.push(row);
      }
      for (const item of batch) {
        item.resolve(grouped.get(item.walletId) ?? []);
      }
    } catch (err) {
      for (const item of batch) {
        item.reject(err);
      }
    }
  };

  return {
    load(walletId: string): Promise<any[]> {
      return new Promise((resolve, reject) => {
        pending.push({ walletId, resolve, reject });
        if (!scheduled) {
          scheduled = true;
          Promise.resolve().then(dispatch);
        }
      });
    },
  };
}
