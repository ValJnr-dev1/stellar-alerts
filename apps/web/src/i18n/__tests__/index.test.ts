import { describe, it, expect } from "vitest";
import {
  SUPPORTED_LOCALES,
  DEFAULT_LOCALE,
  RTL_LOCALES,
  isRtlLocale,
  getTextDirection,
  translate,
  checkTranslationKeyParity,
  applyDocumentLocaleAttributes,
} from "../index";

describe("i18n core", () => {
  it("supports exactly the five locales required by #1179", () => {
    expect(SUPPORTED_LOCALES).toEqual(["en", "es", "pt-BR", "fr", "ar"]);
  });

  it("defaults to English", () => {
    expect(DEFAULT_LOCALE).toBe("en");
  });

  describe("RTL detection", () => {
    it("flags only Arabic as RTL", () => {
      expect(RTL_LOCALES.has("ar")).toBe(true);
      for (const locale of SUPPORTED_LOCALES) {
        if (locale === "ar") continue;
        expect(isRtlLocale(locale)).toBe(false);
      }
      expect(isRtlLocale("ar")).toBe(true);
    });

    it("maps locale to the correct text direction", () => {
      expect(getTextDirection("ar")).toBe("rtl");
      expect(getTextDirection("en")).toBe("ltr");
      expect(getTextDirection("es")).toBe("ltr");
    });
  });

  describe("translate", () => {
    it("translates a key for each supported locale", () => {
      expect(translate("en", "dashboard.title")).toBe("Dashboard");
      expect(translate("es", "dashboard.title")).toBe("Panel");
      expect(translate("pt-BR", "dashboard.title")).toBe("Painel");
      expect(translate("fr", "dashboard.title")).toBe("Tableau de bord");
      expect(translate("ar", "dashboard.title")).toBe("لوحة التحكم");
    });

    it("interpolates variables into the translated string", () => {
      expect(translate("en", "dashboard.welcome", { name: "Ada" })).toBe(
        "Welcome back, Ada",
      );
      expect(translate("fr", "dashboard.welcome", { name: "Ada" })).toBe(
        "Content de vous revoir, Ada",
      );
    });

    it("falls back to English without throwing for a key absent from a locale catalog", () => {
      // Every shipped locale is complete today (enforced by the parity test
      // below) — `TranslationKey` makes referencing an absent key a compile
      // error for real call sites, so this exercises the runtime fallback
      // path directly via a cast, the way a future partially-translated key
      // addition would hit it before its other catalogs catch up.
      const key = "not.a.real.key" as Parameters<typeof translate>[1];
      expect(translate("es", key)).toBe(key);
      expect(translate("ar", key)).toBe(key);
    });
  });

  describe("checkTranslationKeyParity (#1179 CI parity check)", () => {
    it("reports zero missing keys for every supported locale", () => {
      const results = checkTranslationKeyParity();
      expect(results).toHaveLength(SUPPORTED_LOCALES.length);
      for (const result of results) {
        expect(result.missingKeys).toEqual([]);
      }
    });
  });

  describe("applyDocumentLocaleAttributes", () => {
    it('sets dir="rtl" and lang="ar" for Arabic', () => {
      const calls: Array<[string, string]> = [];
      const fakeElement = {
        setAttribute: (name: string, value: string) =>
          calls.push([name, value]),
      };
      applyDocumentLocaleAttributes(fakeElement, "ar");
      expect(calls).toContainEqual(["dir", "rtl"]);
      expect(calls).toContainEqual(["lang", "ar"]);
    });

    it('sets dir="ltr" and lang="fr" for French', () => {
      const calls: Array<[string, string]> = [];
      const fakeElement = {
        setAttribute: (name: string, value: string) =>
          calls.push([name, value]),
      };
      applyDocumentLocaleAttributes(fakeElement, "fr");
      expect(calls).toContainEqual(["dir", "ltr"]);
      expect(calls).toContainEqual(["lang", "fr"]);
    });
  });
});
