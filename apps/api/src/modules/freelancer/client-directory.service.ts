import { prisma } from '../../lib/prisma';
import { redisCache } from '../../lib/redis';
import { ConflictError, NotFoundError, ValidationError } from '../../lib/errors';

export type ClientAddressType = 'public_key' | 'muxed' | 'federation';
export type MemoMatchType = 'prefix' | 'exact' | 'regex';

const PUBLIC_KEY_RE = /^G[A-Z2-7]{55}$/;
const MUXED_KEY_RE = /^M[A-Z2-7]{68}$/;
const FEDERATION_RE = /^[^*\s]+[*][a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;

const ADDRESS_CACHE_TTL_SECONDS = 300;
const MEMO_LIST_CACHE_TTL_SECONDS = 300;

export interface ResolvedClientIdentity {
  id: string;
  name: string;
  tag: string;
  company: string | null;
  email: string | null;
  defaultCurrency: string;
  matchSource: 'address' | 'memo';
  matchedValue: string;
}

export interface CreateClientInput {
  workspaceId: string;
  name: string;
  tag: string;
  company?: string;
  email?: string;
  notes?: string;
  defaultCurrency?: string;
  addresses?: Array<{ address: string; label?: string; verified?: boolean }>;
  memoPatterns?: Array<{ pattern: string; matchType?: MemoMatchType; label?: string }>;
}

export interface UpdateClientInput {
  name?: string;
  tag?: string;
  company?: string | null;
  email?: string | null;
  notes?: string | null;
  defaultCurrency?: string;
  isActive?: boolean;
}

export interface ClientLifetimeStats {
  clientId: string;
  name: string;
  tag: string;
  paymentCount: number;
  nativeVolumeByAsset: Record<string, string>;
  totalFiatEquivalent: string;
  fiatCurrency: string;
  averagePaymentNative: Record<string, string>;
  averagePaymentFiat: string;
  lastPaymentAt: string | null;
}

export interface EnrichablePayment {
  id?: string;
  fromAddress: string;
  memo?: string | null;
  amount: string | number | { toString(): string };
  asset: string;
  txHash?: string;
  receivedAt?: Date | string;
  [key: string]: unknown;
}

export function classifyStellarAddress(address: string): ClientAddressType {
  const trimmed = address.trim();
  if (PUBLIC_KEY_RE.test(trimmed)) return 'public_key';
  if (MUXED_KEY_RE.test(trimmed)) return 'muxed';
  if (FEDERATION_RE.test(trimmed)) return 'federation';
  throw new ValidationError(
    `Invalid Stellar address or federation identifier: ${trimmed}`,
    { field: 'address' },
    'INVALID_STELLAR_ADDRESS',
  );
}

function normalizeTag(tag: string): string {
  return tag.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
}

function addressCacheKey(workspaceId: string, address: string): string {
  return `client_dir:${workspaceId}:addr:${address.trim()}`;
}

function memoCacheKey(workspaceId: string): string {
  return `client_dir:${workspaceId}:memos`;
}

// Exact decimal string helper (18 fractional digits via BigInt) for zero float drift
const SCALE = 10n ** 18n;
const SCALE_DIGITS = 18;

function parseScaledDecimal(raw: string | number | { toString(): string }): bigint {
  const text = String(raw ?? '0').trim();
  if (!text || !/^-?\d+(\.\d+)?$/.test(text)) return 0n;
  const negative = text.startsWith('-');
  const unsigned = negative ? text.slice(1) : text;
  const [intPart, fracPart = ''] = unsigned.split('.');
  const paddedFrac = (fracPart + '0'.repeat(SCALE_DIGITS)).slice(0, SCALE_DIGITS);
  const value = BigInt(intPart || '0') * SCALE + BigInt(paddedFrac || '0');
  return negative ? -value : value;
}

function formatScaledDecimal(value: bigint, maxDecimals = 7): string {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const intPart = abs / SCALE;
  const fracRaw = (abs % SCALE).toString().padStart(SCALE_DIGITS, '0');
  const trimmedFrac = fracRaw.slice(0, maxDecimals).replace(/0+$/, '');
  const formatted = trimmedFrac.length > 0 ? `${intPart}.${trimmedFrac}` : `${intPart}`;
  return negative && formatted !== '0' ? `-${formatted}` : formatted;
}

function divideScaled(numerator: bigint, divisor: bigint): bigint {
  if (divisor === 0n) return 0n;
  return (numerator * SCALE) / divisor;
}

function multiplyScaled(a: bigint, b: bigint): bigint {
  return (a * b) / SCALE;
}

interface CachedMemoRule {
  pattern: string;
  matchType: MemoMatchType;
  client: Omit<ResolvedClientIdentity, 'matchSource' | 'matchedValue'>;
}

export class ClientDirectoryService {
  private readonly prismaClient = prisma as any;

  async createClient(input: CreateClientInput) {
    const name = input.name?.trim();
    const tag = normalizeTag(input.tag || input.name);
    if (!name) {
      throw new ValidationError('Client name is required', { field: 'name' });
    }
    if (!tag) {
      throw new ValidationError('Client tag is required', { field: 'tag' });
    }

    const validatedAddresses = (input.addresses ?? []).map((entry) => ({
      address: entry.address.trim(),
      addressType: classifyStellarAddress(entry.address),
      label: entry.label?.trim() || null,
      verified: Boolean(entry.verified),
    }));

    const validatedMemos = (input.memoPatterns ?? []).map((entry) => {
      const pattern = entry.pattern.trim();
      const matchType: MemoMatchType = entry.matchType ?? 'prefix';
      if (!pattern) {
        throw new ValidationError('Memo pattern cannot be empty', { field: 'memoPatterns' });
      }
      if (matchType === 'regex') {
        try {
          new RegExp(pattern);
        } catch {
          throw new ValidationError(`Invalid regex memo pattern: ${pattern}`, { field: 'memoPatterns' });
        }
      }
      return { pattern, matchType, label: entry.label?.trim() || null };
    });

    const existingTag = await this.prismaClient.workspaceClient.findUnique({
      where: { workspaceId_tag: { workspaceId: input.workspaceId, tag } },
    });
    if (existingTag) {
      throw new ConflictError(`A client with tag "${tag}" already exists in this workspace`, 'DUPLICATE_CLIENT_TAG');
    }

    const client = await this.prismaClient.workspaceClient.create({
      data: {
        workspaceId: input.workspaceId,
        name,
        tag,
        company: input.company?.trim() || null,
        email: input.email?.trim() || null,
        notes: input.notes?.trim() || null,
        defaultCurrency: (input.defaultCurrency || 'USD').toUpperCase(),
        isActive: true,
        addresses: validatedAddresses.length
          ? {
              create: validatedAddresses.map((a) => ({
                workspaceId: input.workspaceId,
                address: a.address,
                addressType: a.addressType,
                label: a.label,
                verified: a.verified,
              })),
            }
          : undefined,
        memoPatterns: validatedMemos.length
          ? {
              create: validatedMemos.map((m) => ({
                workspaceId: input.workspaceId,
                pattern: m.pattern,
                matchType: m.matchType,
                label: m.label,
              })),
            }
          : undefined,
      },
      include: { addresses: true, memoPatterns: true },
    });

    await this.invalidateCachesForClient(
      input.workspaceId,
      validatedAddresses.map((a) => a.address),
    );

    return client;
  }

  async getClient(workspaceId: string, clientId: string) {
    const client = await this.prismaClient.workspaceClient.findFirst({
      where: { id: clientId, workspaceId },
      include: { addresses: true, memoPatterns: true },
    });
    if (!client) {
      throw new NotFoundError('Client not found in workspace', 'CLIENT_NOT_FOUND');
    }
    return client;
  }

  async listClients(workspaceId: string, options?: { search?: string; activeOnly?: boolean }) {
    const where: Record<string, unknown> = { workspaceId };
    if (options?.activeOnly !== false) {
      where.isActive = true;
    }
    if (options?.search?.trim()) {
      const q = options.search.trim();
      where.OR = [
        { name: { contains: q, mode: 'insensitive' } },
        { tag: { contains: q, mode: 'insensitive' } },
        { company: { contains: q, mode: 'insensitive' } },
        { email: { contains: q, mode: 'insensitive' } },
      ];
    }

    return this.prismaClient.workspaceClient.findMany({
      where,
      include: { addresses: true, memoPatterns: true },
      orderBy: { name: 'asc' },
    });
  }

  async updateClient(workspaceId: string, clientId: string, input: UpdateClientInput) {
    const existing = await this.getClient(workspaceId, clientId);
    const data: Record<string, unknown> = {};
    if (input.name !== undefined) data.name = input.name.trim();
    if (input.tag !== undefined) data.tag = normalizeTag(input.tag);
    if (input.company !== undefined) data.company = input.company ? input.company.trim() : null;
    if (input.email !== undefined) data.email = input.email ? input.email.trim() : null;
    if (input.notes !== undefined) data.notes = input.notes ? input.notes.trim() : null;
    if (input.defaultCurrency !== undefined) data.defaultCurrency = input.defaultCurrency.toUpperCase();
    if (input.isActive !== undefined) data.isActive = input.isActive;

    const updated = await this.prismaClient.workspaceClient.update({
      where: { id: existing.id },
      data,
      include: { addresses: true, memoPatterns: true },
    });

    await this.invalidateCachesForClient(
      workspaceId,
      existing.addresses.map((a: { address: string }) => a.address),
    );
    return updated;
  }

  async deleteClient(workspaceId: string, clientId: string): Promise<{ deleted: true; id: string }> {
    const existing = await this.getClient(workspaceId, clientId);
    await this.prismaClient.workspaceClient.delete({ where: { id: existing.id } });
    await this.invalidateCachesForClient(
      workspaceId,
      existing.addresses.map((a: { address: string }) => a.address),
    );
    return { deleted: true, id: existing.id };
  }

  async addAddress(
    workspaceId: string,
    clientId: string,
    input: { address: string; label?: string; verified?: boolean },
  ) {
    await this.getClient(workspaceId, clientId);
    const address = input.address.trim();
    const addressType = classifyStellarAddress(address);

    const conflict = await this.prismaClient.workspaceClientAddress.findUnique({
      where: { workspaceId_address: { workspaceId, address } },
    });
    if (conflict) {
      throw new ConflictError('Address is already linked to a client in this workspace', 'ADDRESS_ALREADY_LINKED');
    }

    const record = await this.prismaClient.workspaceClientAddress.create({
      data: {
        workspaceId,
        clientId,
        address,
        addressType,
        label: input.label?.trim() || null,
        verified: Boolean(input.verified),
      },
    });

    await redisCache.del(addressCacheKey(workspaceId, address));
    return record;
  }

  async removeAddress(workspaceId: string, clientId: string, addressId: string) {
    const existing = await this.prismaClient.workspaceClientAddress.findFirst({
      where: { id: addressId, clientId, workspaceId },
    });
    if (!existing) {
      throw new NotFoundError('Client address not found', 'CLIENT_ADDRESS_NOT_FOUND');
    }

    await this.prismaClient.workspaceClientAddress.delete({ where: { id: existing.id } });
    await redisCache.del(addressCacheKey(workspaceId, existing.address));
    return { deleted: true, id: existing.id };
  }

  async addMemoPattern(
    workspaceId: string,
    clientId: string,
    input: { pattern: string; matchType?: MemoMatchType; label?: string },
  ) {
    await this.getClient(workspaceId, clientId);
    const pattern = input.pattern.trim();
    const matchType: MemoMatchType = input.matchType ?? 'prefix';
    if (!pattern) {
      throw new ValidationError('Memo pattern cannot be empty', { field: 'pattern' });
    }
    if (matchType === 'regex') {
      try {
        new RegExp(pattern);
      } catch {
        throw new ValidationError(`Invalid regex pattern: ${pattern}`, { field: 'pattern' });
      }
    }

    const record = await this.prismaClient.workspaceClientMemoPattern.create({
      data: {
        workspaceId,
        clientId,
        pattern,
        matchType,
        label: input.label?.trim() || null,
      },
    });

    await redisCache.del(memoCacheKey(workspaceId));
    return record;
  }

  async removeMemoPattern(workspaceId: string, clientId: string, patternId: string) {
    const existing = await this.prismaClient.workspaceClientMemoPattern.findFirst({
      where: { id: patternId, clientId, workspaceId },
    });
    if (!existing) {
      throw new NotFoundError('Memo pattern not found', 'MEMO_PATTERN_NOT_FOUND');
    }

    await this.prismaClient.workspaceClientMemoPattern.delete({ where: { id: existing.id } });
    await redisCache.del(memoCacheKey(workspaceId));
    return { deleted: true, id: existing.id };
  }

  /**
   * Resolves a sender Stellar address (G..., M..., federation) and optional memo
   * against the workspace client directory using Redis caching.
   */
  async resolveCounterparty(
    workspaceId: string,
    fromAddress: string,
    memo?: string | null,
  ): Promise<ResolvedClientIdentity | null> {
    const normalizedAddr = (fromAddress || '').trim();

    // 1. Address lookup (Redis cache first)
    if (normalizedAddr) {
      const cacheKey = addressCacheKey(workspaceId, normalizedAddr);
      const cached = await redisCache.get(cacheKey);
      if (cached !== null) {
        if (cached !== '__NONE__') {
          try {
            return JSON.parse(cached) as ResolvedClientIdentity;
          } catch {
            // Fall through to DB lookup on corrupt cache entry
          }
        }
      } else {
        const record = await this.prismaClient.workspaceClientAddress.findUnique({
          where: { workspaceId_address: { workspaceId, address: normalizedAddr } },
          include: { client: true },
        });
        if (record && record.client?.isActive) {
          const resolved: ResolvedClientIdentity = {
            id: record.client.id,
            name: record.client.name,
            tag: record.client.tag,
            company: record.client.company ?? null,
            email: record.client.email ?? null,
            defaultCurrency: record.client.defaultCurrency ?? 'USD',
            matchSource: 'address',
            matchedValue: record.address,
          };
          await redisCache.set(cacheKey, JSON.stringify(resolved), ADDRESS_CACHE_TTL_SECONDS);
          return resolved;
        }
        await redisCache.set(cacheKey, '__NONE__', Math.min(60, ADDRESS_CACHE_TTL_SECONDS));
      }
    }

    // 2. Memo pattern fallback (cached list per workspace)
    const cleanMemo = (memo ?? '').trim();
    if (!cleanMemo) return null;

    const rules = await this.loadMemoRules(workspaceId);
    for (const rule of rules) {
      const matched =
        rule.matchType === 'exact'
          ? cleanMemo.toLowerCase() === rule.pattern.toLowerCase()
          : rule.matchType === 'prefix'
            ? cleanMemo.toLowerCase().startsWith(rule.pattern.toLowerCase())
            : this.safeRegexTest(rule.pattern, cleanMemo);
      if (matched) {
        return {
          ...rule.client,
          matchSource: 'memo',
          matchedValue: rule.pattern,
        };
      }
    }

    return null;
  }

  /**
   * Auto-enriches an outgoing alert payload or receipt with resolved client name and tag.
   */
  async enrichAlertPayload<T extends { fromAddress?: string; sender?: string; memo?: string | null; [k: string]: unknown }>(
    workspaceId: string,
    payload: T,
  ): Promise<T & { client: ResolvedClientIdentity | null; clientName: string | null; clientTag: string | null }> {
    const sender = String(payload.fromAddress ?? payload.sender ?? '').trim();
    const client = await this.resolveCounterparty(workspaceId, sender, payload.memo ?? null);
    return {
      ...payload,
      client,
      clientName: client?.name ?? null,
      clientTag: client?.tag ?? null,
    };
  }

  /**
   * Enriches dashboard payment rows in a single pass with shared lookup caching.
   */
  async enrichPayments<T extends EnrichablePayment>(
    workspaceId: string,
    payments: T[],
  ): Promise<Array<T & { client: ResolvedClientIdentity | null; clientName: string | null; clientTag: string | null }>> {
    const memoCache = new Map<string, ResolvedClientIdentity | null>();
    const results: Array<T & { client: ResolvedClientIdentity | null; clientName: string | null; clientTag: string | null }> = [];

    for (const payment of payments) {
      const key = `${payment.fromAddress}|${payment.memo ?? ''}`;
      let client: ResolvedClientIdentity | null;
      if (memoCache.has(key)) {
        client = memoCache.get(key) ?? null;
      } else {
        client = await this.resolveCounterparty(workspaceId, payment.fromAddress, payment.memo ?? null);
        memoCache.set(key, client);
      }
      results.push({
        ...payment,
        client,
        clientName: client?.name ?? null,
        clientTag: client?.tag ?? null,
      });
    }

    return results;
  }

  /**
   * Computes lifetime settled volume (native & fiat equivalent), average payment
   * size, and last payment date for a workspace client.
   */
  async getClientStats(
    workspaceId: string,
    clientId: string,
    fxRates: Record<string, string | number> = {},
  ): Promise<ClientLifetimeStats> {
    const client = await this.getClient(workspaceId, clientId);
    const payments = await this.getMatchedPayments(workspaceId, client);

    const paymentIds = payments.map((p: any) => p.id).filter(Boolean);
    const snapshots = paymentIds.length
      ? await this.prismaClient.paymentFxSnapshot.findMany({
          where: { paymentId: { in: paymentIds } },
        })
      : [];
    const snapshotMap = new Map<string, any>(snapshots.map((s: any) => [s.paymentId, s]));

    const nativeTotals = new Map<string, bigint>();
    const nativeCounts = new Map<string, bigint>();
    let totalFiat = 0n;
    let lastPaymentAt: Date | null = null;

    for (const p of payments) {
      const asset = String(p.asset || 'XLM').toUpperCase();
      const amount = parseScaledDecimal(p.amount);
      nativeTotals.set(asset, (nativeTotals.get(asset) ?? 0n) + amount);
      nativeCounts.set(asset, (nativeCounts.get(asset) ?? 0n) + 1n);

      const snapshot = snapshotMap.get(p.id);
      if (snapshot) {
        totalFiat += parseScaledDecimal(snapshot.fiatValue);
      } else if (fxRates[asset] !== undefined) {
        totalFiat += multiplyScaled(amount, parseScaledDecimal(fxRates[asset]));
      } else if (asset === 'USDC' || asset === 'USD' || asset === 'USDS') {
        totalFiat += amount;
      }

      const receivedDate = new Date(p.receivedAt);
      if (!Number.isNaN(receivedDate.getTime()) && (!lastPaymentAt || receivedDate > lastPaymentAt)) {
        lastPaymentAt = receivedDate;
      }
    }

    const nativeVolumeByAsset: Record<string, string> = {};
    const averagePaymentNative: Record<string, string> = {};
    for (const [asset, sum] of nativeTotals.entries()) {
      const count = nativeCounts.get(asset) ?? 1n;
      nativeVolumeByAsset[asset] = formatScaledDecimal(sum);
      averagePaymentNative[asset] = formatScaledDecimal(divideScaled(sum, count * SCALE));
    }

    const avgFiat =
      payments.length > 0
        ? divideScaled(totalFiat, BigInt(payments.length) * SCALE)
        : 0n;

    return {
      clientId: client.id,
      name: client.name,
      tag: client.tag,
      paymentCount: payments.length,
      nativeVolumeByAsset,
      totalFiatEquivalent: formatScaledDecimal(totalFiat, 2),
      fiatCurrency: client.defaultCurrency || 'USD',
      averagePaymentNative,
      averagePaymentFiat: formatScaledDecimal(avgFiat, 2),
      lastPaymentAt: lastPaymentAt ? lastPaymentAt.toISOString() : null,
    };
  }

  async getClientPaymentHistory(
    workspaceId: string,
    clientId: string,
    options?: { limit?: number; offset?: number },
  ) {
    const client = await this.getClient(workspaceId, clientId);
    const payments = await this.getMatchedPayments(workspaceId, client);
    const offset = Math.max(0, options?.offset ?? 0);
    const limit = Math.min(200, Math.max(1, options?.limit ?? 50));
    const slice = payments.slice(offset, offset + limit);

    return {
      client: {
        id: client.id,
        name: client.name,
        tag: client.tag,
      },
      total: payments.length,
      offset,
      limit,
      items: slice.map((p: any) => ({
        ...p,
        amount: String(p.amount),
        clientName: client.name,
        clientTag: client.tag,
      })),
    };
  }

  async listClientsWithStats(workspaceId: string, fxRates: Record<string, string | number> = {}) {
    const clients = await this.listClients(workspaceId);
    return Promise.all(
      clients.map(async (client: any) => ({
        ...client,
        stats: await this.getClientStats(workspaceId, client.id, fxRates),
      })),
    );
  }

  private async getMatchedPayments(workspaceId: string, client: any): Promise<any[]> {
    const workspace = await this.prismaClient.workspace.findUnique({
      where: { id: workspaceId },
      select: { ownerId: true, members: { select: { userId: true } } },
    });
    if (!workspace) return [];

    const userIds = Array.from(
      new Set<string>([
        workspace.ownerId,
        ...(workspace.members ?? []).map((m: { userId: string }) => m.userId),
      ]),
    );

    const wallets = await this.prismaClient.wallet.findMany({
      where: { userId: { in: userIds }, deletedAt: null },
      select: { id: true },
    });
    if (wallets.length === 0) return [];
    const walletIds = wallets.map((w: { id: string }) => w.id);

    const addressList: string[] = (client.addresses ?? []).map((a: { address: string }) => a.address);
    const orClauses: Array<Record<string, unknown>> = [];
    if (addressList.length > 0) {
      orClauses.push({ fromAddress: { in: addressList } });
    }

    for (const rule of client.memoPatterns ?? []) {
      if (rule.matchType === 'exact') {
        orClauses.push({ memo: { equals: rule.pattern, mode: 'insensitive' } });
      } else if (rule.matchType === 'prefix') {
        orClauses.push({ memo: { startsWith: rule.pattern, mode: 'insensitive' } });
      }
    }

    const regexPatterns = (client.memoPatterns ?? []).filter(
      (rule: { matchType: string }) => rule.matchType === 'regex',
    );

    const payments =
      orClauses.length > 0
        ? await this.prismaClient.payment.findMany({
            where: { walletId: { in: walletIds }, OR: orClauses },
            orderBy: { receivedAt: 'desc' },
          })
        : [];

    if (regexPatterns.length === 0) return payments;

    const seenIds = new Set<string>(payments.map((p: any) => p.id));
    const memoCandidates = await this.prismaClient.payment.findMany({
      where: { walletId: { in: walletIds }, memo: { not: null } },
      orderBy: { receivedAt: 'desc' },
    });

    for (const candidate of memoCandidates) {
      if (seenIds.has(candidate.id) || !candidate.memo) continue;
      if (regexPatterns.some((r: { pattern: string }) => this.safeRegexTest(r.pattern, candidate.memo))) {
        payments.push(candidate);
        seenIds.add(candidate.id);
      }
    }

    return payments.sort(
      (a: any, b: any) => new Date(b.receivedAt).getTime() - new Date(a.receivedAt).getTime(),
    );
  }

  private async loadMemoRules(workspaceId: string): Promise<CachedMemoRule[]> {
    const key = memoCacheKey(workspaceId);
    const cached = await redisCache.get(key);
    if (cached) {
      try {
        return JSON.parse(cached) as CachedMemoRule[];
      } catch {
        // Reload from DB on parse failure
      }
    }

    const records = await this.prismaClient.workspaceClientMemoPattern.findMany({
      where: { workspaceId, client: { isActive: true } },
      include: { client: true },
      orderBy: { createdAt: 'asc' },
    });

    const rules: CachedMemoRule[] = records.map((r: any) => ({
      pattern: r.pattern,
      matchType: (r.matchType as MemoMatchType) ?? 'prefix',
      client: {
        id: r.client.id,
        name: r.client.name,
        tag: r.client.tag,
        company: r.client.company ?? null,
        email: r.client.email ?? null,
        defaultCurrency: r.client.defaultCurrency ?? 'USD',
      },
    }));

    await redisCache.set(key, JSON.stringify(rules), MEMO_LIST_CACHE_TTL_SECONDS);
    return rules;
  }

  private safeRegexTest(pattern: string, input: string): boolean {
    try {
      return new RegExp(pattern, 'i').test(input);
    } catch {
      return false;
    }
  }

  private async invalidateCachesForClient(workspaceId: string, addresses: string[]): Promise<void> {
    await Promise.all([
      redisCache.del(memoCacheKey(workspaceId)),
      ...addresses.map((addr) => redisCache.del(addressCacheKey(workspaceId, addr))),
    ]);
  }
}

export const clientDirectoryService = new ClientDirectoryService();
