import { StrKey, scValToNative, xdr } from 'stellar-sdk';
import type { SorobanEventRecord, SorobanEventSource } from './bridge-sentinel';

/**
 * NFT transfer / mint / burn sentinel for SEP-0041-style Soroban contracts (#737).
 *
 * How NFT events are told apart from fungible SEP-0041 events
 * ----------------------------------------------------------
 * The event wire format does not carry a type tag, so the decoder never guesses
 * from the value alone. It relies on three rules:
 *
 *  1. Only contracts registered as NFT collections (`NftCollectionConfig`) are
 *     decoded. A fungible token contract that is not registered is skipped.
 *  2. Shape: an NFT `transfer` has exactly 3 topics `[symbol, from, to]` and the
 *     token id as its data. A fungible SEP-0041 `transfer` carries the amount as
 *     data. Within a registered NFT collection the data is the token id.
 *  3. A CAP-67 SAC transfer carries the asset name as a 4th topic. Any event
 *     with more topics than the NFT shape is treated as fungible and skipped.
 *
 * Anything that does not match these shapes, or whose token id is not a
 * non-negative integer, is skipped (returns `null`) instead of being guessed.
 */

export type NftEventKind = 'transfer' | 'mint' | 'burn';

export interface NftCollectionConfig {
  contractId: string;
  name: string;
}

export interface NftEvent {
  id: string;
  kind: NftEventKind;
  contractId: string;
  collectionName: string;
  txHash: string;
  ledger: number;
  /** Token id as a decimal string (arbitrary-precision safe). */
  tokenId: string;
  /** Sender public key. `null` for `mint`. */
  from: string | null;
  /** Receiver public key. `null` for `burn`. */
  to: string | null;
  timestamp: number;
}

const NFT_KINDS: ReadonlySet<string> = new Set<NftEventKind>(['transfer', 'mint', 'burn']);

function decodeTopic(raw: string): unknown | undefined {
  try {
    return scValToNative(xdr.ScVal.fromXDR(raw, 'base64'));
  } catch {
    return undefined;
  }
}

function isAccountOrContract(value: unknown): value is string {
  return typeof value === 'string' && (StrKey.isValidEd25519PublicKey(value) || StrKey.isValidContract(value));
}

/** Returns the token id as a decimal string, or null when it is not a non-negative integer. */
function tokenIdFromData(raw: string): string | null {
  const native = decodeTopic(raw);
  if (typeof native === 'bigint') return native >= 0n ? native.toString() : null;
  if (typeof native === 'number' && Number.isSafeInteger(native) && native >= 0) return String(native);
  return null;
}

/**
 * Decodes one Soroban contract event into an NFT event. Returns `null` for
 * unregistered contracts, fungible-shaped events, and anything undecodable.
 */
export function parseNftEvent(
  record: SorobanEventRecord,
  collections: ReadonlyMap<string, NftCollectionConfig>,
): NftEvent | null {
  const collection = collections.get(record.contractId);
  if (!collection) return null;

  const topics = record.topics ?? [];
  if (topics.length < 2 || topics.length > 3) return null; // 4+ topics = CAP-67 fungible transfer

  const action = decodeTopic(topics[0]);
  if (typeof action !== 'string' || !NFT_KINDS.has(action)) return null;
  const kind = action as NftEventKind;

  // Topic count must match the NFT shape for the kind.
  const expectedTopics = kind === 'transfer' ? 3 : 2;
  if (topics.length !== expectedTopics) return null;

  let from: string | null = null;
  let to: string | null = null;
  if (kind === 'transfer') {
    const fromValue = decodeTopic(topics[1]);
    const toValue = decodeTopic(topics[2]);
    if (!isAccountOrContract(fromValue) || !isAccountOrContract(toValue)) return null;
    from = fromValue;
    to = toValue;
  } else if (kind === 'mint') {
    const toValue = decodeTopic(topics[1]);
    if (!isAccountOrContract(toValue)) return null;
    to = toValue;
  } else {
    const fromValue = decodeTopic(topics[1]);
    if (!isAccountOrContract(fromValue)) return null;
    from = fromValue;
  }

  const tokenId = tokenIdFromData(record.value);
  if (tokenId === null) return null;

  return {
    id: record.id,
    kind,
    contractId: record.contractId,
    collectionName: collection.name,
    txHash: record.txHash,
    ledger: record.ledger,
    tokenId,
    from,
    to,
    timestamp: record.closedAt,
  };
}

export interface NftSentinelOptions {
  source: SorobanEventSource;
  collections: NftCollectionConfig[];
  onEvent?: (event: NftEvent) => Promise<void> | void;
}

/**
 * Polls registered NFT collections for events from the last seen ledger and
 * emits each decoded event once (de-duplicated by event id). The caller owns
 * the polling cadence: invoke `poll()` on whatever interval the worker uses.
 */
export class NftSentinel {
  private readonly source: SorobanEventSource;
  private readonly collections: Map<string, NftCollectionConfig>;
  private readonly onEvent?: (event: NftEvent) => Promise<void> | void;
  private lastLedger: number | null = null;
  private seenEventIds = new Set<string>();

  constructor(options: NftSentinelOptions) {
    this.source = options.source;
    this.collections = new Map(options.collections.map((c) => [c.contractId, c] as const));
    this.onEvent = options.onEvent;
  }

  async poll(): Promise<NftEvent[]> {
    if (this.lastLedger === null) {
      this.lastLedger = await this.source.getLatestLedger();
    }
    const fromLedger = this.lastLedger;
    const records = await this.source.fetchEvents([...this.collections.keys()], fromLedger);

    const emitted: NftEvent[] = [];
    let maxLedger = fromLedger;
    for (const record of records) {
      maxLedger = Math.max(maxLedger, record.ledger);
      if (this.seenEventIds.has(record.id)) continue;
      const event = parseNftEvent(record, this.collections);
      this.seenEventIds.add(record.id);
      if (!event) continue;
      emitted.push(event);
      if (this.onEvent) await this.onEvent(event);
    }
    this.lastLedger = maxLedger + 1;
    return emitted;
  }
}
