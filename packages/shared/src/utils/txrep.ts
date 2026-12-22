import { StrKey, xdr } from 'stellar-sdk';

export type TxrepEnvelopeType =
  | 'ENVELOPE_TYPE_TX_V0'
  | 'ENVELOPE_TYPE_TX'
  | 'ENVELOPE_TYPE_TX_FEE_BUMP';

export type TxrepDiffKind = 'added' | 'removed' | 'changed';

export interface TxrepDiffEntry {
  kind: TxrepDiffKind;
  key: string;
  before: string | null;
  after: string | null;
  commentBefore: string | null;
  commentAfter: string | null;
}

export interface TxrepDiffResult {
  hasChanges: boolean;
  totalChanges: number;
  addedCount: number;
  removedCount: number;
  changedCount: number;
  changes: TxrepDiffEntry[];
  unifiedDiff: string;
}

interface ParsedLine {
  key: string;
  value: string;
  comment: string | null;
}

const STROOPS_PER_UNIT = 10_000_000n;

function formatStroops(stroops: string | bigint, assetLabel?: string): string {
  const n = typeof stroops === 'bigint' ? stroops : BigInt(stroops);
  const neg = n < 0n;
  const abs = neg ? -n : n;
  const whole = abs / STROOPS_PER_UNIT;
  const frac = (abs % STROOPS_PER_UNIT).toString().padStart(7, '0');
  const formatted = `${neg ? '-' : ''}${whole.toString()}.${frac}`;
  return assetLabel ? `${formatted} ${assetLabel}` : formatted;
}

function encodeAccountId(accountId: xdr.AccountId): string {
  return StrKey.encodeEd25519PublicKey(accountId.ed25519());
}

function decodeAccountId(address: string): xdr.AccountId {
  const raw = StrKey.decodeEd25519PublicKey(address);
  return xdr.PublicKey.publicKeyTypeEd25519(raw);
}

function encodeMuxedAccount(muxed: xdr.MuxedAccount): string {
  if (muxed.switch().name === 'keyTypeMuxedEd25519') {
    return StrKey.encodeMed25519PublicKey(muxed.toXDR().subarray(4));
  }
  return StrKey.encodeEd25519PublicKey(muxed.ed25519());
}

function decodeMuxedAccount(address: string): xdr.MuxedAccount {
  if (address.startsWith('M')) {
    const raw = StrKey.decodeMed25519PublicKey(address);
    const ed25519 = raw.subarray(0, 32);
    const idBuf = raw.subarray(32, 40);
    const id = xdr.Uint64.fromXDR(idBuf);
    return xdr.MuxedAccount.keyTypeMuxedEd25519(
      new xdr.MuxedAccountMed25519({ id, ed25519 })
    );
  }
  return xdr.MuxedAccount.keyTypeEd25519(StrKey.decodeEd25519PublicKey(address));
}

function encodeAsset(asset: xdr.Asset): { text: string; code: string } {
  const kind = asset.switch().name;
  if (kind === 'assetTypeNative') {
    return { text: 'XLM', code: 'XLM' };
  }
  if (kind === 'assetTypeCreditAlphanum4') {
    const a4 = asset.alphaNum4();
    const code = a4.assetCode().toString('ascii').replace(/\0+$/, '');
    const issuer = encodeAccountId(a4.issuer());
    return { text: `${code}:${issuer}`, code };
  }
  if (kind === 'assetTypeCreditAlphanum12') {
    const a12 = asset.alphaNum12();
    const code = a12.assetCode().toString('ascii').replace(/\0+$/, '');
    const issuer = encodeAccountId(a12.issuer());
    return { text: `${code}:${issuer}`, code };
  }
  throw new Error(`Unsupported asset type: ${kind}`);
}

function decodeAsset(value: string): xdr.Asset {
  if (value === 'XLM' || value === 'native') {
    return xdr.Asset.assetTypeNative();
  }
  const sep = value.indexOf(':');
  if (sep <= 0) {
    throw new Error(`Invalid SEP-0011 asset string: "${value}"`);
  }
  const code = value.slice(0, sep);
  const issuer = decodeAccountId(value.slice(sep + 1));
  if (code.length <= 4) {
    const buf = Buffer.alloc(4);
    buf.write(code, 0, 'ascii');
    return xdr.Asset.assetTypeCreditAlphanum4(
      new xdr.AlphaNum4({ assetCode: buf, issuer })
    );
  }
  if (code.length <= 12) {
    const buf = Buffer.alloc(12);
    buf.write(code, 0, 'ascii');
    return xdr.Asset.assetTypeCreditAlphanum12(
      new xdr.AlphaNum12({ assetCode: buf, issuer })
    );
  }
  throw new Error(`Asset code exceeds 12 characters: "${code}"`);
}

function encodeChangeTrustAsset(asset: xdr.ChangeTrustAsset): { text: string; code: string } {
  const kind = asset.switch().name;
  if (kind === 'assetTypePoolShare') {
    return {
      text: `poolShare:${asset.toXDR('base64')}`,
      code: 'POOL',
    };
  }
  return encodeAsset(xdr.Asset.fromXDR(asset.toXDR()));
}

function decodeChangeTrustAsset(value: string): xdr.ChangeTrustAsset {
  if (value.startsWith('poolShare:')) {
    return xdr.ChangeTrustAsset.fromXDR(value.slice('poolShare:'.length), 'base64');
  }
  const asset = decodeAsset(value);
  return xdr.ChangeTrustAsset.fromXDR(asset.toXDR());
}

function encodeSignerKey(key: xdr.SignerKey): string {
  const kind = key.switch().name;
  if (kind === 'signerKeyTypeEd25519') {
    return StrKey.encodeEd25519PublicKey(key.ed25519());
  }
  if (kind === 'signerKeyTypePreAuthTx') {
    return StrKey.encodePreAuthTx(key.preAuthTx());
  }
  if (kind === 'signerKeyTypeHashX') {
    return StrKey.encodeSha256Hash(key.hashX());
  }
  if (kind === 'signerKeyTypeEd25519SignedPayload') {
    return StrKey.encodeSignedPayload(key.ed25519SignedPayload().toXDR());
  }
  throw new Error(`Unsupported signer key type: ${kind}`);
}

function decodeSignerKey(value: string): xdr.SignerKey {
  if (value.startsWith('G')) {
    return xdr.SignerKey.signerKeyTypeEd25519(StrKey.decodeEd25519PublicKey(value));
  }
  if (value.startsWith('T')) {
    return xdr.SignerKey.signerKeyTypePreAuthTx(StrKey.decodePreAuthTx(value));
  }
  if (value.startsWith('X')) {
    return xdr.SignerKey.signerKeyTypeHashX(StrKey.decodeSha256Hash(value));
  }
  if (value.startsWith('P')) {
    return xdr.SignerKey.signerKeyTypeEd25519SignedPayload(
      xdr.SignerKeyEd25519SignedPayload.fromXDR(StrKey.decodeSignedPayload(value))
    );
  }
  throw new Error(`Unsupported signer key StrKey: "${value}"`);
}

function escapeQuotedString(raw: string): string {
  return JSON.stringify(raw);
}

function unescapeQuotedString(raw: string): string {
  if (raw.startsWith('"') && raw.endsWith('"')) {
    return JSON.parse(raw) as string;
  }
  return raw;
}

function pushLine(lines: string[], key: string, value: string, comment?: string): void {
  if (comment) {
    lines.push(`${key}: ${value} (${comment})`);
  } else {
    lines.push(`${key}: ${value}`);
  }
}

function serializeMemo(lines: string[], prefix: string, memo: xdr.Memo): void {
  const kind = memo.switch().name;
  switch (kind) {
    case 'memoNone':
      pushLine(lines, `${prefix}.memo.type`, 'MEMO_NONE');
      break;
    case 'memoText':
      pushLine(lines, `${prefix}.memo.type`, 'MEMO_TEXT');
      pushLine(lines, `${prefix}.memo.text`, escapeQuotedString(memo.text().toString('utf8')));
      break;
    case 'memoId':
      pushLine(lines, `${prefix}.memo.type`, 'MEMO_ID');
      pushLine(lines, `${prefix}.memo.id`, memo.id().toString());
      break;
    case 'memoHash':
      pushLine(lines, `${prefix}.memo.type`, 'MEMO_HASH');
      pushLine(lines, `${prefix}.memo.hash`, Buffer.from(memo.hash()).toString('hex'));
      break;
    case 'memoReturn':
      pushLine(lines, `${prefix}.memo.type`, 'MEMO_RETURN');
      pushLine(lines, `${prefix}.memo.retHash`, Buffer.from(memo.retHash()).toString('hex'));
      break;
    default:
      throw new Error(`Unsupported memo type: ${kind}`);
  }
}

function serializePreconditions(
  lines: string[],
  prefix: string,
  cond: xdr.Preconditions
): void {
  const kind = cond.switch().name;
  if (kind === 'precondNone') {
    pushLine(lines, `${prefix}.cond.type`, 'PRECOND_NONE');
    return;
  }
  if (kind === 'precondTime') {
    const tb = cond.timeBounds();
    pushLine(lines, `${prefix}.cond.type`, 'PRECOND_TIME');
    pushLine(lines, `${prefix}.cond.timeBounds.minTime`, tb.minTime().toString());
    pushLine(lines, `${prefix}.cond.timeBounds.maxTime`, tb.maxTime().toString());
    return;
  }
  if (kind === 'precondV2') {
    const v2 = cond.v2();
    pushLine(lines, `${prefix}.cond.type`, 'PRECOND_V2');
    const tb = v2.timeBounds();
    pushLine(lines, `${prefix}.cond.v2.timeBounds._present`, tb ? 'true' : 'false');
    if (tb) {
      pushLine(lines, `${prefix}.cond.v2.timeBounds.minTime`, tb.minTime().toString());
      pushLine(lines, `${prefix}.cond.v2.timeBounds.maxTime`, tb.maxTime().toString());
    }
    const lb = v2.ledgerBounds();
    pushLine(lines, `${prefix}.cond.v2.ledgerBounds._present`, lb ? 'true' : 'false');
    if (lb) {
      pushLine(lines, `${prefix}.cond.v2.ledgerBounds.minLedger`, lb.minLedger().toString());
      pushLine(lines, `${prefix}.cond.v2.ledgerBounds.maxLedger`, lb.maxLedger().toString());
    }
    const minSeq = v2.minSeqNum();
    pushLine(lines, `${prefix}.cond.v2.minSeqNum._present`, minSeq ? 'true' : 'false');
    if (minSeq) {
      pushLine(lines, `${prefix}.cond.v2.minSeqNum`, minSeq.toString());
    }
    pushLine(lines, `${prefix}.cond.v2.minSeqAge`, v2.minSeqAge().toString());
    pushLine(lines, `${prefix}.cond.v2.minSeqLedgerGap`, v2.minSeqLedgerGap().toString());
    const signers = v2.extraSigners();
    pushLine(lines, `${prefix}.cond.v2.extraSigners.len`, signers.length.toString());
    signers.forEach((signer, idx) => {
      pushLine(lines, `${prefix}.cond.v2.extraSigners[${idx}]`, encodeSignerKey(signer));
    });
    return;
  }
  throw new Error(`Unsupported precondition type: ${kind}`);
}

function serializeOperation(lines: string[], opPrefix: string, op: xdr.Operation): void {
  const src = op.sourceAccount();
  pushLine(lines, `${opPrefix}.sourceAccount._present`, src ? 'true' : 'false');
  if (src) {
    pushLine(lines, `${opPrefix}.sourceAccount`, encodeMuxedAccount(src));
  }

  const body = op.body();
  const kind = body.switch().name;

  switch (kind) {
    case 'createAccount': {
      const b = body.createAccountOp();
      pushLine(lines, `${opPrefix}.body.type`, 'CREATE_ACCOUNT');
      pushLine(lines, `${opPrefix}.body.createAccountOp.destination`, encodeAccountId(b.destination()));
      const bal = b.startingBalance().toString();
      pushLine(
        lines,
        `${opPrefix}.body.createAccountOp.startingBalance`,
        bal,
        formatStroops(bal, 'XLM')
      );
      break;
    }
    case 'payment': {
      const b = body.paymentOp();
      const asset = encodeAsset(b.asset());
      const amt = b.amount().toString();
      pushLine(lines, `${opPrefix}.body.type`, 'PAYMENT');
      pushLine(lines, `${opPrefix}.body.paymentOp.destination`, encodeMuxedAccount(b.destination()));
      pushLine(lines, `${opPrefix}.body.paymentOp.asset`, asset.text);
      pushLine(lines, `${opPrefix}.body.paymentOp.amount`, amt, formatStroops(amt, asset.code));
      break;
    }
    case 'manageSellOffer': {
      const b = body.manageSellOfferOp();
      const selling = encodeAsset(b.selling());
      const buying = encodeAsset(b.buying());
      const amt = b.amount().toString();
      pushLine(lines, `${opPrefix}.body.type`, 'MANAGE_SELL_OFFER');
      pushLine(lines, `${opPrefix}.body.manageSellOfferOp.selling`, selling.text);
      pushLine(lines, `${opPrefix}.body.manageSellOfferOp.buying`, buying.text);
      pushLine(
        lines,
        `${opPrefix}.body.manageSellOfferOp.amount`,
        amt,
        formatStroops(amt, selling.code)
      );
      pushLine(lines, `${opPrefix}.body.manageSellOfferOp.price.n`, b.price().n().toString());
      pushLine(lines, `${opPrefix}.body.manageSellOfferOp.price.d`, b.price().d().toString());
      pushLine(lines, `${opPrefix}.body.manageSellOfferOp.offerID`, b.offerId().toString());
      break;
    }
    case 'manageBuyOffer': {
      const b = body.manageBuyOfferOp();
      const selling = encodeAsset(b.selling());
      const buying = encodeAsset(b.buying());
      const amt = b.buyAmount().toString();
      pushLine(lines, `${opPrefix}.body.type`, 'MANAGE_BUY_OFFER');
      pushLine(lines, `${opPrefix}.body.manageBuyOfferOp.selling`, selling.text);
      pushLine(lines, `${opPrefix}.body.manageBuyOfferOp.buying`, buying.text);
      pushLine(
        lines,
        `${opPrefix}.body.manageBuyOfferOp.buyAmount`,
        amt,
        formatStroops(amt, buying.code)
      );
      pushLine(lines, `${opPrefix}.body.manageBuyOfferOp.price.n`, b.price().n().toString());
      pushLine(lines, `${opPrefix}.body.manageBuyOfferOp.price.d`, b.price().d().toString());
      pushLine(lines, `${opPrefix}.body.manageBuyOfferOp.offerID`, b.offerId().toString());
      break;
    }
    case 'createPassiveSellOffer': {
      const b = body.createPassiveSellOfferOp();
      const selling = encodeAsset(b.selling());
      const buying = encodeAsset(b.buying());
      const amt = b.amount().toString();
      pushLine(lines, `${opPrefix}.body.type`, 'CREATE_PASSIVE_SELL_OFFER');
      pushLine(lines, `${opPrefix}.body.createPassiveSellOfferOp.selling`, selling.text);
      pushLine(lines, `${opPrefix}.body.createPassiveSellOfferOp.buying`, buying.text);
      pushLine(
        lines,
        `${opPrefix}.body.createPassiveSellOfferOp.amount`,
        amt,
        formatStroops(amt, selling.code)
      );
      pushLine(lines, `${opPrefix}.body.createPassiveSellOfferOp.price.n`, b.price().n().toString());
      pushLine(lines, `${opPrefix}.body.createPassiveSellOfferOp.price.d`, b.price().d().toString());
      break;
    }
    case 'setOptions': {
      const b = body.setOptionsOp();
      pushLine(lines, `${opPrefix}.body.type`, 'SET_OPTIONS');
      const inflationDest = b.inflationDest();
      pushLine(
        lines,
        `${opPrefix}.body.setOptionsOp.inflationDest._present`,
        inflationDest ? 'true' : 'false'
      );
      if (inflationDest) {
        pushLine(
          lines,
          `${opPrefix}.body.setOptionsOp.inflationDest`,
          encodeAccountId(inflationDest)
        );
      }

      const optUint = (field: string, val: number | undefined | null) => {
        const present = val !== undefined && val !== null;
        pushLine(lines, `${opPrefix}.body.setOptionsOp.${field}._present`, present ? 'true' : 'false');
        if (present) {
          pushLine(lines, `${opPrefix}.body.setOptionsOp.${field}`, String(val));
        }
      };

      optUint('clearFlags', b.clearFlags());
      optUint('setFlags', b.setFlags());
      optUint('masterWeight', b.masterWeight());
      optUint('lowThreshold', b.lowThreshold());
      optUint('medThreshold', b.medThreshold());
      optUint('highThreshold', b.highThreshold());

      const homeDomain = b.homeDomain();
      pushLine(
        lines,
        `${opPrefix}.body.setOptionsOp.homeDomain._present`,
        homeDomain !== undefined && homeDomain !== null ? 'true' : 'false'
      );
      if (homeDomain !== undefined && homeDomain !== null) {
        pushLine(
          lines,
          `${opPrefix}.body.setOptionsOp.homeDomain`,
          escapeQuotedString(homeDomain.toString('utf8'))
        );
      }

      const signer = b.signer();
      pushLine(lines, `${opPrefix}.body.setOptionsOp.signer._present`, signer ? 'true' : 'false');
      if (signer) {
        pushLine(lines, `${opPrefix}.body.setOptionsOp.signer.key`, encodeSignerKey(signer.key()));
        pushLine(lines, `${opPrefix}.body.setOptionsOp.signer.weight`, signer.weight().toString());
      }
      break;
    }
    case 'changeTrust': {
      const b = body.changeTrustOp();
      const line = encodeChangeTrustAsset(b.line());
      const limit = b.limit().toString();
      pushLine(lines, `${opPrefix}.body.type`, 'CHANGE_TRUST');
      pushLine(lines, `${opPrefix}.body.changeTrustOp.line`, line.text);
      pushLine(
        lines,
        `${opPrefix}.body.changeTrustOp.limit`,
        limit,
        formatStroops(limit, line.code)
      );
      break;
    }
    case 'accountMerge': {
      pushLine(lines, `${opPrefix}.body.type`, 'ACCOUNT_MERGE');
      pushLine(
        lines,
        `${opPrefix}.body.destination`,
        encodeMuxedAccount(body.destination())
      );
      break;
    }
    case 'manageData': {
      const b = body.manageDataOp();
      pushLine(lines, `${opPrefix}.body.type`, 'MANAGE_DATA');
      pushLine(
        lines,
        `${opPrefix}.body.manageDataOp.dataName`,
        escapeQuotedString(b.dataName().toString('utf8'))
      );
      const val = b.dataValue();
      pushLine(
        lines,
        `${opPrefix}.body.manageDataOp.dataValue._present`,
        val ? 'true' : 'false'
      );
      if (val) {
        pushLine(
          lines,
          `${opPrefix}.body.manageDataOp.dataValue`,
          Buffer.from(val).toString('hex')
        );
      }
      break;
    }
    case 'bumpSequence': {
      const b = body.bumpSequenceOp();
      pushLine(lines, `${opPrefix}.body.type`, 'BUMP_SEQUENCE');
      pushLine(lines, `${opPrefix}.body.bumpSequenceOp.bumpTo`, b.bumpTo().toString());
      break;
    }
    default: {
      // Lossless XDR fallback for remaining Stellar/Soroban operation variants
      pushLine(lines, `${opPrefix}.body.type`, `XDR_${kind}`);
      pushLine(lines, `${opPrefix}.body.xdr`, body.toXDR('base64'));
      break;
    }
  }
}

function serializeSignatures(
  lines: string[],
  prefix: string,
  signatures: xdr.DecoratedSignature[]
): void {
  pushLine(lines, `${prefix}.len`, signatures.length.toString());
  signatures.forEach((sig, idx) => {
    pushLine(lines, `${prefix}[${idx}].hint`, Buffer.from(sig.hint()).toString('hex'));
    pushLine(lines, `${prefix}[${idx}].signature`, Buffer.from(sig.signature()).toString('hex'));
  });
}

function serializeTxV1(lines: string[], prefix: string, tx: xdr.Transaction): void {
  pushLine(lines, `${prefix}.sourceAccount`, encodeMuxedAccount(tx.sourceAccount()));
  const fee = tx.fee().toString();
  pushLine(lines, `${prefix}.fee`, fee, formatStroops(fee, 'XLM'));
  pushLine(lines, `${prefix}.seqNum`, tx.seqNum().toString());
  serializePreconditions(lines, prefix, tx.cond());
  serializeMemo(lines, prefix, tx.memo());

  const ops = tx.operations();
  pushLine(lines, `${prefix}.operations.len`, ops.length.toString());
  ops.forEach((op, idx) => serializeOperation(lines, `${prefix}.operations[${idx}]`, op));

  const ext = tx.ext();
  const extV = ext.switch();
  pushLine(lines, `${prefix}.ext.v`, String(extV));
  if (extV !== 0) {
    pushLine(lines, `${prefix}.ext.xdr`, ext.toXDR('base64'));
  }
}

function serializeTxV0(lines: string[], prefix: string, tx: xdr.TransactionV0): void {
  pushLine(
    lines,
    `${prefix}.sourceAccount`,
    StrKey.encodeEd25519PublicKey(tx.sourceAccountEd25519())
  );
  const fee = tx.fee().toString();
  pushLine(lines, `${prefix}.fee`, fee, formatStroops(fee, 'XLM'));
  pushLine(lines, `${prefix}.seqNum`, tx.seqNum().toString());
  const tb = tx.timeBounds();
  pushLine(lines, `${prefix}.timeBounds._present`, tb ? 'true' : 'false');
  if (tb) {
    pushLine(lines, `${prefix}.timeBounds.minTime`, tb.minTime().toString());
    pushLine(lines, `${prefix}.timeBounds.maxTime`, tb.maxTime().toString());
  }
  serializeMemo(lines, prefix, tx.memo());

  const ops = tx.operations();
  pushLine(lines, `${prefix}.operations.len`, ops.length.toString());
  ops.forEach((op, idx) => serializeOperation(lines, `${prefix}.operations[${idx}]`, op));

  pushLine(lines, `${prefix}.ext.v`, String(tx.ext().switch()));
}

/**
 * Serializes a base64 Stellar TransactionEnvelope XDR into canonical SEP-0011
 * human-readable Txrep text.
 */
export function toTxrep(envelopeXdrBase64: string): string {
  const env = xdr.TransactionEnvelope.fromXDR(envelopeXdrBase64, 'base64');
  const lines: string[] = [];
  const kind = env.switch().name;

  if (kind === 'envelopeTypeTxV0') {
    const v0 = env.v0();
    pushLine(lines, 'type', 'ENVELOPE_TYPE_TX_V0');
    serializeTxV0(lines, 'tx', v0.tx());
    serializeSignatures(lines, 'signatures', v0.signatures());
  } else if (kind === 'envelopeTypeTx') {
    const v1 = env.v1();
    pushLine(lines, 'type', 'ENVELOPE_TYPE_TX');
    serializeTxV1(lines, 'tx', v1.tx());
    serializeSignatures(lines, 'signatures', v1.signatures());
  } else if (kind === 'envelopeTypeTxFeeBump') {
    const fb = env.feeBump();
    const fbTx = fb.tx();
    pushLine(lines, 'type', 'ENVELOPE_TYPE_TX_FEE_BUMP');
    pushLine(lines, 'feeBump.tx.feeSource', encodeMuxedAccount(fbTx.feeSource()));
    const fee = fbTx.fee().toString();
    pushLine(lines, 'feeBump.tx.fee', fee, formatStroops(fee, 'XLM'));
    const inner = fbTx.innerTx();
    pushLine(lines, 'feeBump.tx.innerTx.type', 'ENVELOPE_TYPE_TX');
    serializeTxV1(lines, 'feeBump.tx.innerTx.tx', inner.v1().tx());
    serializeSignatures(lines, 'feeBump.tx.innerTx.signatures', inner.v1().signatures());
    pushLine(lines, 'feeBump.tx.ext.v', String(fbTx.ext().switch()));
    serializeSignatures(lines, 'feeBump.signatures', fb.signatures());
  } else {
    throw new Error(`Unsupported TransactionEnvelope type: ${kind}`);
  }

  return lines.join('\n');
}

function parseTxrepLines(text: string): ParsedLine[] {
  const result: ParsedLine[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith(':')) {
      continue;
    }
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx <= 0) {
      throw new Error(`Malformed Txrep line (missing ':'): "${trimmed}"`);
    }
    const key = trimmed.slice(0, colonIdx).trim();
    const rhs = trimmed.slice(colonIdx + 1).trim();

    // Quoted string values (memo.text, homeDomain, dataName) may contain parentheses;
    // parse them carefully so comments don't corrupt string contents.
    if (rhs.startsWith('"')) {
      let endQuote = -1;
      for (let i = 1; i < rhs.length; i += 1) {
        if (rhs[i] === '\\') {
          i += 1;
          continue;
        }
        if (rhs[i] === '"') {
          endQuote = i;
          break;
        }
      }
      if (endQuote === -1) {
        throw new Error(`Unterminated string literal for key "${key}"`);
      }
      const value = rhs.slice(0, endQuote + 1);
      const rest = rhs.slice(endQuote + 1).trim();
      const comment =
        rest.startsWith('(') && rest.endsWith(')') ? rest.slice(1, -1).trim() : null;
      result.push({ key, value, comment });
      continue;
    }

    const commentMatch = rhs.match(/^(.*?)\s+\(([^)]*)\)$/);
    if (commentMatch) {
      result.push({
        key,
        value: commentMatch[1].trim(),
        comment: commentMatch[2].trim(),
      });
    } else {
      result.push({ key, value: rhs, comment: null });
    }
  }
  return result;
}

function requireField(map: Map<string, string>, key: string): string {
  const val = map.get(key);
  if (val === undefined) {
    throw new Error(`Missing required Txrep field: "${key}"`);
  }
  return val;
}

function parseMemo(map: Map<string, string>, prefix: string): xdr.Memo {
  const memoType = requireField(map, `${prefix}.memo.type`);
  switch (memoType) {
    case 'MEMO_NONE':
      return xdr.Memo.memoNone();
    case 'MEMO_TEXT':
      return xdr.Memo.memoText(unescapeQuotedString(requireField(map, `${prefix}.memo.text`)));
    case 'MEMO_ID':
      return xdr.Memo.memoId(xdr.Uint64.fromString(requireField(map, `${prefix}.memo.id`)));
    case 'MEMO_HASH':
      return xdr.Memo.memoHash(Buffer.from(requireField(map, `${prefix}.memo.hash`), 'hex'));
    case 'MEMO_RETURN':
      return xdr.Memo.memoReturn(Buffer.from(requireField(map, `${prefix}.memo.retHash`), 'hex'));
    default:
      throw new Error(`Unsupported memo type in Txrep: "${memoType}"`);
  }
}

function parsePreconditions(map: Map<string, string>, prefix: string): xdr.Preconditions {
  const condType = requireField(map, `${prefix}.cond.type`);
  if (condType === 'PRECOND_NONE') {
    return xdr.Preconditions.precondNone();
  }
  if (condType === 'PRECOND_TIME') {
    return xdr.Preconditions.precondTime(
      new xdr.TimeBounds({
        minTime: xdr.Uint64.fromString(requireField(map, `${prefix}.cond.timeBounds.minTime`)),
        maxTime: xdr.Uint64.fromString(requireField(map, `${prefix}.cond.timeBounds.maxTime`)),
      })
    );
  }
  if (condType === 'PRECOND_V2') {
    const tbPresent = requireField(map, `${prefix}.cond.v2.timeBounds._present`) === 'true';
    const timeBounds = tbPresent
      ? new xdr.TimeBounds({
          minTime: xdr.Uint64.fromString(
            requireField(map, `${prefix}.cond.v2.timeBounds.minTime`)
          ),
          maxTime: xdr.Uint64.fromString(
            requireField(map, `${prefix}.cond.v2.timeBounds.maxTime`)
          ),
        })
      : null;

    const lbPresent = requireField(map, `${prefix}.cond.v2.ledgerBounds._present`) === 'true';
    const ledgerBounds = lbPresent
      ? new xdr.LedgerBounds({
          minLedger: Number(requireField(map, `${prefix}.cond.v2.ledgerBounds.minLedger`)),
          maxLedger: Number(requireField(map, `${prefix}.cond.v2.ledgerBounds.maxLedger`)),
        })
      : null;

    const minSeqPresent = requireField(map, `${prefix}.cond.v2.minSeqNum._present`) === 'true';
    const minSeqNum = minSeqPresent
      ? xdr.Int64.fromString(requireField(map, `${prefix}.cond.v2.minSeqNum`))
      : null;

    const minSeqAge = xdr.Uint64.fromString(requireField(map, `${prefix}.cond.v2.minSeqAge`));
    const minSeqLedgerGap = Number(requireField(map, `${prefix}.cond.v2.minSeqLedgerGap`));
    const extraSignersLen = Number(requireField(map, `${prefix}.cond.v2.extraSigners.len`));
    const extraSigners: xdr.SignerKey[] = [];
    for (let i = 0; i < extraSignersLen; i += 1) {
      extraSigners.push(
        decodeSignerKey(requireField(map, `${prefix}.cond.v2.extraSigners[${i}]`))
      );
    }

    return xdr.Preconditions.precondV2(
      new xdr.PreconditionsV2({
        timeBounds,
        ledgerBounds,
        minSeqNum,
        minSeqAge,
        minSeqLedgerGap,
        extraSigners,
      })
    );
  }
  throw new Error(`Unsupported precondition type in Txrep: "${condType}"`);
}

function parseOperation(map: Map<string, string>, opPrefix: string): xdr.Operation {
  const srcPresent = requireField(map, `${opPrefix}.sourceAccount._present`) === 'true';
  const sourceAccount = srcPresent
    ? decodeMuxedAccount(requireField(map, `${opPrefix}.sourceAccount`))
    : null;

  const opType = requireField(map, `${opPrefix}.body.type`);
  let body: xdr.OperationBody;

  switch (opType) {
    case 'CREATE_ACCOUNT':
      body = xdr.OperationBody.createAccount(
        new xdr.CreateAccountOp({
          destination: decodeAccountId(
            requireField(map, `${opPrefix}.body.createAccountOp.destination`)
          ),
          startingBalance: xdr.Int64.fromString(
            requireField(map, `${opPrefix}.body.createAccountOp.startingBalance`)
          ),
        })
      );
      break;
    case 'PAYMENT':
      body = xdr.OperationBody.payment(
        new xdr.PaymentOp({
          destination: decodeMuxedAccount(
            requireField(map, `${opPrefix}.body.paymentOp.destination`)
          ),
          asset: decodeAsset(requireField(map, `${opPrefix}.body.paymentOp.asset`)),
          amount: xdr.Int64.fromString(requireField(map, `${opPrefix}.body.paymentOp.amount`)),
        })
      );
      break;
    case 'MANAGE_SELL_OFFER':
      body = xdr.OperationBody.manageSellOffer(
        new xdr.ManageSellOfferOp({
          selling: decodeAsset(requireField(map, `${opPrefix}.body.manageSellOfferOp.selling`)),
          buying: decodeAsset(requireField(map, `${opPrefix}.body.manageSellOfferOp.buying`)),
          amount: xdr.Int64.fromString(
            requireField(map, `${opPrefix}.body.manageSellOfferOp.amount`)
          ),
          price: new xdr.Price({
            n: Number(requireField(map, `${opPrefix}.body.manageSellOfferOp.price.n`)),
            d: Number(requireField(map, `${opPrefix}.body.manageSellOfferOp.price.d`)),
          }),
          offerId: xdr.Int64.fromString(
            requireField(map, `${opPrefix}.body.manageSellOfferOp.offerID`)
          ),
        })
      );
      break;
    case 'MANAGE_BUY_OFFER':
      body = xdr.OperationBody.manageBuyOffer(
        new xdr.ManageBuyOfferOp({
          selling: decodeAsset(requireField(map, `${opPrefix}.body.manageBuyOfferOp.selling`)),
          buying: decodeAsset(requireField(map, `${opPrefix}.body.manageBuyOfferOp.buying`)),
          buyAmount: xdr.Int64.fromString(
            requireField(map, `${opPrefix}.body.manageBuyOfferOp.buyAmount`)
          ),
          price: new xdr.Price({
            n: Number(requireField(map, `${opPrefix}.body.manageBuyOfferOp.price.n`)),
            d: Number(requireField(map, `${opPrefix}.body.manageBuyOfferOp.price.d`)),
          }),
          offerId: xdr.Int64.fromString(
            requireField(map, `${opPrefix}.body.manageBuyOfferOp.offerID`)
          ),
        })
      );
      break;
    case 'CREATE_PASSIVE_SELL_OFFER':
      body = xdr.OperationBody.createPassiveSellOffer(
        new xdr.CreatePassiveSellOfferOp({
          selling: decodeAsset(
            requireField(map, `${opPrefix}.body.createPassiveSellOfferOp.selling`)
          ),
          buying: decodeAsset(
            requireField(map, `${opPrefix}.body.createPassiveSellOfferOp.buying`)
          ),
          amount: xdr.Int64.fromString(
            requireField(map, `${opPrefix}.body.createPassiveSellOfferOp.amount`)
          ),
          price: new xdr.Price({
            n: Number(requireField(map, `${opPrefix}.body.createPassiveSellOfferOp.price.n`)),
            d: Number(requireField(map, `${opPrefix}.body.createPassiveSellOfferOp.price.d`)),
          }),
        })
      );
      break;
    case 'SET_OPTIONS': {
      const inflationPresent =
        requireField(map, `${opPrefix}.body.setOptionsOp.inflationDest._present`) === 'true';
      const inflationDest = inflationPresent
        ? decodeAccountId(requireField(map, `${opPrefix}.body.setOptionsOp.inflationDest`))
        : null;

      const optNum = (field: string): number | null => {
        const present =
          requireField(map, `${opPrefix}.body.setOptionsOp.${field}._present`) === 'true';
        return present ? Number(requireField(map, `${opPrefix}.body.setOptionsOp.${field}`)) : null;
      };

      const domainPresent =
        requireField(map, `${opPrefix}.body.setOptionsOp.homeDomain._present`) === 'true';
      const homeDomain = domainPresent
        ? unescapeQuotedString(requireField(map, `${opPrefix}.body.setOptionsOp.homeDomain`))
        : null;

      const signerPresent =
        requireField(map, `${opPrefix}.body.setOptionsOp.signer._present`) === 'true';
      const signer = signerPresent
        ? new xdr.Signer({
            key: decodeSignerKey(requireField(map, `${opPrefix}.body.setOptionsOp.signer.key`)),
            weight: Number(requireField(map, `${opPrefix}.body.setOptionsOp.signer.weight`)),
          })
        : null;

      body = xdr.OperationBody.setOptions(
        new xdr.SetOptionsOp({
          inflationDest,
          clearFlags: optNum('clearFlags'),
          setFlags: optNum('setFlags'),
          masterWeight: optNum('masterWeight'),
          lowThreshold: optNum('lowThreshold'),
          medThreshold: optNum('medThreshold'),
          highThreshold: optNum('highThreshold'),
          homeDomain,
          signer,
        })
      );
      break;
    }
    case 'CHANGE_TRUST':
      body = xdr.OperationBody.changeTrust(
        new xdr.ChangeTrustOp({
          line: decodeChangeTrustAsset(requireField(map, `${opPrefix}.body.changeTrustOp.line`)),
          limit: xdr.Int64.fromString(requireField(map, `${opPrefix}.body.changeTrustOp.limit`)),
        })
      );
      break;
    case 'ACCOUNT_MERGE':
      body = xdr.OperationBody.accountMerge(
        decodeMuxedAccount(requireField(map, `${opPrefix}.body.destination`))
      );
      break;
    case 'MANAGE_DATA': {
      const valPresent =
        requireField(map, `${opPrefix}.body.manageDataOp.dataValue._present`) === 'true';
      const dataValue = valPresent
        ? Buffer.from(requireField(map, `${opPrefix}.body.manageDataOp.dataValue`), 'hex')
        : null;
      body = xdr.OperationBody.manageData(
        new xdr.ManageDataOp({
          dataName: unescapeQuotedString(
            requireField(map, `${opPrefix}.body.manageDataOp.dataName`)
          ),
          dataValue,
        })
      );
      break;
    }
    case 'BUMP_SEQUENCE':
      body = xdr.OperationBody.bumpSequence(
        new xdr.BumpSequenceOp({
          bumpTo: xdr.Int64.fromString(requireField(map, `${opPrefix}.body.bumpSequenceOp.bumpTo`)),
        })
      );
      break;
    default: {
      if (opType.startsWith('XDR_')) {
        body = xdr.OperationBody.fromXDR(requireField(map, `${opPrefix}.body.xdr`), 'base64');
        break;
      }
      throw new Error(`Unsupported operation type in Txrep: "${opType}"`);
    }
  }

  return new xdr.Operation({ sourceAccount, body });
}

function parseSignatures(map: Map<string, string>, prefix: string): xdr.DecoratedSignature[] {
  const len = Number(requireField(map, `${prefix}.len`));
  const signatures: xdr.DecoratedSignature[] = [];
  for (let i = 0; i < len; i += 1) {
    signatures.push(
      new xdr.DecoratedSignature({
        hint: Buffer.from(requireField(map, `${prefix}[${i}].hint`), 'hex'),
        signature: Buffer.from(requireField(map, `${prefix}[${i}].signature`), 'hex'),
      })
    );
  }
  return signatures;
}

function parseTxV1(map: Map<string, string>, prefix: string): xdr.Transaction {
  const sourceAccount = decodeMuxedAccount(requireField(map, `${prefix}.sourceAccount`));
  const fee = Number(requireField(map, `${prefix}.fee`));
  const seqNum = xdr.Int64.fromString(requireField(map, `${prefix}.seqNum`));
  const cond = parsePreconditions(map, prefix);
  const memo = parseMemo(map, prefix);

  const opCount = Number(requireField(map, `${prefix}.operations.len`));
  const operations: xdr.Operation[] = [];
  for (let i = 0; i < opCount; i += 1) {
    operations.push(parseOperation(map, `${prefix}.operations[${i}]`));
  }

  const extV = Number(requireField(map, `${prefix}.ext.v`));
  const ext =
    extV === 0
      ? xdr.TransactionExt.fromXDR(Buffer.alloc(4))
      : xdr.TransactionExt.fromXDR(Buffer.from(requireField(map, `${prefix}.ext.xdr`), 'base64'));

  return new xdr.Transaction({
    sourceAccount,
    fee,
    seqNum,
    cond,
    memo,
    operations,
    ext,
  });
}

function parseTxV0(map: Map<string, string>, prefix: string): xdr.TransactionV0 {
  const sourceAccountEd25519 = StrKey.decodeEd25519PublicKey(
    requireField(map, `${prefix}.sourceAccount`)
  );
  const fee = Number(requireField(map, `${prefix}.fee`));
  const seqNum = xdr.Int64.fromString(requireField(map, `${prefix}.seqNum`));
  const tbPresent = requireField(map, `${prefix}.timeBounds._present`) === 'true';
  const timeBounds = tbPresent
    ? new xdr.TimeBounds({
        minTime: xdr.Uint64.fromString(requireField(map, `${prefix}.timeBounds.minTime`)),
        maxTime: xdr.Uint64.fromString(requireField(map, `${prefix}.timeBounds.maxTime`)),
      })
    : null;
  const memo = parseMemo(map, prefix);

  const opCount = Number(requireField(map, `${prefix}.operations.len`));
  const operations: xdr.Operation[] = [];
  for (let i = 0; i < opCount; i += 1) {
    operations.push(parseOperation(map, `${prefix}.operations[${i}]`));
  }

  return new xdr.TransactionV0({
    sourceAccountEd25519,
    fee,
    seqNum,
    timeBounds,
    memo,
    operations,
    ext: xdr.TransactionV0Ext.fromXDR(Buffer.alloc(4)),
  });
}

/**
 * Parses canonical SEP-0011 Txrep text back into a base64-encoded Stellar
 * TransactionEnvelope XDR.
 */
export function fromTxrep(txrepText: string): string {
  const parsed = parseTxrepLines(txrepText);
  const map = new Map<string, string>();
  for (const line of parsed) {
    map.set(line.key, line.value);
  }

  const envelopeType = requireField(map, 'type') as TxrepEnvelopeType;
  let envelope: xdr.TransactionEnvelope;

  if (envelopeType === 'ENVELOPE_TYPE_TX_V0') {
    envelope = xdr.TransactionEnvelope.envelopeTypeTxV0(
      new xdr.TransactionV0Envelope({
        tx: parseTxV0(map, 'tx'),
        signatures: parseSignatures(map, 'signatures'),
      })
    );
  } else if (envelopeType === 'ENVELOPE_TYPE_TX') {
    envelope = xdr.TransactionEnvelope.envelopeTypeTx(
      new xdr.TransactionV1Envelope({
        tx: parseTxV1(map, 'tx'),
        signatures: parseSignatures(map, 'signatures'),
      })
    );
  } else if (envelopeType === 'ENVELOPE_TYPE_TX_FEE_BUMP') {
    const innerTx = xdr.FeeBumpTransactionInnerTx.envelopeTypeTx(
      new xdr.TransactionV1Envelope({
        tx: parseTxV1(map, 'feeBump.tx.innerTx.tx'),
        signatures: parseSignatures(map, 'feeBump.tx.innerTx.signatures'),
      })
    );
    const fbTx = new xdr.FeeBumpTransaction({
      feeSource: decodeMuxedAccount(requireField(map, 'feeBump.tx.feeSource')),
      fee: xdr.Int64.fromString(requireField(map, 'feeBump.tx.fee')),
      innerTx,
      ext: xdr.FeeBumpTransactionExt.fromXDR(Buffer.alloc(4)),
    });
    envelope = xdr.TransactionEnvelope.envelopeTypeTxFeeBump(
      new xdr.FeeBumpTransactionEnvelope({
        tx: fbTx,
        signatures: parseSignatures(map, 'feeBump.signatures'),
      })
    );
  } else {
    throw new Error(`Unsupported Txrep envelope type: "${String(envelopeType)}"`);
  }

  return envelope.toXDR('base64');
}

/**
 * Computes a structured field-level diff and unified line diff between two
 * SEP-0011 Txrep documents.
 */
export function diffTxrepText(beforeText: string, afterText: string): TxrepDiffResult {
  const beforeLines = parseTxrepLines(beforeText);
  const afterLines = parseTxrepLines(afterText);

  const beforeMap = new Map<string, ParsedLine>();
  const afterMap = new Map<string, ParsedLine>();
  const orderedKeys: string[] = [];
  const seenKeys = new Set<string>();

  for (const line of beforeLines) {
    beforeMap.set(line.key, line);
    if (!seenKeys.has(line.key)) {
      seenKeys.add(line.key);
      orderedKeys.push(line.key);
    }
  }
  for (const line of afterLines) {
    afterMap.set(line.key, line);
    if (!seenKeys.has(line.key)) {
      seenKeys.add(line.key);
      orderedKeys.push(line.key);
    }
  }

  const changes: TxrepDiffEntry[] = [];
  const diffLines: string[] = ['--- before', '+++ after'];
  let addedCount = 0;
  let removedCount = 0;
  let changedCount = 0;

  const fmt = (line: ParsedLine): string =>
    line.comment ? `${line.key}: ${line.value} (${line.comment})` : `${line.key}: ${line.value}`;

  for (const key of orderedKeys) {
    const b = beforeMap.get(key);
    const a = afterMap.get(key);

    if (b && !a) {
      removedCount += 1;
      changes.push({
        kind: 'removed',
        key,
        before: b.value,
        after: null,
        commentBefore: b.comment,
        commentAfter: null,
      });
      diffLines.push(`-${fmt(b)}`);
    } else if (!b && a) {
      addedCount += 1;
      changes.push({
        kind: 'added',
        key,
        before: null,
        after: a.value,
        commentBefore: null,
        commentAfter: a.comment,
      });
      diffLines.push(`+${fmt(a)}`);
    } else if (b && a && b.value !== a.value) {
      changedCount += 1;
      changes.push({
        kind: 'changed',
        key,
        before: b.value,
        after: a.value,
        commentBefore: b.comment,
        commentAfter: a.comment,
      });
      diffLines.push(`-${fmt(b)}`);
      diffLines.push(`+${fmt(a)}`);
    }
  }

  return {
    hasChanges: changes.length > 0,
    totalChanges: changes.length,
    addedCount,
    removedCount,
    changedCount,
    changes,
    unifiedDiff: diffLines.join('\n'),
  };
}

/**
 * Converts two base64 Stellar TransactionEnvelope XDRs to SEP-0011 Txrep and
 * produces a structured field-level and unified line diff.
 */
export function diffTxrepEnvelopes(beforeXdr: string, afterXdr: string): TxrepDiffResult {
  return diffTxrepText(toTxrep(beforeXdr), toTxrep(afterXdr));
}

export const TxrepCodec = {
  toTxrep,
  fromTxrep,
  diffTxrepText,
  diffTxrepEnvelopes,
};
