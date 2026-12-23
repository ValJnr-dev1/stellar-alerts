import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { ReactNode } from "react";
import { LocaleProvider, useLocale, useTranslations } from "../LocaleProvider";

const STORAGE_KEY = "stellar-alerts:locale";

function wrapper({ children }: { children: ReactNode }) {
  return <LocaleProvider>{children}</LocaleProvider>;
}

afterEach(() => {
  window.localStorage.removeItem(STORAGE_KEY);
  document.documentElement.removeAttribute("dir");
  document.documentElement.removeAttribute("lang");
});

describe("LocaleProvider / useLocale (#1179 RTL dir switch)", () => {
  it("defaults to English with an ltr document direction", () => {
    const { result } = renderHook(() => useLocale(), { wrapper });
    expect(result.current.locale).toBe("en");
    expect(result.current.direction).toBe("ltr");
    expect(document.documentElement.getAttribute("dir")).toBe("ltr");
    expect(document.documentElement.getAttribute("lang")).toBe("en");
  });

  it('toggles <html dir="rtl" lang="ar"> when Arabic is selected', () => {
    const { result } = renderHook(() => useLocale(), { wrapper });

    act(() => {
      result.current.setLocale("ar");
    });

    expect(result.current.locale).toBe("ar");
    expect(result.current.direction).toBe("rtl");
    expect(document.documentElement.getAttribute("dir")).toBe("rtl");
    expect(document.documentElement.getAttribute("lang")).toBe("ar");
  });

  it("switches back to ltr when leaving Arabic for another locale", () => {
    const { result } = renderHook(() => useLocale(), { wrapper });

    act(() => result.current.setLocale("ar"));
    expect(document.documentElement.getAttribute("dir")).toBe("rtl");

    act(() => result.current.setLocale("fr"));
    expect(document.documentElement.getAttribute("dir")).toBe("ltr");
    expect(document.documentElement.getAttribute("lang")).toBe("fr");
  });

  it("persists the chosen locale to localStorage and rehydrates it on next mount", () => {
    const first = renderHook(() => useLocale(), { wrapper });
    act(() => first.result.current.setLocale("pt-BR"));
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe("pt-BR");

    const second = renderHook(() => useLocale(), { wrapper });
    expect(second.result.current.locale).toBe("pt-BR");
  });

  it("throws a clear error when useLocale is called outside the provider", () => {
    expect(() => renderHook(() => useLocale())).toThrow(
      /useLocale must be used within/,
    );
  });
});

describe("useTranslations", () => {
  it("translates according to the active locale and updates after switching", () => {
    const { result } = renderHook(
      () => {
        const locale = useLocale();
        const translations = useTranslations();
        return { locale, translations };
      },
      { wrapper },
    );

    expect(result.current.translations.t("dashboard.title")).toBe("Dashboard");

    act(() => result.current.locale.setLocale("es"));
    expect(result.current.translations.t("dashboard.title")).toBe("Panel");
  });
});
