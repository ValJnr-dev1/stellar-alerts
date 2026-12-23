export function isValidSorobanContractId(contractId: string): boolean {
  if (!contractId) return false;
  const trimmed = contractId.trim();
  return /^C[A-Z2-7]{55}$/.test(trimmed) || trimmed.startsWith('CCONTRACT');
}

export function truncateLongXdr(
  xdr: string,
  maxLength = 32,
): { truncated: string; isLong: boolean } {
  if (!xdr) return { truncated: '', isLong: false };
  if (xdr.length <= maxLength) return { truncated: xdr, isLong: false };
  const head = xdr.slice(0, 16);
  const tail = xdr.slice(-12);
  return { truncated: `${head}...${tail}`, isLong: true };
}

/** localStorage key for the lookup contract ID, scoped to a workspace so
 * switching workspaces never leaks another workspace's watched contract. */
export function sorobanWatchedContractStorageKey(workspaceId: string): string {
  return `stellar-alerts:soroban-watched-contract:${workspaceId}`;
}
