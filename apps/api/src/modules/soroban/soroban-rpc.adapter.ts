import { rpc, xdr } from 'stellar-sdk';

/**
 * Thin access to the shared Soroban RPC client for the soroban analysis
 * routes. `lib/soroban` is loaded lazily so the pure parsers/analyzers and
 * their route tests never pull in Prisma, Redis or env validation.
 */
export type SorobanRpcClient = Pick<rpc.Server, 'getTransaction'>;

export async function getSorobanRpcClient(): Promise<SorobanRpcClient> {
  const { sorobanServer } = await import('../../lib/soroban');
  return sorobanServer as SorobanRpcClient;
}

export interface FetchedEnvelope {
  envelope: xdr.TransactionEnvelope;
  ledger: number;
}

/** Transaction envelope for a hash, or null when the RPC no longer (or never) had it. */
export async function fetchTransactionEnvelope(txHash: string, client?: SorobanRpcClient): Promise<FetchedEnvelope | null> {
  const server = client ?? (await getSorobanRpcClient());
  const response = await server.getTransaction(txHash);
  if (response.status === rpc.Api.GetTransactionStatus.NOT_FOUND) return null;
  return { envelope: response.envelopeXdr, ledger: response.ledger };
}
