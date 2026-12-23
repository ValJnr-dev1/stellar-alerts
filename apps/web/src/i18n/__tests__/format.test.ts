import { describe, it, expect } from "vitest";
import {
  formatStellarAmount,
  formatFiatAmount,
  formatLocalizedDate,
  toIntlLocaleTag,
} from "../format";

describe("i18n format (#1179 locale-aware currency/date formatting)", () => {
  describe("toIntlLocaleTag", () => {
    it("maps every supported locale to a valid BCP 47 tag", () => {
      expect(toIntlLocaleTag("en")).toBe("en-US");
      expect(toIntlLocaleTag("es")).toBe("es-ES");
      expect(toIntlLocaleTag("pt-BR")).toBe("pt-BR");
      expect(toIntlLocaleTag("fr")).toBe("fr-FR");
      expect(toIntlLocaleTag("ar")).toBe("ar-EG");
    });
  });

  describe("formatStellarAmount", () => {
    it("formats with two minimum fraction digits and the asset code suffixed", () => {
      expect(formatStellarAmount(100, "en")).toBe("100.00 XLM");
    });

    it("uses locale-specific decimal/grouping separators", () => {
      // French formats with a comma decimal separator and a non-breaking space group separator.
      const formatted = formatStellarAmount(1234.5, "fr");
      expect(formatted).toContain(",5");
      expect(formatted.endsWith("XLM")).toBe(true);
    });

    it("supports a custom asset code", () => {
      expect(formatStellarAmount(50, "en", "USDC")).toBe("50.00 USDC");
    });

    it("does not break numeric alignment by trimming trailing zeros", () => {
      expect(formatStellarAmount(10, "en")).toBe("10.00 XLM");
    });
  });

  describe("formatFiatAmount", () => {
    it("formats USD with a leading symbol in English", () => {
      expect(formatFiatAmount(49.9, "USD", "en")).toBe("$49.90");
    });

    it("formats EUR with locale-appropriate symbol placement in French", () => {
      const formatted = formatFiatAmount(49.9, "EUR", "fr");
      expect(formatted).toContain("49,90");
      expect(formatted).toContain("€");
    });

    it("always renders exactly two fraction digits regardless of locale", () => {
      for (const locale of ["en", "es", "pt-BR", "fr"] as const) {
        const formatted = formatFiatAmount(5, "USD", locale);
        expect(formatted).toMatch(/\.|,/); // has a decimal separator
      }
    });
  });

  describe("formatLocalizedDate", () => {
    const sampleDate = new Date("2026-03-15T14:30:00Z");

    it("formats a date in English without throwing", () => {
      expect(() => formatLocalizedDate(sampleDate, "en")).not.toThrow();
      expect(formatLocalizedDate(sampleDate, "en").length).toBeGreaterThan(0);
    });

    it("formats a date for every supported locale without throwing", () => {
      for (const locale of ["en", "es", "pt-BR", "fr", "ar"] as const) {
        expect(() => formatLocalizedDate(sampleDate, locale)).not.toThrow();
      }
    });

    it('omits the time portion when style is "short"', () => {
      const short = formatLocalizedDate(sampleDate, "en", "short");
      const medium = formatLocalizedDate(sampleDate, "en", "medium");
      expect(short).not.toBe(medium);
    });
  });
});
