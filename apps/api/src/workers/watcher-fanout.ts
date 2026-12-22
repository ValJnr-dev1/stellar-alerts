import { prisma } from '../lib/prisma';

export interface IngestedLedgerEvent {
  publicKey: string;
  pagingToken: string;
  txHash: string;
  amount: string;
  assetCode: string;
}

export interface FanoutNotification {
  workspaceId: string;
  subscriptionId: string;
  publicKey: string;
  label: string | null;
  tags: string[];
  txHash: string;
  amount: string;
  assetCode: string;
}

/**
 * Fan out a single ingested Horizon event for a shared `MonitoredAddress`
 * to every subscribed workspace in isolation, advancing the shared cursor once.
 */
export async function fanOutAddressEvent(
  event: IngestedLedgerEvent,
  dispatch: (notification: FanoutNotification) => Promise<void>
): Promise<{ deliveredCount: number }> {
  const monitored = await prisma.monitoredAddress.findUnique({
    where: { publicKey: event.publicKey },
    include: { subscriptions: true },
  });

  if (!monitored) {
    return { deliveredCount: 0 };
  }

  let deliveredCount = 0;
  for (const sub of monitored.subscriptions) {
    await dispatch({
      workspaceId: sub.workspaceId,
      subscriptionId: sub.id,
      publicKey: event.publicKey,
      label: sub.label,
      tags: sub.tags,
      txHash: event.txHash,
      amount: event.amount,
      assetCode: event.assetCode,
    });
    deliveredCount += 1;
  }

  await prisma.monitoredAddress.update({
    where: { id: monitored.id },
    data: {
      lastCursor: event.pagingToken,
      lastSyncedAt: new Date(),
    },
  });

  return { deliveredCount };
}
