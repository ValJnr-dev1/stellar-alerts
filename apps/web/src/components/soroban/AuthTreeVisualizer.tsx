'use client';

import React, { useMemo, useState } from 'react';
import {
  collectNodeIds,
  formatArgValue,
  shortenStrkey,
} from './authTreeModel';
import type { AuthCredentials, AuthTreeNode, AuthTreeParseResult, ParsedAuthEntry } from './authTreeModel';

export type { AuthTreeParseResult } from './authTreeModel';

/**
 * Interactive Soroban authorization call-tree (#1120).
 *
 * Renders each SorobanAuthorizationEntry as a card: who signed (source
 * account, G... account or C... smart wallet), the credential details, and
 * the nested invocation tree they approved. Calls that move funds or change
 * control (approve, transfer, upgrade, set_admin) are highlighted and carry
 * an accessible label naming the risk.
 */

export interface AuthTreeVisualizerProps {
  result: AuthTreeParseResult;
  /** Expand every node on first render (default: expand the first two levels). */
  defaultExpandAll?: boolean;
}

function SignerBadge({ credentials }: { credentials: AuthCredentials }) {
  if (credentials.type === 'sourceAccount') {
    return (
      <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-sky-500/10 text-sky-300 border border-sky-500/30">
        Transaction source account
      </span>
    );
  }
  const isContract = credentials.addressType === 'contract';
  return (
    <span
      className={`px-2 py-0.5 rounded-full text-[10px] font-semibold border font-mono ${
        isContract
          ? 'bg-purple-500/10 text-purple-300 border-purple-500/30'
          : 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30'
      }`}
      title={credentials.address}
    >
      {isContract ? 'Contract signer' : 'Account signer'} {shortenStrkey(credentials.address)}
    </span>
  );
}

function CredentialDetails({ credentials, entryIndex }: { credentials: AuthCredentials; entryIndex: number }) {
  if (credentials.type === 'sourceAccount') {
    return (
      <p className="text-[11px] text-slate-400" data-testid={`auth-credentials-${entryIndex}`}>
        Authorized by the transaction’s source account signature; no separate nonce or expiration.
      </p>
    );
  }
  const sig = credentials.signature;
  return (
    <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1 text-[11px]" data-testid={`auth-credentials-${entryIndex}`}>
      <dt className="text-slate-500">Address</dt>
      <dd className="font-mono text-slate-300 break-all">{credentials.address}</dd>
      <dt className="text-slate-500">Nonce</dt>
      <dd className="font-mono text-slate-300">{credentials.nonce}</dd>
      <dt className="text-slate-500">Signature expires at ledger</dt>
      <dd className="font-mono text-slate-300">{credentials.signatureExpirationLedger.toLocaleString('en-US')}</dd>
      <dt className="text-slate-500">Signature</dt>
      <dd className="text-slate-300">
        {sig.present
          ? `${sig.type}${sig.count !== undefined ? ` · ${sig.count} signature${sig.count === 1 ? '' : 's'}` : ''}`
          : 'Not signed yet'}
        {sig.publicKeys && sig.publicKeys.length > 0 && (
          <span className="block font-mono text-slate-400 break-all">{sig.publicKeys.join(', ')}</span>
        )}
      </dd>
    </dl>
  );
}

function nodeTitle(node: AuthTreeNode): string {
  if (node.kind === 'contractFn') return `${node.functionName ?? 'unknown'}()`;
  return node.kind === 'createContractV2' ? 'create_contract (v2, with constructor)' : 'create_contract';
}

interface NodeProps {
  node: AuthTreeNode;
  expanded: Set<string>;
  onToggle: (id: string) => void;
}

function TreeNode({ node, expanded, onToggle }: NodeProps) {
  const hasChildren = node.children.length > 0;
  const hasDetails = node.args.length > 0 || node.createContract !== undefined;
  const isOpen = expanded.has(node.id);
  const panelId = `auth-node-panel-${node.id}`;
  const risky = node.risk !== null;

  return (
    <li className="space-y-1" data-testid={`auth-node-${node.id}`}>
      <div
        className={`rounded-lg border p-2.5 ${
          risky ? 'border-rose-500/50 bg-rose-500/10' : 'border-slate-800 bg-slate-950'
        }`}
        role="group"
        aria-label={
          risky
            ? `High-risk call ${nodeTitle(node)} on ${node.contractId ?? 'a new contract'}: ${node.risk?.reason}`
            : `Call ${nodeTitle(node)} on ${node.contractId ?? 'a new contract'}`
        }
      >
        <div className="flex flex-wrap items-center gap-2">
          {hasChildren || hasDetails || node.truncatedChildren > 0 ? (
            <button
              type="button"
              onClick={() => onToggle(node.id)}
              aria-expanded={isOpen}
              aria-controls={panelId}
              data-testid={`auth-node-toggle-${node.id}`}
              className="w-5 h-5 flex items-center justify-center rounded text-slate-300 hover:bg-slate-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
            >
              <span aria-hidden="true">{isOpen ? '▾' : '▸'}</span>
              <span className="sr-only">{isOpen ? 'Collapse' : 'Expand'} {nodeTitle(node)}</span>
            </button>
          ) : (
            <span className="w-5" aria-hidden="true" />
          )}
          <span className={`font-mono text-xs font-semibold ${risky ? 'text-rose-300' : 'text-indigo-300'}`}>
            {nodeTitle(node)}
          </span>
          {node.contractId && (
            <span className="font-mono text-[10px] text-slate-400" title={node.contractId}>
              {shortenStrkey(node.contractId)}
            </span>
          )}
          <span className="text-[10px] text-slate-600">depth {node.depth}</span>
          {risky && (
            <span
              className="px-1.5 py-0.5 rounded text-[10px] font-bold uppercase tracking-wide bg-rose-500/20 text-rose-300"
              data-testid={`auth-node-risk-${node.id}`}
            >
              High risk
            </span>
          )}
        </div>
        {risky && <p className="mt-1 ml-7 text-[11px] text-rose-200">{node.risk?.reason}</p>}

      </div>

      {isOpen && (
        <div id={panelId}>
          {hasDetails && (
            <div className="ml-7 mt-1 space-y-1" data-testid={`auth-node-details-${node.id}`}>
              {node.args.length > 0 && (
                <ol className="space-y-0.5 text-[11px]" aria-label={`Arguments of ${nodeTitle(node)}`}>
                  {node.args.map((arg, i) => (
                    <li key={i} className="font-mono text-slate-300 break-all">
                      <span className="text-slate-500">#{i} {arg.type}</span> {formatArgValue(arg.value)}
                    </li>
                  ))}
                </ol>
              )}
              {node.createContract && (
                <dl className="grid grid-cols-[auto_1fr] gap-x-3 text-[11px] font-mono">
                  <dt className="text-slate-500">executable</dt>
                  <dd className="text-slate-300 break-all">
                    {node.createContract.executable.type === 'wasm'
                      ? `wasm ${node.createContract.executable.wasmHash}`
                      : 'Stellar Asset Contract'}
                  </dd>
                  <dt className="text-slate-500">deployer</dt>
                  <dd className="text-slate-300 break-all">
                    {node.createContract.preimage.type === 'address'
                      ? `${node.createContract.preimage.address} (salt ${node.createContract.preimage.salt})`
                      : `asset ${node.createContract.preimage.asset}`}
                  </dd>
                </dl>
              )}
            </div>
          )}
          {(hasChildren || node.truncatedChildren > 0) && (
            <ul className="mt-1 ml-5 pl-3 border-l border-slate-800 space-y-1">
              {node.children.map((child) => (
                <TreeNode key={child.id} node={child} expanded={expanded} onToggle={onToggle} />
              ))}
              {node.truncatedChildren > 0 && (
                <li className="text-[11px] text-amber-300" data-testid={`auth-node-truncated-${node.id}`}>
                  {node.truncatedChildren} more sub-invocation{node.truncatedChildren === 1 ? '' : 's'} not shown (depth or
                  size limit).
                </li>
              )}
            </ul>
          )}
        </div>
      )}
    </li>
  );
}

function EntryCard({
  entry,
  expanded,
  onToggle,
}: {
  entry: ParsedAuthEntry;
  expanded: Set<string>;
  onToggle: (id: string) => void;
}) {
  return (
    <section
      className="p-4 rounded-xl bg-slate-900 border border-slate-800 space-y-3"
      aria-label={`Authorization entry ${entry.index + 1}`}
      data-testid={`auth-entry-${entry.index}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-xs font-bold text-white">Entry {entry.index + 1}</h3>
        <SignerBadge credentials={entry.credentials} />
        {entry.operationIndex !== undefined && (
          <span className="text-[10px] text-slate-500">operation #{entry.operationIndex}</span>
        )}
        <span className="text-[10px] text-slate-500">
          {entry.nodeCount} call{entry.nodeCount === 1 ? '' : 's'} · max depth {entry.maxDepth}
        </span>
        {entry.highRiskCount > 0 && (
          <span className="text-[10px] font-semibold text-rose-300">{entry.highRiskCount} high-risk</span>
        )}
      </div>
      <CredentialDetails credentials={entry.credentials} entryIndex={entry.index} />
      <ul className="space-y-1" aria-label={`Invocation tree of entry ${entry.index + 1}`}>
        <TreeNode node={entry.root} expanded={expanded} onToggle={onToggle} />
      </ul>
    </section>
  );
}

function initialExpanded(result: AuthTreeParseResult, expandAll: boolean): Set<string> {
  const ids = new Set<string>();
  const visit = (node: AuthTreeNode) => {
    if (expandAll || node.depth < 2) ids.add(node.id);
    node.children.forEach(visit);
  };
  result.entries.forEach((entry) => visit(entry.root));
  return ids;
}

export function AuthTreeVisualizer({ result, defaultExpandAll = false }: AuthTreeVisualizerProps) {
  const allIds = useMemo(() => result.entries.flatMap((e) => collectNodeIds(e.root)), [result]);
  const [expanded, setExpanded] = useState<Set<string>>(() => initialExpanded(result, defaultExpandAll));
  const [trackedResult, setTrackedResult] = useState(result);
  if (trackedResult !== result) {
    // A new parse result replaces the tree; reset expansion to match it.
    setTrackedResult(result);
    setExpanded(initialExpanded(result, defaultExpandAll));
  }

  const toggle = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  if (result.entries.length === 0) {
    return (
      <p className="text-xs text-slate-400" data-testid="auth-tree-empty">
        This transaction carries no Soroban authorization entries.
      </p>
    );
  }

  return (
    <div className="space-y-3" data-testid="auth-tree-visualizer">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[11px] text-slate-400" data-testid="auth-tree-summary">
          {result.entries.length} authorization entr{result.entries.length === 1 ? 'y' : 'ies'} · {result.totalNodes}{' '}
          authorized call{result.totalNodes === 1 ? '' : 's'}
          {result.highRiskCount > 0 && (
            <span className="text-rose-300 font-semibold"> · {result.highRiskCount} high-risk</span>
          )}
        </p>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => setExpanded(new Set(allIds))}
            data-testid="auth-tree-expand-all"
            className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-[10px] font-semibold text-slate-200"
          >
            Expand all
          </button>
          <button
            type="button"
            onClick={() => setExpanded(new Set())}
            data-testid="auth-tree-collapse-all"
            className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-[10px] font-semibold text-slate-200"
          >
            Collapse all
          </button>
        </div>
      </div>
      {result.truncated && (
        <div role="status" className="p-2 rounded-lg bg-amber-500/10 border border-amber-500/30 text-[11px] text-amber-300" data-testid="auth-tree-truncated">
          Part of this tree was not expanded: it exceeds {result.limits.maxDepth} levels or {result.limits.maxNodes} calls.
        </div>
      )}
      {result.entries.map((entry) => (
        <EntryCard key={entry.index} entry={entry} expanded={expanded} onToggle={toggle} />
      ))}
    </div>
  );
}

export default AuthTreeVisualizer;
