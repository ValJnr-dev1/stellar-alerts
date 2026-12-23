import { describe, it, expect, vi } from "vitest";
import {
  verifyDomainOwnership,
  verifySpfAlignment,
  verifyDkim,
  verifyDmarc,
  runFullDomainVerification,
  type TxtResolver,
} from "../dns-verifier";

/** Builds a fake TXT resolver keyed by exact hostname, returning records already in dns.resolveTxt's chunked shape. */
function fakeResolver(records: Record<string, string[]>): TxtResolver {
  return async (hostname: string) => {
    if (!(hostname in records)) {
      const err: any = new Error(`queryTxt ENOTFOUND ${hostname}`);
      err.code = "ENOTFOUND";
      throw err;
    }
    return records[hostname].map((record) => [record]);
  };
}

describe("dns-verifier", () => {
  describe("verifyDomainOwnership", () => {
    it("verifies when the TXT token matches exactly", async () => {
      const resolver = fakeResolver({
        "_stellar-alerts-verification.example.com": ["abc123token"],
      });
      const result = await verifyDomainOwnership(
        "example.com",
        "abc123token",
        resolver,
      );
      expect(result.verified).toBe(true);
    });

    it("tolerates surrounding whitespace in the published token", async () => {
      const resolver = fakeResolver({
        "_stellar-alerts-verification.example.com": ["  abc123token  "],
      });
      const result = await verifyDomainOwnership(
        "example.com",
        "abc123token",
        resolver,
      );
      expect(result.verified).toBe(true);
    });

    it("fails when the record is missing", async () => {
      const resolver = fakeResolver({});
      const result = await verifyDomainOwnership(
        "example.com",
        "abc123token",
        resolver,
      );
      expect(result.verified).toBe(false);
      expect(result.reason).toMatch(/no ownership verification/i);
    });

    it("fails when the token does not match", async () => {
      const resolver = fakeResolver({
        "_stellar-alerts-verification.example.com": ["wrong-token"],
      });
      const result = await verifyDomainOwnership(
        "example.com",
        "abc123token",
        resolver,
      );
      expect(result.verified).toBe(false);
      expect(result.reason).toMatch(/does not match/i);
    });
  });

  describe("verifySpfAlignment", () => {
    it("verifies when the SPF record includes the expected sender", async () => {
      const resolver = fakeResolver({
        "example.com": ["v=spf1 include:mail.stelaralerts.app ~all"],
      });
      const result = await verifySpfAlignment(
        "example.com",
        "mail.stelaralerts.app",
        resolver,
      );
      expect(result.verified).toBe(true);
    });

    it("fails when there is no SPF record at all", async () => {
      const resolver = fakeResolver({
        "example.com": ["some-unrelated-txt-record"],
      });
      const result = await verifySpfAlignment(
        "example.com",
        "mail.stelaralerts.app",
        resolver,
      );
      expect(result.verified).toBe(false);
      expect(result.reason).toMatch(/no spf/i);
    });

    it("fails when an SPF record exists but omits the required include", async () => {
      const resolver = fakeResolver({
        "example.com": ["v=spf1 include:_spf.google.com ~all"],
      });
      const result = await verifySpfAlignment(
        "example.com",
        "mail.stelaralerts.app",
        resolver,
      );
      expect(result.verified).toBe(false);
      expect(result.record).toContain("_spf.google.com");
    });

    it("is case-insensitive when matching v=spf1 and the include target", async () => {
      const resolver = fakeResolver({
        "example.com": ["V=SPF1 INCLUDE:MAIL.STELARALERTS.APP ~all"],
      });
      const result = await verifySpfAlignment(
        "example.com",
        "mail.stelaralerts.app",
        resolver,
      );
      expect(result.verified).toBe(true);
    });
  });

  describe("verifyDkim", () => {
    it("verifies when a well-formed DKIM record with a public key is present", async () => {
      const resolver = fakeResolver({
        "selector1._domainkey.example.com": [
          "v=DKIM1; k=rsa; p=MIGfMA0GCSq...",
        ],
      });
      const result = await verifyDkim("example.com", "selector1", resolver);
      expect(result.verified).toBe(true);
      expect(result.publicKeyPresent).toBe(true);
    });

    it("fails when no DKIM record exists for the selector", async () => {
      const resolver = fakeResolver({});
      const result = await verifyDkim("example.com", "selector1", resolver);
      expect(result.verified).toBe(false);
      expect(result.publicKeyPresent).toBe(false);
    });

    it("fails when the DKIM record has an empty public key (revoked)", async () => {
      const resolver = fakeResolver({
        "selector1._domainkey.example.com": ["v=DKIM1; k=rsa; p="],
      });
      const result = await verifyDkim("example.com", "selector1", resolver);
      expect(result.verified).toBe(false);
      expect(result.reason).toMatch(/revoked/i);
    });
  });

  describe("verifyDmarc", () => {
    it("verifies an enforcing (quarantine) policy", async () => {
      const resolver = fakeResolver({
        "_dmarc.example.com": [
          "v=DMARC1; p=quarantine; rua=mailto:dmarc@example.com",
        ],
      });
      const result = await verifyDmarc("example.com", resolver);
      expect(result.verified).toBe(true);
      expect(result.policy).toBe("quarantine");
    });

    it("verifies an enforcing (reject) policy", async () => {
      const resolver = fakeResolver({
        "_dmarc.example.com": ["v=DMARC1; p=reject;"],
      });
      const result = await verifyDmarc("example.com", resolver);
      expect(result.verified).toBe(true);
      expect(result.policy).toBe("reject");
    });

    it('parses but does not fully verify a "p=none" policy', async () => {
      const resolver = fakeResolver({
        "_dmarc.example.com": ["v=DMARC1; p=none;"],
      });
      const result = await verifyDmarc("example.com", resolver);
      expect(result.verified).toBe(false);
      expect(result.policy).toBe("none");
      expect(result.reason).toMatch(/not enforcing/i);
    });

    it("fails when there is no DMARC record", async () => {
      const resolver = fakeResolver({});
      const result = await verifyDmarc("example.com", resolver);
      expect(result.verified).toBe(false);
      expect(result.policy).toBeUndefined();
    });

    it("fails when the record has no recognizable policy tag", async () => {
      const resolver = fakeResolver({
        "_dmarc.example.com": ["v=DMARC1; rua=mailto:dmarc@example.com"],
      });
      const result = await verifyDmarc("example.com", resolver);
      expect(result.verified).toBe(false);
      expect(result.reason).toMatch(/no valid p=/i);
    });
  });

  describe("runFullDomainVerification", () => {
    it("reports fullyVerified true only when every check passes", async () => {
      const resolver = fakeResolver({
        "_stellar-alerts-verification.example.com": ["abc123token"],
        "example.com": ["v=spf1 include:mail.stelaralerts.app ~all"],
        "selector1._domainkey.example.com": [
          "v=DKIM1; k=rsa; p=MIGfMA0GCSq...",
        ],
        "_dmarc.example.com": ["v=DMARC1; p=reject;"],
      });

      const report = await runFullDomainVerification("example.com", {
        ownershipToken: "abc123token",
        spfInclude: "mail.stelaralerts.app",
        dkimSelector: "selector1",
        resolver,
      });

      expect(report.fullyVerified).toBe(true);
      expect(report.ownership.verified).toBe(true);
      expect(report.spf.verified).toBe(true);
      expect(report.dkim.verified).toBe(true);
      expect(report.dmarc.verified).toBe(true);
    });

    it("reports fullyVerified false when any single check fails, without short-circuiting the others", async () => {
      const resolver = fakeResolver({
        "_stellar-alerts-verification.example.com": ["abc123token"],
        "example.com": ["v=spf1 include:mail.stelaralerts.app ~all"],
        // DKIM record intentionally missing.
        "_dmarc.example.com": ["v=DMARC1; p=reject;"],
      });

      const report = await runFullDomainVerification("example.com", {
        ownershipToken: "abc123token",
        spfInclude: "mail.stelaralerts.app",
        dkimSelector: "selector1",
        resolver,
      });

      expect(report.fullyVerified).toBe(false);
      expect(report.ownership.verified).toBe(true);
      expect(report.spf.verified).toBe(true);
      expect(report.dkim.verified).toBe(false);
      expect(report.dmarc.verified).toBe(true);
    });

    it("propagates a non-DNS-missing error instead of swallowing it", async () => {
      const resolver: TxtResolver = vi
        .fn()
        .mockRejectedValue(new Error("network timeout"));
      await expect(
        runFullDomainVerification("example.com", {
          ownershipToken: "x",
          spfInclude: "y",
          dkimSelector: "z",
          resolver,
        }),
      ).rejects.toThrow("network timeout");
    });
  });
});
