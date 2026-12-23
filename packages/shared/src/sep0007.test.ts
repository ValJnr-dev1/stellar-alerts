import { describe, expect, it } from 'vitest';
import { buildSep0007PayUri, MAX_MEMO_TEXT_BYTES, utf8ByteLength } from './sep0007';

const VALID_DEST = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const VALID_ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const SECRET_SEED = 'SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

describe('buildSep0007PayUri', () => {
  it('builds a native XLM URI without asset_code or asset_issuer', () => {
    const uri = buildSep0007PayUri({
      destination: VALID_DEST,
      amount: '42.5',
      assetCode: 'XLM',
      memo: 'INV-1001',
    });

    expect(uri.startsWith('web+stellar:pay?')).toBe(true);
    const params = new URLSearchParams(uri.split('?')[1]);
    expect(params.get('destination')).toBe(VALID_DEST);
    expect(params.get('amount')).toBe('42.5');
    expect(params.get('asset_code')).toBeNull();
    expect(params.get('asset_issuer')).toBeNull();
    expect(params.get('memo')).toBe('INV-1001');
    expect(params.get('memo_type')).toBe('MEMO_TEXT');
  });

  it('builds an issued asset URI with asset_code and asset_issuer', () => {
    const uri = buildSep0007PayUri({
      destination: VALID_DEST,
      amount: 100,
      assetCode: 'USDC',
      assetIssuer: VALID_ISSUER,
      msg: 'Thanks!',
    });

    const params = new URLSearchParams(uri.split('?')[1]);
    expect(params.get('destination')).toBe(VALID_DEST);
    expect(params.get('amount')).toBe('100');
    expect(params.get('asset_code')).toBe('USDC');
    expect(params.get('asset_issuer')).toBe(VALID_ISSUER);
    expect(params.get('msg')).toBe('Thanks!');
  });

  it('rejects secret seeds, negative amounts, and invalid issuers', () => {
    expect(() => buildSep0007PayUri({ destination: SECRET_SEED })).toThrow(/Secret seeds/);
    expect(() => buildSep0007PayUri({ destination: 'INVALID' })).toThrow(/valid Stellar Ed25519/);
    expect(() => buildSep0007PayUri({ destination: VALID_DEST, amount: '-5' })).toThrow(/positive/);
    expect(() => buildSep0007PayUri({ destination: VALID_DEST, amount: '0' })).toThrow(/positive/);
    expect(() =>
      buildSep0007PayUri({ destination: VALID_DEST, assetCode: 'USDC' }),
    ).toThrow(/issuer public key/);
  });

  it('enforces the 28-byte UTF-8 MEMO_TEXT limit', () => {
    const exactAscii = 'a'.repeat(MAX_MEMO_TEXT_BYTES);
    expect(() => buildSep0007PayUri({ destination: VALID_DEST, memo: exactAscii })).not.toThrow();

    const overAscii = 'a'.repeat(MAX_MEMO_TEXT_BYTES + 1);
    expect(() => buildSep0007PayUri({ destination: VALID_DEST, memo: overAscii })).toThrow(/28-byte/);

    // Multi-byte UTF-8 characters (3 bytes each × 10 = 30 bytes > 28 bytes)
    const multiByte = '€'.repeat(10);
    expect(utf8ByteLength(multiByte)).toBe(30);
    expect(() => buildSep0007PayUri({ destination: VALID_DEST, memo: multiByte })).toThrow(/28-byte/);
  });
});
