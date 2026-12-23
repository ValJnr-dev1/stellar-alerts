import type { NftEvent, NftEventKind } from '../../../workers/watcher/nft-sentinel';

export interface NftRuleConfig {
  id: string;
  name: string;
  /** Monitored wallet public keys. The rule fires when one of them sends or receives the NFT. */
  watchedAddresses: string[];
  /** Restrict to these event kinds. Omit to match transfer, mint and burn. */
  eventKinds?: NftEventKind[];
  /** Restrict to these collection contract ids. Omit to match every collection. */
  collectionIds?: string[];
  /** Explorer network segment: `public` (default) or `testnet`. */
  network?: 'public' | 'testnet';
}

export interface NftAlertPayload {
  ruleId: string;
  ruleName: string;
  severity: 'info' | 'warning';
  title: string;
  message: string;
  nft: {
    eventId: string;
    kind: NftEventKind;
    contractId: string;
    collectionName: string;
    tokenId: string;
    from: string | null;
    to: string | null;
    txHash: string;
    ledger: number;
    timestamp: number;
  };
  links: {
    transaction: string;
    contract: string;
  };
}

export interface NftRuleEvaluation {
  matched: boolean;
  alert: NftAlertPayload | null;
  reason?: string;
}

const EXPLORER_BASE = 'https://stellar.expert/explorer';

export class NftRule {
  private readonly watched: Set<string>;

  constructor(readonly config: NftRuleConfig) {
    this.watched = new Set(config.watchedAddresses);
  }

  evaluate(event: NftEvent): NftRuleEvaluation {
    const { config } = this;

    if (config.eventKinds && !config.eventKinds.includes(event.kind)) {
      return { matched: false, alert: null, reason: 'event kind not watched' };
    }
    if (config.collectionIds && !config.collectionIds.includes(event.contractId)) {
      return { matched: false, alert: null, reason: 'collection not watched' };
    }

    const isMonitoredSender = event.from !== null && this.watched.has(event.from);
    const isMonitoredReceiver = event.to !== null && this.watched.has(event.to);
    if (!isMonitoredSender && !isMonitoredReceiver) {
      return { matched: false, alert: null, reason: 'no monitored wallet involved' };
    }

    return { matched: true, alert: this.buildAlert(event, isMonitoredSender ? 'sent' : 'received') };
  }

  private buildAlert(event: NftEvent, direction: 'sent' | 'received'): NftAlertPayload {
    const network = this.config.network ?? 'public';
    const transaction = `${EXPLORER_BASE}/${network}/tx/${event.txHash}`;
    const contract = `${EXPLORER_BASE}/${network}/contract/${event.contractId}`;
    const label = `${event.collectionName} #${event.tokenId}`;

    const title =
      event.kind === 'mint'
        ? `NFT minted: ${label}`
        : event.kind === 'burn'
          ? `NFT burned: ${label}`
          : `NFT ${direction}: ${label}`;

    const parties =
      event.kind === 'transfer'
        ? `From ${event.from} to ${event.to}.`
        : event.kind === 'mint'
          ? `Minted to ${event.to}.`
          : `Burned from ${event.from}.`;

    const message = [
      `${title}. ${parties}`,
      `Token ${event.tokenId} of collection ${event.contractId} at ledger ${event.ledger}.`,
      `Tx: ${transaction}`,
      `Contract: ${contract}`,
    ].join(' ');

    return {
      ruleId: this.config.id,
      ruleName: this.config.name,
      severity: event.kind === 'burn' ? 'warning' : 'info',
      title,
      message,
      nft: {
        eventId: event.id,
        kind: event.kind,
        contractId: event.contractId,
        collectionName: event.collectionName,
        tokenId: event.tokenId,
        from: event.from,
        to: event.to,
        txHash: event.txHash,
        ledger: event.ledger,
        timestamp: event.timestamp,
      },
      links: { transaction, contract },
    };
  }
}
