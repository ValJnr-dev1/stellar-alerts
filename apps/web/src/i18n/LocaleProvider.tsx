"use client";

/**
 * Locale context/provider for #1179: holds the active locale, persists the
 * user's choice, and keeps `<html dir lang>` in sync so RTL layout mirroring
 * (Arabic) applies automatically without a page reload.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  applyDocumentLocaleAttributes,
  DEFAULT_LOCALE,
  getTextDirection,
  SUPPORTED_LOCALES,
  translate,
  type Locale,
  type TranslationKey,
} from "./index";

const STORAGE_KEY = "stellar-alerts:locale";

export interface LocaleContextValue {
  locale: Locale;
  direction: "rtl" | "ltr";
  setLocale: (locale: Locale) => void;
}

const LocaleContext = createContext<LocaleContextValue | null>(null);

function isSupportedLocale(value: string | null): value is Locale {
  return (
    value !== null && (SUPPORTED_LOCALES as readonly string[]).includes(value)
  );
}

function readPersistedLocale(): Locale | null {
  if (typeof window === "undefined") return null;
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    return isSupportedLocale(stored) ? stored : null;
  } catch {
    // localStorage can throw in restricted/sandboxed contexts; fall through to default.
    return null;
  }
}

export interface LocaleProviderProps {
  children: ReactNode;
  /** Overrides the initial locale (e.g. from a cookie read during SSR). Falls back to the persisted or default locale. */
  initialLocale?: Locale;
}

export function LocaleProvider({
  children,
  initialLocale,
}: LocaleProviderProps) {
  const [locale, setLocaleState] = useState<Locale>(
    () => initialLocale ?? readPersistedLocale() ?? DEFAULT_LOCALE,
  );

  useEffect(() => {
    applyDocumentLocaleAttributes(document.documentElement, locale);
  }, [locale]);

  const setLocale = useCallback((next: Locale) => {
    setLocaleState(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // Persisting is best-effort; the in-memory locale change still applies.
    }
  }, []);

  const value = useMemo<LocaleContextValue>(
    () => ({ locale, direction: getTextDirection(locale), setLocale }),
    [locale, setLocale],
  );

  return (
    <LocaleContext.Provider value={value}>{children}</LocaleContext.Provider>
  );
}

export function useLocale(): LocaleContextValue {
  const context = useContext(LocaleContext);
  if (!context) {
    throw new Error("useLocale must be used within a <LocaleProvider>.");
  }
  return context;
}

/**
 * Type-safe translation hook. `t("some.key")` only compiles for a key that
 * exists in the English reference catalog (see `TranslationKey` in `./index`).
 */
export function useTranslations() {
  const { locale } = useLocale();

  const t = useCallback(
    (key: TranslationKey, variables?: Record<string, string | number>) =>
      translate(locale, key, variables),
    [locale],
  );

  return { t, locale };
}
