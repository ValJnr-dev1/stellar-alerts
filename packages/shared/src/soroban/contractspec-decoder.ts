import { StrKey, xdr } from 'stellar-sdk';
import { XdrReader } from '@stellar/js-xdr';

export interface ParsedSpecFunction {
  name: string;
  inputs: Array<{ name: string; type: string }>;
  outputs: string[];
}

export interface ParsedSpecStruct {
  name: string;
  fields: Array<{ name: string; type: string }>;
}

export interface ParsedSpecEnum {
  name: string;
  cases: Array<{ name: string; value?: number }>;
}

export interface ParsedSpecEvent {
  name: string;
  prefixTopics: string[];
  params: Array<{ name: string; type: string; location: string }>;
}

export interface ContractSpecRegistry {
  functions: Map<string, ParsedSpecFunction>;
  structs: Map<string, ParsedSpecStruct>;
  enums: Map<string, ParsedSpecEnum>;
  events: Map<string, ParsedSpecEvent>;
}

const SEP41_FALLBACK_EVENTS: Record<string, string[]> = {
  transfer: ['from', 'to', 'amount'],
  approve: ['from', 'spender', 'amount', 'expiration_ledger'],
  mint: ['admin', 'to', 'amount'],
  burn: ['from', 'amount'],
  clawback: ['admin', 'from', 'amount'],
};

function readLeb128(bytes: Uint8Array, offset: number): { value: number; nextOffset: number } {
  let result = 0;
  let shift = 0;
  let pos = offset;

  while (pos < bytes.length) {
    const byte = bytes[pos++];
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result >>> 0, nextOffset: pos };
    }
    shift += 7;
  }

  throw new Error('Unexpected EOF while reading LEB128');
}

/**
 * Extract a named WASM custom section (e.g. `contractspecv0`) offline with zero RPC calls.
 */
export function extractWasmCustomSection(
  wasm: Uint8Array,
  sectionName = 'contractspecv0'
): Uint8Array | null {
  if (
    wasm.length < 8 ||
    wasm[0] !== 0x00 ||
    wasm[1] !== 0x61 ||
    wasm[2] !== 0x73 ||
    wasm[3] !== 0x6d
  ) {
    throw new Error('Invalid WASM magic header');
  }

  let offset = 8;
  const decoder = new TextDecoder();

  while (offset < wasm.length) {
    const sectionId = wasm[offset++];
    const sizeInfo = readLeb128(wasm, offset);
    offset = sizeInfo.nextOffset;
    const sectionEnd = offset + sizeInfo.value;
    if (sectionEnd > wasm.length) {
      throw new Error('Truncated WASM section');
    }

    if (sectionId === 0) {
      const nameLen = readLeb128(wasm, offset);
      const nameStart = nameLen.nextOffset;
      const nameEnd = nameStart + nameLen.value;
      const name = decoder.decode(wasm.subarray(nameStart, nameEnd));
      if (name === sectionName) {
        return wasm.subarray(nameEnd, sectionEnd);
      }
    }

    offset = sectionEnd;
  }

  return null;
}

function formatSpecType(specType: any): string {
  if (!specType || typeof specType.switch !== 'function') return 'unknown';
  const kind = specType.switch().name;
  return kind.replace(/^scSpecType/, '');
}

/**
 * Parse `contractspecv0` XDR entries from a compiled `.wasm` buffer.
 */
export function parseContractSpecV0(wasm: Uint8Array): ContractSpecRegistry {
  const registry: ContractSpecRegistry = {
    functions: new Map(),
    structs: new Map(),
    enums: new Map(),
    events: new Map(),
  };

  const section = extractWasmCustomSection(wasm, 'contractspecv0');
  if (!section || section.length === 0) {
    return registry;
  }

  const reader = new XdrReader(Buffer.from(section));
  while (!reader.eof) {
    // The SDK's generated XDR reader consumes the shared XdrReader instance;
    // its published declaration still types this argument as Buffer.
    const entry = xdr.ScSpecEntry.read(reader as unknown as Buffer);

    const kind: string = entry.switch().name;
    if (kind === 'scSpecEntryFunctionV0') {
      const fn = entry.functionV0();
      const name = fn.name().toString();
      registry.functions.set(name, {
        name,
        inputs: fn.inputs().map((inp: any) => ({
          name: inp.name().toString(),
          type: formatSpecType(inp.type()),
        })),
        outputs: fn.outputs().map((out: any) => formatSpecType(out)),
      });
    } else if (kind === 'scSpecEntryUdtStructV0') {
      const st = entry.udtStructV0();
      const name = st.name().toString();
      registry.structs.set(name, {
        name,
        fields: st.fields().map((f: any) => ({
          name: f.name().toString(),
          type: formatSpecType(f.type()),
        })),
      });
    } else if (kind === 'scSpecEntryUdtEnumV0') {
      const en = entry.udtEnumV0();
      const name = en.name().toString();
      registry.enums.set(name, {
        name,
        cases: en.cases().map((c: any) => ({
          name: c.name().toString(),
          value: c.value(),
        })),
      });
    } else if (kind === 'scSpecEntryEventV0') {
      const ev = (entry as any).eventV0();
      const name = ev.name().toString();
      registry.events.set(name, {
        name,
        prefixTopics: (ev.prefixTopics?.() ?? []).map((t: any) => t.toString()),
        params: (ev.params?.() ?? []).map((p: any) => ({
          name: p.name().toString(),
          type: formatSpecType(p.type()),
          location: p.location?.().name ?? 'data',
        })),
      });
    }
  }

  return registry;
}

/**
 * Losslessly decode Soroban i128 hi/lo parts into a decimal string.
 */
export function decodeI128Parts(hi: bigint | number | string, lo: bigint | number | string): string {
  const hiBig = BigInt.asIntN(64, BigInt(hi));
  const loBig = BigInt.asUintN(64, BigInt(lo));
  return ((hiBig << 64n) | loBig).toString(10);
}

/**
 * Losslessly decode Soroban u128 hi/lo parts into a decimal string.
 */
export function decodeU128Parts(hi: bigint | number | string, lo: bigint | number | string): string {
  const hiBig = BigInt.asUintN(64, BigInt(hi));
  const loBig = BigInt.asUintN(64, BigInt(lo));
  return ((hiBig << 64n) | loBig).toString(10);
}

export function decodeScAddress(addr: any): string {
  const kind = addr.switch().name;
  if (kind === 'scAddressTypeAccount') {
    return StrKey.encodeEd25519PublicKey(addr.accountId().ed25519());
  }
  if (kind === 'scAddressTypeContract') {
    return StrKey.encodeContract(addr.contractId());
  }
  return String(addr);
}

export function decodeScVal(scVal: any): unknown {
  if (!scVal || typeof scVal.switch !== 'function') {
    return scVal;
  }

  const kind = scVal.switch().name;
  switch (kind) {
    case 'scvBool':
      return scVal.b();
    case 'scvVoid':
      return null;
    case 'scvU32':
      return scVal.u32();
    case 'scvI32':
      return scVal.i32();
    case 'scvU64':
      return scVal.u64().toString();
    case 'scvI64':
      return scVal.i64().toString();
    case 'scvU128': {
      const parts = scVal.u128();
      return decodeU128Parts(parts.hi().toString(), parts.lo().toString());
    }
    case 'scvI128': {
      const parts = scVal.i128();
      return decodeI128Parts(parts.hi().toString(), parts.lo().toString());
    }
    case 'scvSymbol':
      return scVal.sym().toString();
    case 'scvString':
      return scVal.str().toString();
    case 'scvBytes':
      return Buffer.from(scVal.bytes()).toString('hex');
    case 'scvAddress':
      return decodeScAddress(scVal.address());
    case 'scvVec':
      return (scVal.vec() ?? []).map((v: any) => decodeScVal(v));
    case 'scvMap': {
      const entries = scVal.map() ?? [];
      return Object.fromEntries(
        entries.map((e: any) => [String(decodeScVal(e.key())), decodeScVal(e.val())])
      );
    }
    default:
      return kind;
  }
}

export function decodeContractEventPayload(params: {
  topics: unknown[];
  data: unknown;
  spec?: ContractSpecRegistry;
}): {
  eventName: string;
  source: 'wasm_spec' | 'sep41_fallback' | 'raw';
  fields: Record<string, unknown>;
} {
  const decodedTopics = params.topics.map((t) =>
    typeof t === 'string' ? decodeScVal(xdr.ScVal.fromXDR(t, 'base64')) : decodeScVal(t)
  );
  const decodedData =
    typeof params.data === 'string'
      ? decodeScVal(xdr.ScVal.fromXDR(params.data, 'base64'))
      : decodeScVal(params.data);

  const eventName = String(decodedTopics[0] ?? 'unknown');
  const specEvent = params.spec?.events.get(eventName);

  if (specEvent) {
    const fields: Record<string, unknown> = {};
    const values = [...decodedTopics.slice(1), ...(Array.isArray(decodedData) ? decodedData : [decodedData])];
    specEvent.params.forEach((p, idx) => {
      fields[p.name] = values[idx];
    });
    return { eventName, source: 'wasm_spec', fields };
  }

  const sep41Fields = SEP41_FALLBACK_EVENTS[eventName];
  if (sep41Fields) {
    const fields: Record<string, unknown> = {};
    const values = [...decodedTopics.slice(1), ...(Array.isArray(decodedData) ? decodedData : [decodedData])];
    sep41Fields.forEach((fieldName, idx) => {
      if (values[idx] !== undefined) {
        fields[fieldName] = values[idx];
      }
    });
    return { eventName, source: 'sep41_fallback', fields };
  }

  return {
    eventName,
    source: 'raw',
    fields: { topics: decodedTopics.slice(1), data: decodedData },
  };
}
