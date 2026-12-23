export type AccountingExportFormat = 'quickbooks' | 'xero' | 'standard';

export interface AccountingPayment {
  receivedAt: Date | string;
  amount: string | number | { toString(): string };
  asset: string;
  memo?: string | null;
  fromAddress: string;
  txHash: string;
}

/** Neutralize spreadsheet formulas, including formulas preceded by whitespace. */
export function neutralizeFormula(value: unknown): string {
  const text = value == null ? '' : String(value);
  // Spreadsheet applications may ignore leading whitespace before formula
  // markers. Tabs and carriage returns at the beginning are dangerous too.
  return /^[\t\r]/.test(text) || /^[\u0000-\u0020]*[=+\-@]/.test(text)
    ? `'${text}`
    : text;
}

/** RFC 4180 cell escaping. All rows are emitted with CRLF line endings. */
function csvCell(value: unknown): string {
  const text = String(value ?? '');
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function formatDate(value: Date | string, format: AccountingExportFormat): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError('Invalid payment date');
  const day = String(date.getUTCDate()).padStart(2, '0');
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const year = date.getUTCFullYear();
  if (format === 'xero') return `${day}/${month}/${year}`;
  if (format === 'quickbooks') return `${month}/${day}/${year}`;
  return `${year}-${month}-${day}`;
}

function row(values: unknown[]): string {
  return values.map(csvCell).join(',');
}

/**
 * Produces import-ready bank-feed CSV. Decimal amounts are deliberately kept
 * as strings so JavaScript floating-point conversion cannot lose precision.
 */
export function formatAccountingCsv(
  payments: readonly AccountingPayment[],
  format: AccountingExportFormat,
): string {
  let headers: string[];
  let rows: string[][];

  if (format === 'xero') {
    headers = ['*Date', '*Amount', 'Payee', 'Description', 'Reference'];
    rows = payments.map((payment) => [
      formatDate(payment.receivedAt, format),
      String(payment.amount),
      neutralizeFormula(payment.fromAddress),
      neutralizeFormula(payment.memo ?? ''),
      neutralizeFormula(payment.txHash),
    ]);
  } else if (format === 'quickbooks') {
    headers = ['Date', 'Description', 'Amount'];
    rows = payments.map((payment) => [
      formatDate(payment.receivedAt, format),
      neutralizeFormula(payment.memo ?? `Payment from ${payment.fromAddress}`),
      String(payment.amount),
    ]);
  } else {
    headers = ['Date', 'Amount', 'Payee', 'Description', 'Reference', 'Asset'];
    rows = payments.map((payment) => [
      formatDate(payment.receivedAt, format),
      String(payment.amount),
      neutralizeFormula(payment.fromAddress),
      neutralizeFormula(payment.memo ?? ''),
      neutralizeFormula(payment.txHash),
      neutralizeFormula(payment.asset),
    ]);
  }

  return [row(headers), ...rows.map(row)].join('\r\n') + '\r\n';
}
