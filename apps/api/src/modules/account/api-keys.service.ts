import { prisma } from '../../lib/prisma';
import { generateApiKey, buildMask, scopeNamesFromMask, type ScopeName } from '../auth/api-key-rbac';
import { AuthorizationError, NotFoundError } from '../../lib/errors';

export interface CreateApiKeyInput {
  userId: string;
  workspaceId: string;
  name: string;
  scopes: ScopeName[];
  expiresAt?: Date;
}

export interface ApiKeyRecord {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: ScopeName[];
  isActive: boolean;
  lastUsedAt: string | null;
  expiresAt: string | null;
  createdAt: string;
  workspaceId: string | null;
}

export interface CreateApiKeyResult {
  key: ApiKeyRecord;
  /** The raw secret — returned exactly once at creation time. */
  secret: string;
}

function toRecord(row: {
  id: string;
  name: string;
  keyPrefix: string;
  scopes: number;
  isActive: boolean;
  lastUsedAt: Date | null;
  expiresAt: Date | null;
  createdAt: Date;
  workspaceId: string | null;
}): ApiKeyRecord {
  return {
    id: row.id,
    name: row.name,
    keyPrefix: row.keyPrefix,
    scopes: scopeNamesFromMask(row.scopes),
    isActive: row.isActive,
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    workspaceId: row.workspaceId,
  };
}

const API_KEY_SELECT = {
  id: true,
  name: true,
  keyPrefix: true,
  scopes: true,
  isActive: true,
  lastUsedAt: true,
  expiresAt: true,
  createdAt: true,
  workspaceId: true,
} as const;

export class ApiKeysService {
  /**
   * Returns all API keys belonging to the given workspace, ordered by
   * creation date descending. keyHash is never included.
   */
  async listKeys(userId: string, workspaceId: string): Promise<ApiKeyRecord[]> {
    const rows = await prisma.apiKey.findMany({
      where: { userId, workspaceId },
      select: API_KEY_SELECT,
      orderBy: { createdAt: 'desc' },
    });
    return rows.map(toRecord);
  }

  /**
   * Creates a new workspace-scoped API key.
   * Returns the record plus the raw secret — the caller must surface it to the
   * developer exactly once and never store it.
   */
  async createKey(input: CreateApiKeyInput): Promise<CreateApiKeyResult> {
    const { key: rawKey, hash, prefix } = generateApiKey();
    const scopeMask = buildMask(input.scopes);

    const row = await prisma.apiKey.create({
      data: {
        userId: input.userId,
        workspaceId: input.workspaceId,
        name: input.name,
        keyHash: hash,
        keyPrefix: prefix,
        scopes: scopeMask,
        isActive: true,
        expiresAt: input.expiresAt ?? null,
      },
      select: API_KEY_SELECT,
    });

    return { key: toRecord(row), secret: rawKey };
  }

  /**
   * Revokes (deactivates) an API key. Only the key owner inside the same
   * workspace may revoke it.
   */
  async revokeKey(keyId: string, userId: string, workspaceId: string): Promise<ApiKeyRecord> {
    const existing = await prisma.apiKey.findUnique({
      where: { id: keyId },
      select: { ...API_KEY_SELECT, userId: true },
    });

    if (!existing) {
      throw new NotFoundError('API key not found.');
    }

    if (existing.userId !== userId || existing.workspaceId !== workspaceId) {
      throw new AuthorizationError('You do not have access to this API key.');
    }

    const updated = await prisma.apiKey.update({
      where: { id: keyId },
      data: { isActive: false },
      select: API_KEY_SELECT,
    });

    return toRecord(updated);
  }
}

export const apiKeysService = new ApiKeysService();
