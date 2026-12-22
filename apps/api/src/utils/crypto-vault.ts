import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';

const ALGORITHM = 'aes-256-gcm';

/**
 * Derives the 32-byte key buffer from the hex env var.
 * Falls back to 64 zero-hex chars (all-zero key) when VAULT_MASTER_KEY is not set.
 * In production, VAULT_MASTER_KEY must be set to a cryptographically random 64-char hex string.
 */
function getMasterKey(): Buffer {
  const keyHex = process.env.VAULT_MASTER_KEY || '0'.repeat(64);
  if (keyHex.length !== 64) {
    throw new Error('VAULT_MASTER_KEY must be exactly 64 hex characters (32 bytes)');
  }
  return Buffer.from(keyHex, 'hex');
}

export interface VaultEncrypted {
  ciphertext: string; // hex
  iv: string;         // hex, 12 bytes
  authTag: string;    // hex, 16 bytes
}

/**
 * Encrypts plaintext using AES-256-GCM.
 * Returns ciphertext, iv, and authTag for storage.
 */
export function encrypt(plaintext: string): VaultEncrypted {
  const key = getMasterKey();
  const iv = randomBytes(12); // 96-bit IV recommended for GCM
  const cipher = createCipheriv(ALGORITHM, key, iv);

  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    ciphertext: encrypted.toString('hex'),
    iv: iv.toString('hex'),
    authTag: authTag.toString('hex'),
  };
}

/**
 * Decrypts a VaultEncrypted payload back to plaintext.
 * Throws if the authTag verification fails (tampered data).
 */
export function decrypt(payload: VaultEncrypted): string {
  const key = getMasterKey();
  const iv = Buffer.from(payload.iv, 'hex');
  const authTag = Buffer.from(payload.authTag, 'hex');
  const ciphertext = Buffer.from(payload.ciphertext, 'hex');

  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);

  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString('utf8');
}

/**
 * Convenience: serialize VaultEncrypted to a single storable string.
 * Format: `{iv}.{authTag}.{ciphertext}` (all hex segments)
 */
export function encryptToString(plaintext: string): string {
  const { iv, authTag, ciphertext } = encrypt(plaintext);
  return `${iv}.${authTag}.${ciphertext}`;
}

/**
 * Convenience: deserialize and decrypt a stored vault string.
 * Expects the format produced by encryptToString: `{iv}.{authTag}.{ciphertext}`
 */
export function decryptFromString(stored: string): string {
  const parts = stored.split('.');
  if (parts.length !== 3) {
    throw new Error('Invalid vault string format: expected "{iv}.{authTag}.{ciphertext}"');
  }
  const [iv, authTag, ciphertext] = parts;
  return decrypt({ iv, authTag, ciphertext });
}

export interface KeyRotationOptions {
  newKey: string;
  newVersion: string;
  batchSize?: number;
  dryRun?: boolean;
}

export interface EncryptedSecretParts {
  version: string;
  iv: string;
  authTag: string;
  ciphertext: string;
}

const SEPARATOR = ':';

export class CryptoVault {
  private readonly keys = new Map<string, Buffer>();

  constructor(masterKey: string, private readonly currentVersion: string, oldKeys: Record<string, string> = {}) {
    this.keys.set(currentVersion, this.deriveKey(masterKey));
    for (const [version, key] of Object.entries(oldKeys)) this.keys.set(version, this.deriveKey(key));
  }

  private deriveKey(key: string): Buffer {
    return Buffer.from(key, 'hex').length === 32
      ? Buffer.from(key, 'hex')
      : createHash('sha256').update(key).digest();
  }

  encryptParts(plaintext: string): EncryptedSecretParts {
    const iv = randomBytes(12);
    const cipher = createCipheriv(ALGORITHM, this.keys.get(this.currentVersion)!, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return { version: this.currentVersion, iv: iv.toString('base64'), authTag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') };
  }

  encrypt(plaintext: string): string {
    const parts = this.encryptParts(plaintext);
    return [parts.version, parts.iv, parts.authTag, parts.ciphertext].join(SEPARATOR);
  }

  decryptParts(parts: { version?: string | number; keyVersion?: string | number; iv?: string; secretIv?: string; authTag?: string; secretAuthTag?: string; ciphertext?: string; secretCiphertext?: string }): string {
    const version = String(parts.version ?? parts.keyVersion ?? '');
    const iv = parts.iv ?? parts.secretIv ?? '';
    const authTag = parts.authTag ?? parts.secretAuthTag ?? '';
    const ciphertext = parts.ciphertext ?? parts.secretCiphertext ?? '';
    if (!version || !iv || !authTag || !ciphertext) throw new Error('Invalid encrypted secret format');
    const key = this.keys.get(version);
    if (!key) throw new Error(`Unknown encryption key version: ${version}`);
    const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(authTag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64')), decipher.final()]).toString('utf8');
  }

  decrypt(encrypted: string): string {
    const [version, iv, authTag, ciphertext, ...rest] = encrypted.split(SEPARATOR);
    if (rest.length || !ciphertext) throw new Error('Invalid encrypted secret format');
    return this.decryptParts({ version, iv, authTag, ciphertext });
  }

  reencrypt(encrypted: string): string { return this.encrypt(this.decrypt(encrypted)); }
  reencryptParts(parts: Parameters<CryptoVault['decryptParts']>[0]): EncryptedSecretParts {
    return this.encryptParts(this.decryptParts(parts));
  }
}


let parsedOldKeys: Record<string, string> = {};
try {
  if (process.env.MASTER_ENCRYPTION_OLD_KEYS) {
    parsedOldKeys = JSON.parse(process.env.MASTER_ENCRYPTION_OLD_KEYS);
  }
} catch (e) {
  parsedOldKeys = {};
}

export const cryptoVault = new CryptoVault(
  process.env.MASTER_ENCRYPTION_KEY || 'default_master_encryption_key_32bytes_long!',
  process.env.MASTER_ENCRYPTION_KEY_VERSION ?? '1',
  parsedOldKeys
);
