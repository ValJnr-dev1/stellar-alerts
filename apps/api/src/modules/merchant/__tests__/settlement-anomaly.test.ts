import { describe, expect, it } from 'vitest';
import { Prisma } from '../../../../generated/prisma/client';
import { classifySettlement } from '../settlement-anomaly.service';

const decimal = (value: string) => new Prisma.Decimal(value);

describe('settlement discrepancies', () => {
  const classify = (received: string, incoming: string, paid = false, late = false) =>
    classifySettlement(decimal('100'), decimal(received), decimal(incoming), decimal('0.05'), paid, late);

  it('accepts the exact dust boundaries and reports a one-stroop excess', () => {
    expect(classify('0', '99.95')).toMatchObject({ code: null, paid: true });
    expect(classify('0', '100.05')).toMatchObject({ code: null, paid: true });
    const under = classify('0', '99.9499999');
    expect(under.code).toBe('UNDERPAID');
    expect(under.delta.toFixed(7)).toBe('0.0500001');
    const over = classify('0', '100.0500001');
    expect(over.code).toBe('OVERPAID');
    expect(over.delta.toFixed(7)).toBe('0.0500001');
  });

  it('accumulates partial payments, then preserves the settled total on duplicate memo reuse', () => {
    const partial = classify('0', '33.3333333');
    const paid = classify(partial.total.toString(), '66.6666667');
    expect(paid).toMatchObject({ code: null, paid: true });
    const duplicate = classify(paid.total.toString(), '10', true);
    expect(duplicate.code).toBe('DUPLICATE_MEMO');
    expect(duplicate.total.toString()).toBe('100');
  });

  it('does not credit a late payment', () => {
    expect(classify('40', '60', false, true)).toMatchObject({
      code: 'LATE_SETTLEMENT', paid: false, total: decimal('40'),
    });
  });
});
