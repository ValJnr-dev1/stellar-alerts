import { describe, it, expect } from 'vitest';
import { Keypair, StrKey, xdr } from 'stellar-sdk';
import {
  decodeContractEventPayload,
  decodeI128Parts,
  decodeScVal,
  decodeU128Parts,
  parseContractSpecV0,
} from '../contractspec-decoder';

function encodeLeb128(n: number): number[] {
  const out: number[] = [];
  let val = n >>> 0;
  do {
    let byte = val & 0x7f;
    val >>>= 7;
    if (val !== 0) byte |= 0x80;
    out.push(byte);
  } while (val !== 0);
  return out;
}

function buildWasmWithCustomSection(name: string, payload: Uint8Array): Uint8Array {
  const nameBytes = new TextEncoder().encode(name);
  const sectionBody = new Uint8Array([
    ...encodeLeb128(nameBytes.length),
    ...nameBytes,
    ...payload,
  ]);
  const sectionHeader = [0x00, ...encodeLeb128(sectionBody.length)];
  return new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...sectionHeader, ...sectionBody]);
}

describe('Offline WASM contractspecv0 parser & ScVal decoder (#1118)', () => {
  it('extracts ScSpecFunctionV0, ScSpecUdtStructV0, and ScSpecUdtEnumV0 entries offline', () => {
    const fnEntry = xdr.ScSpecEntry.scSpecEntryFunctionV0(
      new xdr.ScSpecFunctionV0({
        doc: '',
        name: 'register_rule',
        inputs: [
          new xdr.ScSpecFunctionInputV0({
            doc: '',
            name: 'rule_id',
            type: xdr.ScSpecTypeDef.scSpecTypeU64(),
          }),
        ],
        outputs: [xdr.ScSpecTypeDef.scSpecTypeVoid()],
      })
    );

    const structEntry = xdr.ScSpecEntry.scSpecEntryUdtStructV0(
      new xdr.ScSpecUdtStructV0({
        doc: '',
        lib: '',
        name: 'RuleRecord',
        fields: [
          new xdr.ScSpecUdtStructFieldV0({
            doc: '',
            name: 'active',
            type: xdr.ScSpecTypeDef.scSpecTypeBool(),
          }),
        ],
      })
    );

    const enumEntry = xdr.ScSpecEntry.scSpecEntryUdtEnumV0(
      new xdr.ScSpecUdtEnumV0({
        doc: '',
        lib: '',
        name: 'RuleState',
        cases: [
          new xdr.ScSpecUdtEnumCaseV0({ doc: '', name: 'Active', value: 1 }),
          new xdr.ScSpecUdtEnumCaseV0({ doc: '', name: 'Revoked', value: 2 }),
        ],
      })
    );

    const payload = Buffer.concat([fnEntry.toXDR(), structEntry.toXDR(), enumEntry.toXDR()]);
    const wasm = buildWasmWithCustomSection('contractspecv0', payload);

    const spec = parseContractSpecV0(wasm);
    expect(spec.functions.get('register_rule')?.inputs[0]).toEqual({
      name: 'rule_id',
      type: 'U64',
    });
    expect(spec.structs.get('RuleRecord')?.fields[0]).toEqual({
      name: 'active',
      type: 'Bool',
    });
    expect(spec.enums.get('RuleState')?.cases).toHaveLength(2);
  });

  it('losslessly decodes negative and >2^64 i128/u128 ScVal parts and ScAddress StrKeys', () => {
    // > 2^64: hi = 2, lo = 5 => 2 * 2^64 + 5 = 36893488147419103237
    expect(decodeU128Parts(2n, 5n)).toBe('36893488147419103237');
    // Negative i128: -1 => hi = -1, lo = 0xffff_ffff_ffff_ffff
    expect(decodeI128Parts(-1n, 0xffff_ffff_ffff_ffffn)).toBe('-1');

    const scI128 = xdr.ScVal.scvI128(
      new xdr.Int128Parts({
        hi: xdr.Int64.fromString('1'),
        lo: xdr.Uint64.fromString('42'),
      })
    );
    expect(decodeScVal(scI128)).toBe('18446744073709551658');

    const kp = Keypair.random();
    const gVal = xdr.ScVal.scvAddress(
      xdr.ScAddress.scAddressTypeAccount(xdr.PublicKey.publicKeyTypeEd25519(kp.rawPublicKey()))
    );
    expect(decodeScVal(gVal)).toBe(kp.publicKey());

    const contractBytes = Buffer.alloc(32, 7);
    const cVal = xdr.ScVal.scvAddress(xdr.ScAddress.scAddressTypeContract(contractBytes));
    expect(decodeScVal(cVal)).toBe(StrKey.encodeContract(contractBytes));
  });

  it('falls back to SEP-41 transfer decoding when WASM spec is unavailable', () => {
    const from = Keypair.random();
    const to = Keypair.random();

    const decoded = decodeContractEventPayload({
      topics: [
        xdr.ScVal.scvSymbol('transfer'),
        xdr.ScVal.scvAddress(
          xdr.ScAddress.scAddressTypeAccount(xdr.PublicKey.publicKeyTypeEd25519(from.rawPublicKey()))
        ),
        xdr.ScVal.scvAddress(
          xdr.ScAddress.scAddressTypeAccount(xdr.PublicKey.publicKeyTypeEd25519(to.rawPublicKey()))
        ),
      ],
      data: xdr.ScVal.scvI128(
        new xdr.Int128Parts({
          hi: xdr.Int64.fromString('0'),
          lo: xdr.Uint64.fromString('50000000'),
        })
      ),
    });

    expect(decoded.source).toBe('sep41_fallback');
    expect(decoded.eventName).toBe('transfer');
    expect(decoded.fields).toEqual({
      from: from.publicKey(),
      to: to.publicKey(),
      amount: '50000000',
    });
  });
});
