import { describe, expect, it } from 'vitest';
import { formatAccountingCsv, neutralizeFormula } from '../accounting-formats.service';

const payment = {
  receivedAt: new Date('2026-03-07T18:25:00.000Z'),
  amount: '12345678901234567890.1234567',
  asset: 'USDC',
  memo: 'Invoice "A", March',
  fromAddress: 'GABC123',
  txHash: 'abc123',
};

describe('accounting CSV formatters', () => {
  it('writes the exact Xero bank-feed headers and formats dates as DD/MM/YYYY', () => {
    const csv = formatAccountingCsv([payment], 'xero');
    expect(csv.split('\r\n')[0]).toBe('*Date,*Amount,Payee,Description,Reference');
    expect(csv).toContain('07/03/2026,12345678901234567890.1234567,GABC123,"Invoice ""A"", March",abc123');
  });

  it('writes the QuickBooks Online import columns and preserves decimal precision', () => {
    const csv = formatAccountingCsv([payment], 'quickbooks');
    expect(csv.split('\r\n')[0]).toBe('Date,Description,Amount');
    expect(csv).toContain('03/07/2026,"Invoice ""A"", March",12345678901234567890.1234567');
  });

  it('provides a standard CSV preset', () => {
    expect(formatAccountingCsv([payment], 'standard').split('\r\n')[0])
      .toBe('Date,Amount,Payee,Description,Reference,Asset');
  });

  it.each(['=', '+', '-', '@', '\t', '\r', '  =', '\n@'])('neutralizes a memo beginning with %j', (prefix) => {
    for (const format of ['quickbooks', 'xero', 'standard'] as const) {
      const csv = formatAccountingCsv([{ ...payment, memo: `${prefix}1+1` }], format);
      expect(csv).toContain(`'${prefix}1+1`);
    }
  });

  it('neutralizes formula-like payees and asset values too', () => {
    const csv = formatAccountingCsv([{
      ...payment,
      fromAddress: '  =HYPERLINK("bad")',
      asset: '+CMD',
    }], 'standard');
    expect(csv).toContain("'  =HYPERLINK(");
    expect(csv).toContain("'+CMD");
  });

  it('returns headers and a CRLF terminator for an empty export', () => {
    expect(formatAccountingCsv([], 'xero')).toBe('*Date,*Amount,Payee,Description,Reference\r\n');
  });

  it('does not alter safe values and handles null memos', () => {
    expect(neutralizeFormula('ordinary memo')).toBe('ordinary memo');
    const csv = formatAccountingCsv([{ ...payment, memo: null }], 'quickbooks');
    expect(csv).toContain('GABC123');
  });

  it('quotes cells containing commas, quotes, and line breaks per RFC 4180', () => {
    const csv = formatAccountingCsv([{ ...payment, memo: 'first line\nsecond "line"' }], 'quickbooks');
    expect(csv).toContain('"first line\nsecond ""line"""');
  });
});
