/**
 * Type-safe i18n core (#1179).
 *
 * Supports English, Spanish, Brazilian Portuguese, French, and Arabic (with
 * RTL layout mirroring). `TranslationKey` is derived from the English
 * catalog, so referencing a key that doesn't exist in `en.json` is a
 * TypeScript compile error in any caller — "compile-time missing-key
 * checking" from the issue's acceptance criteria, achieved without a codegen
 * step.
 */

import en from "./locales/en.json";
import es from "./locales/es.json";
import ptBR from "./locales/pt-BR.json";
import fr from "./locales/fr.json";
import ar from "./locales/ar.json";

export const SUPPORTED_LOCALES = ["en", "es", "pt-BR", "fr", "ar"] as const;
export type Locale = (typeof SUPPORTED_LOCALES)[number];

export const DEFAULT_LOCALE: Locale = "en";

export const RTL_LOCALES: ReadonlySet<Locale> = new Set(["ar"]);

export function isRtlLocale(locale: Locale): boolean {
  return RTL_LOCALES.has(locale);
}

export function getTextDirection(locale: Locale): "rtl" | "ltr" {
  return isRtlLocale(locale) ? "rtl" : "ltr";
}

/** English is the reference catalog: every other locale's keys are checked against it. */
export type TranslationCatalog = typeof en;
export type TranslationKey = keyof TranslationCatalog;

const CATALOGS: Record<Locale, Partial<TranslationCatalog>> = {
  en,
  es,
  "pt-BR": ptBR,
  fr,
  ar,
};

function interpolate(
  template: string,
  variables?: Record<string, string | number>,
): string {
  if (!variables) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(variables, name)
      ? String(variables[name])
      : match,
  );
}

/**
 * Translate a key for the given locale, falling back to English for a key
 * missing from that locale's catalog (never throws, never shows a raw key to
 * the user unless even English is missing it, which `TranslationKey` makes
 * a compile-time impossibility for static call sites).
 */
export function translate(
  locale: Locale,
  key: TranslationKey,
  variables?: Record<string, string | number>,
): string {
  const value = CATALOGS[locale]?.[key] ?? en[key] ?? key;
  return interpolate(value, variables);
}

export interface LocaleCatalogParity {
  locale: Locale;
  missingKeys: TranslationKey[];
}

/**
 * Compare every locale's catalog against the English reference catalog and
 * report any keys missing from it. Used by the CI parity test (and useful
 * as a standalone lint/check script).
 */
export function checkTranslationKeyParity(): LocaleCatalogParity[] {
  const referenceKeys = Object.keys(en) as TranslationKey[];

  return SUPPORTED_LOCALES.map((locale) => {
    const catalog = CATALOGS[locale];
    const missingKeys = referenceKeys.filter((key) => !(key in catalog));
    return { locale, missingKeys };
  });
}

/**
 * Apply the locale's direction/lang attributes to a document element
 * (normally `document.documentElement`). Framework-agnostic so it can be
 * called from a `useEffect` in a provider, or directly in a non-React
 * context (e.g. a service worker or SSR document shell).
 */
export function applyDocumentLocaleAttributes(
  element: Pick<HTMLElement, "setAttribute">,
  locale: Locale,
): void {
  element.setAttribute("dir", getTextDirection(locale));
  element.setAttribute("lang", locale);
}

export { en, es, ptBR, fr, ar };
