/**
 * Freelancer invoice memo classifier (#1080)
 *
 * Stellar's transaction memo field arrives as unformatted raw text. This
 * turns it into a normalized invoice reference (`INV-104`) plus a
 * deterministic category (`Retainer` / `Milestone` / `Untagged`), so the
 * Personal payment feed and its CSV export can filter and label incoming
 * payments without the user re-reading every raw memo by hand.
 */

export type MemoCategory = 'Retainer' | 'Milestone' | 'Untagged';

export interface MemoClassification {
  /** Normalized invoice reference (`INV-104`), or `null` if none was found. */
  invoiceRef: string | null;
  /** Keyword-based category. Independent of whether an invoice ref was found. */
  category: MemoCategory;
}

// Matches "INV #1042", "INV-104", "INV104", "inv # 9" -- an "INV" token,
// optional separator, then a run of digits.
const INV_PREFIX_PATTERN = /\bINV\b[\s#\-]*?(\d+)/i;
// Matches "Invoice #88", "Invoice 88", "Invoice-88".
const INVOICE_WORD_PATTERN = /\bInvoice\b[\s#\-]*?(\d+)/i;

const RETAINER_PATTERN = /\bretainer\b/i;
const MILESTONE_PATTERN = /\bmilestone\b/i;

/**
 * Extracts a normalized `INV-<digits>` reference from a raw memo, or `null`
 * if the memo doesn't contain a recognizable invoice number. Never throws:
 * a `null`/`undefined`/empty/whitespace-only memo simply yields `null`.
 */
export function extractInvoiceRef(memo: string | null | undefined): string | null {
  if (typeof memo !== 'string') return null;
  const trimmed = memo.trim();
  if (!trimmed) return null;

  const match = INV_PREFIX_PATTERN.exec(trimmed) ?? INVOICE_WORD_PATTERN.exec(trimmed);
  if (!match) return null;

  return `INV-${match[1]}`;
}

/**
 * Categorizes a memo by keyword, independent of whether it also carries an
 * invoice reference: a memo can be tagged `Retainer`/`Milestone` with or
 * without a parseable `INV-...` reference, and a memo with neither keyword
 * is `Untagged` even if it does carry a reference number.
 */
export function categorizeMemo(memo: string | null | undefined): MemoCategory {
  if (typeof memo !== 'string') return 'Untagged';
  if (RETAINER_PATTERN.test(memo)) return 'Retainer';
  if (MILESTONE_PATTERN.test(memo)) return 'Milestone';
  return 'Untagged';
}

/** Classifies a raw memo into its normalized invoice reference and category. */
export function classifyMemo(memo: string | null | undefined): MemoClassification {
  return {
    invoiceRef: extractInvoiceRef(memo),
    category: categorizeMemo(memo),
  };
}

/** `true` when a memo is missing or blank -- the "Missing Memo" filter state. */
export function isMissingMemo(memo: string | null | undefined): boolean {
  return typeof memo !== 'string' || memo.trim().length === 0;
}
