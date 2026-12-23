import * as grpc from '@grpc/grpc-js';
import { describe, expect, it } from 'vitest';
import {
  authenticateGrpcMetadata,
  BoundedBackpressureBuffer,
  GrpcApiKeyLookup,
  GrpcStatusError,
  isEventInWorkspaceScope,
} from '../grpc-workspace-auth';

const mockLookup: GrpcApiKeyLookup = {
  async findApiKey(rawKey: string) {
    if (rawKey === 'dev-key-1') {
      return {
        id: 'key-1',
        workspaceId: 'ws-dev',
        role: 'admin',
        experience: 'developer',
        allowedWalletIds: ['wallet-1'],
        allowedContractIds: ['CABC123'],
      };
    }
    if (rawKey === 'treasury-key-1') {
      return {
        id: 'key-2',
        workspaceId: 'ws-treasury',
        role: 'admin',
        experience: 'treasury',
      };
    }
    return null;
  },
};

describe('gRPC workspace metadata auth & backpressure (#1116)', () => {
  it('rejects missing x-api-key or x-workspace-id with UNAUTHENTICATED', async () => {
    const md = new grpc.Metadata();
    md.set('x-api-key', 'dev-key-1');

    await expect(authenticateGrpcMetadata(md, mockLookup)).rejects.toMatchObject({
      code: grpc.status.UNAUTHENTICATED,
    });
  });

  it('rejects non-developer experience with PERMISSION_DENIED', async () => {
    const md = new grpc.Metadata();
    md.set('x-api-key', 'treasury-key-1');
    md.set('x-workspace-id', 'ws-treasury');

    await expect(authenticateGrpcMetadata(md, mockLookup)).rejects.toMatchObject({
      code: grpc.status.PERMISSION_DENIED,
    });
  });

  it('rejects mismatched workspace id with PERMISSION_DENIED', async () => {
    const md = new grpc.Metadata();
    md.set('x-api-key', 'dev-key-1');
    md.set('x-workspace-id', 'ws-other');

    await expect(authenticateGrpcMetadata(md, mockLookup)).rejects.toMatchObject({
      code: grpc.status.PERMISSION_DENIED,
    });
  });

  it('authenticates valid developer key and enforces workspace event scope', async () => {
    const md = new grpc.Metadata();
    md.set('x-api-key', 'dev-key-1');
    md.set('x-workspace-id', 'ws-dev');

    const ctx = await authenticateGrpcMetadata(md, mockLookup);
    expect(ctx.workspaceId).toBe('ws-dev');
    expect(ctx.experience).toBe('developer');

    expect(
      isEventInWorkspaceScope({ workspaceId: 'ws-dev', walletId: 'wallet-1' }, ctx),
    ).toBe(true);
    expect(
      isEventInWorkspaceScope({ workspaceId: 'ws-other', walletId: 'wallet-1' }, ctx),
    ).toBe(false);
    expect(
      isEventInWorkspaceScope({ workspaceId: 'ws-dev', walletId: 'wallet-2' }, ctx),
    ).toBe(false);
  });

  it('buffers slow consumers and emits RESOURCE_EXHAUSTED with last_event_cursor on overflow', () => {
    let writable = true;
    const written: Array<{ id: number; cursor: string }> = [];
    let overflowErr: GrpcStatusError | null = null;

    const buf = new BoundedBackpressureBuffer<{ id: number; cursor: string }>({
      maxSize: 2,
      getCursor: (item) => item.cursor,
      write: (item) => {
        if (!writable) return false;
        written.push(item);
        return true;
      },
      onOverflow: (err) => {
        overflowErr = err;
      },
    });

    expect(buf.enqueue({ id: 1, cursor: 'cur-1' })).toBe(true);
    expect(written).toHaveLength(1);

    writable = false;
    expect(buf.enqueue({ id: 2, cursor: 'cur-2' })).toBe(true);
    expect(buf.enqueue({ id: 3, cursor: 'cur-3' })).toBe(true);
    expect(buf.size).toBe(2);

    // Next enqueue overflows maxSize=2
    expect(buf.enqueue({ id: 4, cursor: 'cur-4' })).toBe(false);
    expect(overflowErr).not.toBeNull();
    expect(overflowErr!.code).toBe(grpc.status.RESOURCE_EXHAUSTED);
    expect(overflowErr!.metadata?.get('last_event_cursor')).toEqual(['cur-1']);
  });
});
