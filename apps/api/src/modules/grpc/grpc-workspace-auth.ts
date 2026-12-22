import * as grpc from '@grpc/grpc-js';

export interface GrpcWorkspaceKeyRecord {
  id: string;
  workspaceId: string;
  role: string;
  experience: string;
  revoked?: boolean;
  expiresAt?: Date | null;
  allowedWalletIds?: string[];
  allowedContractIds?: string[];
}

export interface GrpcApiKeyLookup {
  findApiKey(rawKey: string, workspaceId: string): Promise<GrpcWorkspaceKeyRecord | null>;
}

export interface GrpcWorkspaceContext {
  workspaceId: string;
  apiKeyId: string;
  role: string;
  experience: string;
  allowedWalletIds: Set<string> | null;
  allowedContractIds: Set<string> | null;
}

export interface GrpcStatusError extends Error {
  code: number;
  details: string;
  metadata?: grpc.Metadata;
}

export function createGrpcError(
  code: number,
  details: string,
  metadata?: grpc.Metadata,
): GrpcStatusError {
  const err = new Error(details) as GrpcStatusError;
  err.code = code;
  err.details = details;
  if (metadata) {
    err.metadata = metadata;
  }
  return err;
}

function getMetadataString(
  metadata: grpc.Metadata | { get(key: string): unknown[] } | undefined,
  key: string,
): string | undefined {
  if (!metadata) return undefined;
  const values = metadata.get(key);
  if (!values || values.length === 0) return undefined;
  const first = values[0];
  if (typeof first === 'string') return first.trim() || undefined;
  if (Buffer.isBuffer(first)) return first.toString('utf8').trim() || undefined;
  return undefined;
}

export async function authenticateGrpcMetadata(
  metadata: grpc.Metadata | { get(key: string): unknown[] } | undefined,
  lookup: GrpcApiKeyLookup,
): Promise<GrpcWorkspaceContext> {
  const apiKey = getMetadataString(metadata, 'x-api-key');
  const workspaceId = getMetadataString(metadata, 'x-workspace-id');

  if (!apiKey || !workspaceId) {
    throw createGrpcError(
      grpc.status.UNAUTHENTICATED,
      'Missing required x-api-key or x-workspace-id metadata',
    );
  }

  const record = await lookup.findApiKey(apiKey, workspaceId);
  if (!record || record.revoked) {
    throw createGrpcError(grpc.status.UNAUTHENTICATED, 'Invalid or revoked API key');
  }

  if (record.expiresAt && record.expiresAt.getTime() <= Date.now()) {
    throw createGrpcError(grpc.status.UNAUTHENTICATED, 'API key has expired');
  }

  if (record.workspaceId !== workspaceId) {
    throw createGrpcError(
      grpc.status.PERMISSION_DENIED,
      'API key is not authorized for the requested workspace',
    );
  }

  if (record.experience !== 'developer') {
    throw createGrpcError(
      grpc.status.PERMISSION_DENIED,
      'Workspace does not have developer experience enabled for gRPC streaming',
    );
  }

  return {
    workspaceId: record.workspaceId,
    apiKeyId: record.id,
    role: record.role,
    experience: record.experience,
    allowedWalletIds: record.allowedWalletIds ? new Set(record.allowedWalletIds) : null,
    allowedContractIds: record.allowedContractIds ? new Set(record.allowedContractIds) : null,
  };
}

export function isEventInWorkspaceScope(
  event: Record<string, unknown>,
  ctx: GrpcWorkspaceContext,
): boolean {
  if (typeof event.workspaceId === 'string' && event.workspaceId !== ctx.workspaceId) {
    return false;
  }
  if (
    ctx.allowedWalletIds &&
    ctx.allowedWalletIds.size > 0 &&
    typeof event.walletId === 'string' &&
    !ctx.allowedWalletIds.has(event.walletId)
  ) {
    return false;
  }
  if (
    ctx.allowedContractIds &&
    ctx.allowedContractIds.size > 0 &&
    typeof event.contractId === 'string' &&
    !ctx.allowedContractIds.has(event.contractId)
  ) {
    return false;
  }
  return true;
}

export function createResourceExhaustedError(lastEventCursor?: string): GrpcStatusError {
  const trailing = new grpc.Metadata();
  if (lastEventCursor) {
    trailing.set('last_event_cursor', lastEventCursor);
  }
  return createGrpcError(
    grpc.status.RESOURCE_EXHAUSTED,
    'Subscriber backpressure buffer exceeded; reconnect using last_event_cursor',
    trailing,
  );
}

export interface BoundedBackpressureOptions<T> {
  maxSize: number;
  getCursor?: (item: T) => string | undefined;
  write: (item: T) => boolean;
  onOverflow: (err: GrpcStatusError, lastCursor?: string) => void;
}

export class BoundedBackpressureBuffer<T> {
  private readonly buffer: T[] = [];
  private readonly maxSize: number;
  private readonly getCursor: (item: T) => string | undefined;
  private readonly write: (item: T) => boolean;
  private readonly onOverflow: (err: GrpcStatusError, lastCursor?: string) => void;
  private lastCursor: string | undefined;
  private overflowed = false;

  constructor(options: BoundedBackpressureOptions<T>) {
    if (options.maxSize < 1) {
      throw new Error('BoundedBackpressureBuffer maxSize must be >= 1');
    }
    this.maxSize = options.maxSize;
    this.getCursor = options.getCursor ?? (() => undefined);
    this.write = options.write;
    this.onOverflow = options.onOverflow;
  }

  get size(): number {
    return this.buffer.length;
  }

  get lastEventCursor(): string | undefined {
    return this.lastCursor;
  }

  enqueue(item: T): boolean {
    if (this.overflowed) return false;

    const cursor = this.getCursor(item);

    if (this.buffer.length === 0) {
      const ok = this.write(item);
      if (ok) {
        if (cursor) this.lastCursor = cursor;
        return true;
      }
    }

    if (this.buffer.length >= this.maxSize) {
      this.overflowed = true;
      const err = createResourceExhaustedError(this.lastCursor);
      this.onOverflow(err, this.lastCursor);
      return false;
    }

    this.buffer.push(item);
    return true;
  }

  drain(): number {
    if (this.overflowed) return 0;
    let drained = 0;
    while (this.buffer.length > 0) {
      const next = this.buffer[0];
      const ok = this.write(next);
      if (!ok) break;
      this.buffer.shift();
      const cursor = this.getCursor(next);
      if (cursor) this.lastCursor = cursor;
      drained += 1;
    }
    return drained;
  }

  clear(): void {
    this.buffer.length = 0;
  }
}
