import { Prisma } from '../../../generated/prisma/client';

export function classifySettlement(
  expected: Prisma.Decimal,
  previouslyReceived: Prisma.Decimal,
  incoming: Prisma.Decimal,
  tolerance: Prisma.Decimal,
  alreadyPaid: boolean,
  late: boolean,
) {
  const total = previouslyReceived.plus(incoming);
  const delta = total.minus(expected);
  if (alreadyPaid) return { code: 'DUPLICATE_MEMO', delta: incoming, total: previouslyReceived, paid: true };
  if (late) return { code: 'LATE_SETTLEMENT', delta, total: previouslyReceived, paid: false };
  if (delta.lt(tolerance.negated())) return { code: 'UNDERPAID', delta: delta.abs(), total, paid: false };
  if (delta.gt(tolerance)) return { code: 'OVERPAID', delta, total, paid: true };
  return { code: null, delta, total, paid: true };
}
