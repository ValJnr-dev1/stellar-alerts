import { isValidEd25519PublicKey } from './strkey';

export const SEP0007_PAY_PREFIX = 'web+stellar:pay';
export const MAX_MEMO_TEXT_BYTES = 28;

export interface Sep0007PayOptions {
  /** Recipient Ed25519 public key (`G...`). Secret seeds (`S...`) are rejected. */
  destination: string;
  /** Optional positive decimal amount string or number (e.g. `"25.5"` or `100`). */
  amount?: string | number;
  /** Optional asset code. `"XLM"` or `"native"` omits `asset_code`/`asset_issuer`. */
  assetCode?: string;
  /** Required when `assetCode` is a non-native issued asset (e.g. USDC, EURC). */
  assetIssuer?: string;
  /** Optional `MEMO_TEXT` value (max 28 UTF-8 bytes). */
  memo?: string;
  /** Optional message shown to the payer by compatible wallets. */
  msg?: string;
}

/**
 * Returns the UTF-8 byte length of a string without requiring Node `Buffer`.
 */
export function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

/**
 * Builds a spec-compliant SEP-0007 `web+stellar:pay` URI.
 * Throws descriptive errors for secret seeds, invalid destinations,
 * non-positive/invalid amounts, missing issued-asset issuers, or memos
 * exceeding Stellar's 28-byte `MEMO_TEXT` limit.
 */
export function buildSep0007PayUri(options: Sep0007PayOptions): string {
  const destination = options.destination?.trim() ?? '';

  if (destination.startsWith('S')) {
    throw new Error('Secret seeds (S...) are not allowed as payment destinations');
  }
  if (!isValidEd25519PublicKey(destination)) {
    throw new Error('Destination must be a valid Stellar Ed25519 public key (G...)');
  }

  const params = new URLSearchParams();
  params.set('destination', destination);

  if (options.amount !== undefined && String(options.amount).trim() !== '') {
    const rawAmount = String(options.amount).trim();
    const numeric = Number(rawAmount);
    if (!Number.isFinite(numeric) || numeric <= 0) {
      throw new Error('Amount must be a positive number');
    }
    params.set('amount', rawAmount);
  }

  const normalizedAsset = options.assetCode?.trim();
  const isNative =
    !normalizedAsset ||
    normalizedAsset.toUpperCase() === 'XLM' ||
    normalizedAsset.toLowerCase() === 'native';

  if (!isNative && normalizedAsset) {
    if (!/^[A-Za-z0-9]{1,12}$/.test(normalizedAsset)) {
      throw new Error('Asset code must be 1 to 12 alphanumeric characters');
    }
    const issuer = options.assetIssuer?.trim() ?? '';
    if (issuer.startsWith('S')) {
      throw new Error('Secret seeds (S...) are not allowed as asset issuers');
    }
    if (!isValidEd25519PublicKey(issuer)) {
      throw new Error('Issued assets require a valid Stellar issuer public key (G...)');
    }
    params.set('asset_code', normalizedAsset.toUpperCase());
    params.set('asset_issuer', issuer);
  }

  if (options.memo !== undefined && options.memo.length > 0) {
    if (utf8ByteLength(options.memo) > MAX_MEMO_TEXT_BYTES) {
      throw new Error(`Memo exceeds Stellar's ${MAX_MEMO_TEXT_BYTES}-byte MEMO_TEXT limit`);
    }
    params.set('memo', options.memo);
    params.set('memo_type', 'MEMO_TEXT');
  }

  if (options.msg !== undefined && options.msg.trim().length > 0) {
    params.set('msg', options.msg.trim());
  }

  return `${SEP0007_PAY_PREFIX}?${params.toString()}`;
}
