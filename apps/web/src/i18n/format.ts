/**
 * Locale-aware number, currency, and date formatting (#1179).
 *
 * Wraps `Intl.NumberFormat`/`Intl.DateTimeFormat` so Stellar amounts, fiat FX
 * values, and timestamps render according to the active user locale instead
 * of the browser's ambient default — while keeping fixed-width numeric
 * alignment (fixed fraction digits, non-`narrowSymbol` currency style) so
 * tabular displays (transaction lists, receipts) don't jitter between rows.
 */

import type { Locale } from "./index";

/** Maps our app locale codes to full BCP 47 tags `Intl` expects (`pt-BR`/`ar` already are). */
const INTL_LOCALE_TAG: Record<Locale, string> = {
  en: "en-US",
  es: "es-ES",
  "pt-BR": "pt-BR",
  fr: "fr-FR",
  ar: "ar-EG",
};

export function toIntlLocaleTag(locale: Locale): string {
  return INTL_LOCALE_TAG[locale];
}

/**
 * Format a native Stellar asset amount (XLM, or a Stellar-issued asset) for
 * display. Not a currency format — Stellar assets aren't ISO 4217 codes — but
 * still locale-aware for digit grouping/decimal separators.
 */
export function formatStellarAmount(
  amount: number,
  locale: Locale,
  assetCode = "XLM",
): string {
  const formatted = new Intl.NumberFormat(toIntlLocaleTag(locale), {
    minimumFractionDigits: 2,
    maximumFractionDigits: 7,
  }).format(amount);
  return `${formatted} ${assetCode}`;
}

/** Format a fiat FX value (USD, EUR, GBP, ...) using the active locale's grouping/symbol placement. */
export function formatFiatAmount(
  amount: number,
  currencyCode: string,
  locale: Locale,
): string {
  return new Intl.NumberFormat(toIntlLocaleTag(locale), {
    style: "currency",
    currency: currencyCode,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amount);
}

export type DateStyle = "short" | "medium" | "long";

/** Format a timestamp (receipt date, alert time) for the active locale. */
export function formatLocalizedDate(
  date: Date,
  locale: Locale,
  style: DateStyle = "medium",
): string {
  return new Intl.DateTimeFormat(toIntlLocaleTag(locale), {
    dateStyle: style,
    timeStyle: style === "short" ? undefined : "short",
  }).format(date);
}
