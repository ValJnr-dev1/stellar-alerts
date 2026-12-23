/**
 * Client-side shape of the API's `POST /soroban/auth-tree/parse` response
 * (apps/api/src/modules/soroban/auth-tree-parser.ts).
 */

export type AuthJsonValue = string | number | boolean | null | AuthJsonValue[] | { [key: string]: AuthJsonValue };

export interface AuthDecodedArg {
  type: string;
  value: AuthJsonValue;
}

export interface AuthInvocationRisk {
  level: 'high';
  reason: string;
}

export interface AuthCreateContractDetails {
  executable: { type: 'wasm'; wasmHash: string } | { type: 'stellarAsset' };
  preimage: { type: 'address'; address: string; salt: string } | { type: 'asset'; asset: string };
  constructorArgs?: AuthDecodedArg[];
}

export interface AuthTreeNode {
  id: string;
  depth: number;
  kind: 'contractFn' | 'createContract' | 'createContractV2';
  contractId: string | null;
  functionName: string | null;
  args: AuthDecodedArg[];
  createContract?: AuthCreateContractDetails;
  risk: AuthInvocationRisk | null;
  children: AuthTreeNode[];
  truncatedChildren: number;
}

export interface AuthSignatureSummary {
  present: boolean;
  type: string;
  count?: number;
  publicKeys?: string[];
}

export type AuthCredentials =
  | { type: 'sourceAccount' }
  | {
      type: 'address';
      address: string;
      addressType: 'account' | 'contract';
      nonce: string;
      signatureExpirationLedger: number;
      signature: AuthSignatureSummary;
    };

export interface ParsedAuthEntry {
  index: number;
  operationIndex?: number;
  credentials: AuthCredentials;
  root: AuthTreeNode;
  nodeCount: number;
  maxDepth: number;
  highRiskCount: number;
  truncated: boolean;
}

export interface AuthTreeParseResult {
  source: 'envelope' | 'authEntries';
  entries: ParsedAuthEntry[];
  totalNodes: number;
  highRiskCount: number;
  truncated: boolean;
  limits: { maxDepth: number; maxNodes: number };
}

/** Shortens a G.../C... strkey for badges while keeping both ends recognisable. */
export function shortenStrkey(value: string, keep = 6): string {
  return value.length > keep * 2 + 3 ? `${value.slice(0, keep)}…${value.slice(-keep)}` : value;
}

export function formatArgValue(value: AuthJsonValue): string {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/** Ids of every node in the tree, depth-first. */
export function collectNodeIds(node: AuthTreeNode): string[] {
  return [node.id, ...node.children.flatMap(collectNodeIds)];
}

/** Example tree shown before the user parses their own XDR: a router swap that ends in a token transfer. */
export const SAMPLE_AUTH_TREE: AuthTreeParseResult = {
  source: 'envelope',
  totalNodes: 4,
  highRiskCount: 2,
  truncated: false,
  limits: { maxDepth: 16, maxNodes: 1000 },
  entries: [
    {
      index: 0,
      operationIndex: 0,
      credentials: {
        type: 'address',
        address: 'GAVXRJUGGUHU6GZLAAQLUK6GU77B5FO4WF34PD5IKAGVRWC53LOXRLSS',
        addressType: 'account',
        nonce: '8167523051829472',
        signatureExpirationLedger: 1_204_880,
        signature: { present: true, type: 'vec', count: 1, publicKeys: ['GAVXRJUGGUHU6GZLAAQLUK6GU77B5FO4WF34PD5IKAGVRWC53LOXRLSS'] },
      },
      nodeCount: 4,
      maxDepth: 2,
      highRiskCount: 2,
      truncated: false,
      root: {
        id: '0',
        depth: 0,
        kind: 'contractFn',
        contractId: 'CCROUTER2222222222222222222222222222222222222222222222AB',
        functionName: 'swap_exact_tokens_for_tokens',
        args: [
          { type: 'i128', value: '1000000000' },
          { type: 'i128', value: '995000000' },
          { type: 'address', value: 'GAVXRJUGGUHU6GZLAAQLUK6GU77B5FO4WF34PD5IKAGVRWC53LOXRLSS' },
        ],
        risk: null,
        truncatedChildren: 0,
        children: [
          {
            id: '0.0',
            depth: 1,
            kind: 'contractFn',
            contractId: 'CCPOOL22222222222222222222222222222222222222222222222ABC',
            functionName: 'swap',
            args: [{ type: 'bool', value: true }],
            risk: null,
            truncatedChildren: 0,
            children: [
              {
                id: '0.0.0',
                depth: 2,
                kind: 'contractFn',
                contractId: 'CCTOKEN2222222222222222222222222222222222222222222222AB',
                functionName: 'transfer',
                args: [
                  { type: 'address', value: 'GAVXRJUGGUHU6GZLAAQLUK6GU77B5FO4WF34PD5IKAGVRWC53LOXRLSS' },
                  { type: 'address', value: 'CCPOOL22222222222222222222222222222222222222222222222ABC' },
                  { type: 'i128', value: '1000000000' },
                ],
                risk: { level: 'high', reason: 'Moves tokens out of the signer’s balance.' },
                truncatedChildren: 0,
                children: [],
              },
            ],
          },
          {
            id: '0.1',
            depth: 1,
            kind: 'contractFn',
            contractId: 'CCTOKEN2222222222222222222222222222222222222222222222AB',
            functionName: 'approve',
            args: [
              { type: 'address', value: 'GAVXRJUGGUHU6GZLAAQLUK6GU77B5FO4WF34PD5IKAGVRWC53LOXRLSS' },
              { type: 'address', value: 'CCROUTER2222222222222222222222222222222222222222222222AB' },
              { type: 'i128', value: '1000000000' },
              { type: 'u32', value: 1_205_000 },
            ],
            risk: { level: 'high', reason: 'Grants a spender an allowance over the signer’s tokens.' },
            truncatedChildren: 0,
            children: [],
          },
        ],
      },
    },
  ],
};
