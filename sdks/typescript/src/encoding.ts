/**
 * Byte helpers built only on standard globals (`TextEncoder`, `Uint8Array`).
 * Nothing here touches `Buffer` or any Node built-in, so the package loads on
 * every runtime that implements the Web Crypto API.
 */

/** Bytes backed by a plain ArrayBuffer, which is what `crypto.subtle` accepts. */
export type Bytes = Uint8Array<ArrayBuffer>;

const encoder = new TextEncoder();

export function utf8(value: string): Bytes {
  return encoder.encode(value);
}

export function concatBytes(...parts: Bytes[]): Bytes {
  let length = 0;
  for (const part of parts) length += part.length;
  const out: Bytes = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Decodes an even-length hex string, or returns `null` for anything else. */
export function hexToBytes(hex: string): Bytes | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToHex(bytes: Bytes): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const ED25519_PUBLIC_KEY_VERSION = 6 << 3; // 'G' addresses

/** CRC16-XModem, the checksum Stellar StrKey appends (little-endian). */
function crc16Xmodem(bytes: Bytes): number {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

/**
 * Decodes a Stellar `G...` account address into its 32-byte Ed25519 public
 * key. Returns `null` when the string is not a well-formed address (wrong
 * length, alphabet, version byte or checksum).
 */
export function decodeStellarPublicKey(address: string): Bytes | null {
  if (address.length !== 56 || address[0] !== 'G') return null;
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const char of address) {
    const value = BASE32_ALPHABET.indexOf(char);
    if (value < 0) return null;
    buffer = (buffer << 5) | value;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  if (bytes.length !== 35) return null;
  const payload: Bytes = Uint8Array.from(bytes.slice(0, 33));
  const checksum = bytes[33]! | (bytes[34]! << 8);
  if (payload[0] !== ED25519_PUBLIC_KEY_VERSION || crc16Xmodem(payload) !== checksum) return null;
  return payload.slice(1);
}

/**
 * Accepts a Stellar `G...` address or a 64-character hex public key and
 * returns the raw 32 bytes, or `null` when it is neither.
 */
export function parseEd25519PublicKey(key: string): Bytes | null {
  const fromAddress = decodeStellarPublicKey(key);
  if (fromAddress) return fromAddress;
  if (key.length === 64) {
    const fromHex = hexToBytes(key);
    if (fromHex) return fromHex;
  }
  return null;
}
