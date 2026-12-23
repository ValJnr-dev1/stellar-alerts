import { createHmac, generateKeyPairSync, sign as nodeSign } from 'node:crypto';
import { Keypair } from 'stellar-sdk';
import { describe, expect, it } from 'vitest';
import { bytesToHex, decodeStellarPublicKey, parseEd25519PublicKey } from './encoding';
import { GOLDEN } from './fixtures';
import { MemoryReplayStore } from './replay';
import { verifyWebhookSignature } from './verifier';

const NOW = GOLDEN.timestamp;

function hmacHeader(secret: string, body: string, t: number, nonce = ''): string {
  const data = nonce ? `${t}.${nonce}.${body}` : `${t}.${body}`;
  const sig = createHmac('sha256', secret).update(data).digest('hex');
  return nonce ? `t=${t},n=${nonce},v1=${sig}` : `t=${t},v1=${sig}`;
}

function ed25519Header(keypair: Keypair, body: string, t: number, withPk = true): string {
  const sig = Buffer.from(keypair.sign(Buffer.from(`${t}.${body}`, 'utf8'))).toString('hex');
  return withPk ? `t=${t},s=${sig},pk=${keypair.publicKey()}` : `t=${t},s=${sig}`;
}

const hmac = (headers: Record<string, string>, extra: object = {}) =>
  verifyWebhookSignature({
    payload: GOLDEN.body,
    headers,
    secrets: GOLDEN.secret,
    now: NOW,
    ...extra,
  });

describe('HMAC-SHA256 against the server signer', () => {
  it('accepts the golden delivery with a nonce', async () => {
    const result = await hmac({ 'X-Stellar-Signature': GOLDEN.hmacWithNonce });
    expect(result).toMatchObject({
      valid: true,
      scheme: 'hmac-sha256',
      timestamp: GOLDEN.timestamp,
      nonce: 'nonce-123',
      keyIndex: 0,
    });
  });

  it('accepts the golden legacy delivery without a nonce', async () => {
    const result = await hmac({ 'x-stellar-signature': GOLDEN.hmacNoNonce });
    expect(result).toMatchObject({ valid: true, scheme: 'hmac-sha256' });
    expect(result.valid && result.nonce).toBeFalsy();
  });

  it('signs the UTF-8 bytes, so a Uint8Array body verifies like the string', async () => {
    const bytes = new TextEncoder().encode(GOLDEN.body);
    const result = await verifyWebhookSignature({
      payload: bytes,
      headers: { 'x-stellar-signature': GOLDEN.hmacWithNonce },
      secrets: GOLDEN.secret,
      now: NOW,
    });
    expect(result.valid).toBe(true);
  });

  it('rejects a body altered by one byte', async () => {
    const result = await verifyWebhookSignature({
      payload: GOLDEN.body.replace('1.0000000', '9.0000000'),
      headers: { 'x-stellar-signature': GOLDEN.hmacWithNonce },
      secrets: GOLDEN.secret,
      now: NOW,
    });
    expect(result).toMatchObject({ valid: false, reason: 'invalid-signature' });
  });

  it('rejects a re-serialised body, which differs from the bytes that were signed', async () => {
    const reserialised = JSON.stringify(JSON.parse(GOLDEN.body), null, 2);
    const result = await verifyWebhookSignature({
      payload: reserialised,
      headers: { 'x-stellar-signature': GOLDEN.hmacWithNonce },
      secrets: GOLDEN.secret,
      now: NOW,
    });
    expect(result).toMatchObject({ valid: false, reason: 'invalid-signature' });
  });

  it('rejects the wrong secret', async () => {
    const result = await verifyWebhookSignature({
      payload: GOLDEN.body,
      headers: { 'x-stellar-signature': GOLDEN.hmacWithNonce },
      secrets: 'something-else',
      now: NOW,
    });
    expect(result).toMatchObject({ valid: false, reason: 'invalid-signature' });
  });

  it('does not let a tampered timestamp ride on an old signature', async () => {
    const header = GOLDEN.hmacNoNonce.replace('t=1767225600000', 't=1767225600001');
    const result = await hmac({ 'x-stellar-signature': header });
    expect(result).toMatchObject({ valid: false, reason: 'invalid-signature' });
  });
});

describe('secret rotation', () => {
  const oldSecret = 'old-secret';
  const newSecret = 'new-secret';

  it('accepts a delivery signed with the old secret while both are configured', async () => {
    const result = await verifyWebhookSignature({
      payload: GOLDEN.body,
      headers: { 'x-stellar-signature': hmacHeader(oldSecret, GOLDEN.body, NOW, 'n1') },
      secrets: [newSecret, oldSecret],
      now: NOW,
    });
    expect(result).toMatchObject({ valid: true, keyIndex: 1 });
  });

  it('accepts when only the secondary header carries a configured secret', async () => {
    const result = await verifyWebhookSignature({
      payload: GOLDEN.body,
      headers: {
        'x-stellar-signature': hmacHeader('retired-secret', GOLDEN.body, NOW, 'n2'),
        'x-stellar-signature-secondary': hmacHeader(newSecret, GOLDEN.body, NOW, 'n2'),
      },
      secrets: [newSecret],
      now: NOW,
    });
    expect(result).toMatchObject({ valid: true, keyIndex: 0 });
  });

  it('rejects once the old secret has been removed from the list', async () => {
    const result = await verifyWebhookSignature({
      payload: GOLDEN.body,
      headers: { 'x-stellar-signature': hmacHeader(oldSecret, GOLDEN.body, NOW, 'n3') },
      secrets: [newSecret],
      now: NOW,
    });
    expect(result).toMatchObject({ valid: false, reason: 'invalid-signature' });
  });
});

describe('replay tolerance window', () => {
  const header = (t: number) => ({ 'x-stellar-signature': hmacHeader(GOLDEN.secret, GOLDEN.body, t) });

  it('accepts a timestamp exactly at the tolerance edge, in both directions', async () => {
    expect((await hmac(header(NOW - 300_000))).valid).toBe(true);
    expect((await hmac(header(NOW + 300_000))).valid).toBe(true);
  });

  it('rejects one millisecond past the edge, in both directions', async () => {
    for (const t of [NOW - 300_001, NOW + 300_001]) {
      expect(await hmac(header(t))).toMatchObject({
        valid: false,
        reason: 'timestamp-out-of-tolerance',
      });
    }
  });

  it('honours a custom tolerance', async () => {
    expect((await hmac(header(NOW - 5_000), { toleranceMs: 10_000 })).valid).toBe(true);
    expect(await hmac(header(NOW - 15_000), { toleranceMs: 10_000 })).toMatchObject({
      reason: 'timestamp-out-of-tolerance',
    });
  });

  it('checks the timestamp before the signature, so a stale forgery reports staleness', async () => {
    const result = await hmac({
      'x-stellar-signature': `t=${NOW - 999_999},v1=${'0'.repeat(64)}`,
    });
    expect(result).toMatchObject({ reason: 'timestamp-out-of-tolerance' });
  });
});

describe('malformed and missing headers', () => {
  const sig = '0'.repeat(64);
  const cases: Array<[string, string]> = [
    ['unknown segment', `t=${NOW},v1=${sig},x=1`],
    ['duplicate timestamp', `t=${NOW},t=${NOW},v1=${sig}`],
    ['duplicate signature', `t=${NOW},v1=${sig},v1=${sig}`],
    ['non-numeric timestamp', `t=12ab,v1=${sig}`],
    ['negative timestamp', `t=-5,v1=${sig}`],
    ['short signature', `t=${NOW},v1=abcd`],
    ['non-hex signature', `t=${NOW},v1=${'z'.repeat(64)}`],
    ['missing signature', `t=${NOW}`],
    ['control characters', `t=${NOW},v1=${sig}\n`],
    ['oversized header', `t=${NOW},n=${'a'.repeat(9000)},v1=${sig}`],
    ['oversized nonce', `t=${NOW},n=${'a'.repeat(129)},v1=${sig}`],
  ];

  it.each(cases)('reports malformed-header for %s', async (_name, header) => {
    expect(await hmac({ 'x-stellar-signature': header })).toMatchObject({
      valid: false,
      reason: 'malformed-header',
    });
  });

  it('reports missing-signature when no header is present', async () => {
    expect(await hmac({})).toMatchObject({ valid: false, reason: 'missing-signature' });
  });

  it('does not accept an Ed25519 header when only HMAC secrets are configured', async () => {
    const result = await hmac({ 'stellar-ed25519-signature': GOLDEN.ed25519Header });
    expect(result).toMatchObject({ valid: false, reason: 'missing-signature' });
  });
});

describe('Ed25519', () => {
  const verify = (headerValue: string, publicKeys: string | string[], extra: object = {}) =>
    verifyWebhookSignature({
      payload: GOLDEN.body,
      headers: { 'Stellar-Ed25519-Signature': headerValue },
      publicKeys,
      now: NOW,
      ...extra,
    });

  it('accepts the golden delivery from the server signer', async () => {
    const result = await verify(GOLDEN.ed25519Header, GOLDEN.ed25519PublicKey);
    expect(result).toMatchObject({ valid: true, scheme: 'ed25519', keyIndex: 0 });
  });

  it('accepts a header without pk when the key is configured', async () => {
    const keypair = Keypair.random();
    const header = ed25519Header(keypair, GOLDEN.body, NOW, false);
    expect((await verify(header, keypair.publicKey())).valid).toBe(true);
  });

  it('accepts a 64-character hex public key', async () => {
    const hex = bytesToHex(decodeStellarPublicKey(GOLDEN.ed25519PublicKey)!);
    expect((await verify(GOLDEN.ed25519Header, hex)).valid).toBe(true);
  });

  it('rejects a body altered after signing', async () => {
    const result = await verifyWebhookSignature({
      payload: GOLDEN.body + ' ',
      headers: { 'stellar-ed25519-signature': GOLDEN.ed25519Header },
      publicKeys: GOLDEN.ed25519PublicKey,
      now: NOW,
    });
    expect(result).toMatchObject({ valid: false, reason: 'invalid-signature' });
  });

  it('never trusts the pk in the header: an attacker signing with their own key fails', async () => {
    const attacker = Keypair.random();
    const forged = ed25519Header(attacker, GOLDEN.body, NOW);
    const result = await verify(forged, GOLDEN.ed25519PublicKey);
    expect(result).toMatchObject({ valid: false, reason: 'invalid-signature' });
  });

  it('rejects a valid signature whose pk is not in the trusted list', async () => {
    const other = Keypair.random();
    const result = await verify(GOLDEN.ed25519Header, other.publicKey());
    expect(result).toMatchObject({ valid: false, reason: 'invalid-signature' });
  });

  it('supports rotating public keys', async () => {
    const next = Keypair.random();
    const result = await verify(GOLDEN.ed25519Header, [next.publicKey(), GOLDEN.ed25519PublicKey]);
    expect(result).toMatchObject({ valid: true, keyIndex: 1 });
  });

  it('skips configured keys that are not valid public keys rather than throwing', async () => {
    const result = await verify(GOLDEN.ed25519Header, ['not-a-key', GOLDEN.ed25519PublicKey]);
    expect(result).toMatchObject({ valid: true, keyIndex: 1 });
  });

  it('enforces the tolerance window', async () => {
    const result = await verify(GOLDEN.ed25519Header, GOLDEN.ed25519PublicKey, {
      now: NOW + 400_000,
    });
    expect(result).toMatchObject({ valid: false, reason: 'timestamp-out-of-tolerance' });
  });

  it.each([
    ['short signature', `t=${NOW},s=abcd`],
    ['unknown segment', `t=${NOW},s=${'0'.repeat(128)},zz=1`],
    ['missing signature', `t=${NOW}`],
    ['segment without equals', `t=${NOW},garbage`],
  ])('reports malformed-header for %s', async (_name, header) => {
    expect(await verify(header, GOLDEN.ed25519PublicKey)).toMatchObject({
      valid: false,
      reason: 'malformed-header',
    });
  });

  it('verifies a signature produced by an independent implementation (node:crypto)', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const jwk = publicKey.export({ format: 'jwk' });
    const raw = Buffer.from(jwk.x!, 'base64url');
    const address = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1)).publicKey();
    expect(address).toBeTruthy();
    const sig = nodeSign(null, Buffer.from(`${NOW}.${GOLDEN.body}`), privateKey).toString('hex');
    const result = await verify(`t=${NOW},s=${sig}`, bytesToHex(raw));
    expect(result.valid).toBe(true);
  });

  it('accepts either scheme when both are configured', async () => {
    const viaHmac = await verifyWebhookSignature({
      payload: GOLDEN.body,
      headers: { 'x-stellar-signature': GOLDEN.hmacWithNonce },
      secrets: GOLDEN.secret,
      publicKeys: GOLDEN.ed25519PublicKey,
      now: NOW,
    });
    const viaEd = await verifyWebhookSignature({
      payload: GOLDEN.body,
      headers: { 'stellar-ed25519-signature': GOLDEN.ed25519Header },
      secrets: GOLDEN.secret,
      publicKeys: GOLDEN.ed25519PublicKey,
      now: NOW,
    });
    expect(viaHmac).toMatchObject({ valid: true, scheme: 'hmac-sha256' });
    expect(viaEd).toMatchObject({ valid: true, scheme: 'ed25519' });
  });
});

describe('Stellar address decoding', () => {
  it('matches stellar-sdk for random keys', () => {
    for (let i = 0; i < 25; i++) {
      const keypair = Keypair.random();
      const decoded = decodeStellarPublicKey(keypair.publicKey());
      expect(decoded && Buffer.from(decoded).equals(keypair.rawPublicKey())).toBe(true);
    }
  });

  it('rejects a corrupted checksum, wrong prefix, wrong length and bad alphabet', () => {
    const good = Keypair.random().publicKey();
    const flipped = good.slice(0, 55) + (good[55] === 'A' ? 'B' : 'A');
    expect(decodeStellarPublicKey(flipped)).toBeNull();
    expect(decodeStellarPublicKey('S' + good.slice(1))).toBeNull();
    expect(decodeStellarPublicKey(good.slice(0, 55))).toBeNull();
    expect(decodeStellarPublicKey(good.slice(0, 55) + '1')).toBeNull();
    expect(parseEd25519PublicKey('xyz')).toBeNull();
  });
});

describe('replay protection', () => {
  const headers = { 'x-stellar-signature': GOLDEN.hmacWithNonce };

  it('accepts a delivery once and rejects the replay', async () => {
    const replayStore = new MemoryReplayStore({ now: () => NOW });
    expect((await hmac(headers, { replayStore })).valid).toBe(true);
    expect(await hmac(headers, { replayStore })).toMatchObject({ valid: false, reason: 'replayed' });
  });

  it('treats a reused nonce as a replay even when the signature differs', async () => {
    const replayStore = new MemoryReplayStore({ now: () => NOW });
    await hmac(headers, { replayStore });
    const second = { 'x-stellar-signature': hmacHeader(GOLDEN.secret, '{"different":1}', NOW, 'nonce-123') };
    const result = await verifyWebhookSignature({
      payload: '{"different":1}',
      headers: second,
      secrets: GOLDEN.secret,
      replayStore,
      now: NOW,
    });
    expect(result).toMatchObject({ valid: false, reason: 'replayed' });
  });

  it('deduplicates nonce-less deliveries by signature', async () => {
    const replayStore = new MemoryReplayStore({ now: () => NOW });
    const h = { 'x-stellar-signature': GOLDEN.hmacNoNonce };
    expect((await hmac(h, { replayStore })).valid).toBe(true);
    expect(await hmac(h, { replayStore })).toMatchObject({ reason: 'replayed' });
  });

  it('does not let a forged request burn a legitimate nonce', async () => {
    const replayStore = new MemoryReplayStore({ now: () => NOW });
    const forged = { 'x-stellar-signature': `t=${NOW},n=nonce-123,v1=${'0'.repeat(64)}` };
    expect((await hmac(forged, { replayStore })).valid).toBe(false);
    expect((await hmac(headers, { replayStore })).valid).toBe(true);
  });

  it('stores for twice the tolerance so the whole acceptance window is covered', async () => {
    const seen: Array<[string, number]> = [];
    const replayStore = {
      checkAndStore: (key: string, ttl: number) => {
        seen.push([key, ttl]);
        return true;
      },
    };
    await hmac(headers, { replayStore, toleranceMs: 60_000 });
    expect(seen).toEqual([['hmac:n:nonce-123', 120_000]]);
  });

  it('fails closed when the replay store throws', async () => {
    const replayStore = {
      checkAndStore: () => {
        throw new Error('redis down');
      },
    };
    expect(await hmac(headers, { replayStore })).toMatchObject({
      valid: false,
      reason: 'replay-store-error',
      message: expect.stringContaining('redis down'),
    });
  });

  it('works with an async store', async () => {
    const used = new Set<string>();
    const replayStore = {
      checkAndStore: async (key: string) => {
        if (used.has(key)) return false;
        used.add(key);
        return true;
      },
    };
    expect((await hmac(headers, { replayStore })).valid).toBe(true);
    expect((await hmac(headers, { replayStore })).valid).toBe(false);
  });
});

describe('header sources and configuration errors', () => {
  it('reads from a Headers instance', async () => {
    const result = await hmac(new Headers({ 'X-Stellar-Signature': GOLDEN.hmacWithNonce }) as never);
    expect(result.valid).toBe(true);
  });

  it('reads header names case-insensitively and takes the first of an array value', async () => {
    const result = await verifyWebhookSignature({
      payload: GOLDEN.body,
      headers: { 'X-STELLAR-SIGNATURE': [GOLDEN.hmacWithNonce, 'ignored'] },
      secrets: GOLDEN.secret,
      now: NOW,
    });
    expect(result.valid).toBe(true);
  });

  it('throws when nothing is configured', async () => {
    await expect(verifyWebhookSignature({ payload: '', headers: {} })).rejects.toThrow(TypeError);
  });

  it('throws on an empty secret, which would otherwise verify forged HMACs', async () => {
    await expect(
      verifyWebhookSignature({ payload: '', headers: {}, secrets: [''] }),
    ).rejects.toThrow(/non-empty/);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('throws on toleranceMs=%s', async (toleranceMs) => {
    await expect(
      verifyWebhookSignature({ payload: '', headers: {}, secrets: 's', toleranceMs }),
    ).rejects.toThrow(/toleranceMs/);
  });
});

describe('Ed25519 pk hint handling', () => {
  it('reports malformed-header when pk is not a public key at all', async () => {
    const header = GOLDEN.ed25519Header.replace(/pk=.*/, 'pk=not-a-key');
    const result = await verifyWebhookSignature({
      payload: GOLDEN.body,
      headers: { 'stellar-ed25519-signature': header },
      publicKeys: GOLDEN.ed25519PublicKey,
      now: NOW,
    });
    expect(result).toMatchObject({ valid: false, reason: 'malformed-header' });
  });
});
