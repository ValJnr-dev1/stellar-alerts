export type DepartmentPeriod = '24h' | '7d' | '30d';

export interface DepartmentAssetTotal {
  asset: string;
  assetIssuer: string | null;
  paymentCount: number;
  /** Exact decimal string; never convert settlement amounts to Number. */
  grossVolume: string;
}

export interface DepartmentDigest {
  workspaceId: string;
  windowStart: string;
  windowEnd: string;
  paymentCount: number;
  assets: DepartmentAssetTotal[];
  /** Multi-tag wallets appear once in each distinct tag. Do not sum these rows. */
  departments: (DepartmentAssetTotal & { tag: string | null })[];
}
