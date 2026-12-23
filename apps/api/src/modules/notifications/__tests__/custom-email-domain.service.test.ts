import { describe, it, expect } from "vitest";
import {
  CustomEmailDomainService,
  MAX_CONSECUTIVE_SMTP_FAILURES,
  type SmtpCredentials,
} from "../custom-email-domain.service";
import type { DomainVerificationReport } from "../dns-verifier";

function fullyVerifiedReport(domain = "example.com"): DomainVerificationReport {
  return {
    domain,
    ownership: {
      verified: true,
      recordHost: `_stellar-alerts-verification.${domain}`,
    },
    spf: {
      verified: true,
      record: "v=spf1 include:mail.stelaralerts.app ~all",
    },
    dkim: {
      verified: true,
      selector: "selector1",
      recordHost: `selector1._domainkey.${domain}`,
      publicKeyPresent: true,
    },
    dmarc: { verified: true, policy: "reject", record: "v=DMARC1; p=reject;" },
    fullyVerified: true,
  };
}

function unverifiedReport(domain = "example.com"): DomainVerificationReport {
  return {
    domain,
    ownership: {
      verified: false,
      recordHost: `_stellar-alerts-verification.${domain}`,
      reason: "missing",
    },
    spf: { verified: false, reason: "missing" },
    dkim: {
      verified: false,
      selector: "selector1",
      recordHost: `selector1._domainkey.${domain}`,
      publicKeyPresent: false,
      reason: "missing",
    },
    dmarc: { verified: false, reason: "missing" },
    fullyVerified: false,
  };
}

const sampleSmtp: SmtpCredentials = {
  host: "smtp.example.com",
  port: 587,
  secure: true,
  username: "alerts@example.com",
  password: "super-secret-password",
};

describe("CustomEmailDomainService", () => {
  describe("encryptSmtpCredentials / decryptSmtpCredentials", () => {
    it("round-trips credentials without exposing the plaintext password at rest", () => {
      const service = new CustomEmailDomainService();
      const encrypted = service.encryptSmtpCredentials(sampleSmtp);

      expect(encrypted.encryptedPassword).not.toBe(sampleSmtp.password);
      expect(encrypted.host).toBe(sampleSmtp.host);
      expect(encrypted.username).toBe(sampleSmtp.username);

      const decrypted = service.decryptSmtpCredentials(encrypted);
      expect(decrypted).toEqual(sampleSmtp);
    });

    it("produces different ciphertext for the same password on repeated calls (random IV)", () => {
      const service = new CustomEmailDomainService();
      const first = service.encryptSmtpCredentials(sampleSmtp);
      const second = service.encryptSmtpCredentials(sampleSmtp);
      expect(first.encryptedPassword).not.toBe(second.encryptedPassword);
    });

    it("round-trips via the roundTripSmtpCredentials convenience helper", () => {
      const service = new CustomEmailDomainService();
      expect(service.roundTripSmtpCredentials(sampleSmtp)).toEqual(sampleSmtp);
    });
  });

  describe("resolveSendingMode", () => {
    const service = new CustomEmailDomainService();

    it("uses the custom sender when the domain is fully DNS-verified", () => {
      const result = service.resolveSendingMode({
        verification: fullyVerifiedReport(),
        smtp: undefined,
        consecutiveFailures: 0,
      });
      expect(result.useCustomSender).toBe(true);
      expect(result.reason).toMatch(/dns-verified/i);
    });

    it("uses the custom sender when BYO-SMTP credentials are configured, even without DNS verification", () => {
      const result = service.resolveSendingMode({
        verification: unverifiedReport(),
        smtp: {
          host: "smtp.example.com",
          port: 587,
          secure: true,
          username: "a",
          encryptedPassword: "enc",
        },
        consecutiveFailures: 0,
      });
      expect(result.useCustomSender).toBe(true);
      expect(result.reason).toMatch(/byo-smtp/i);
    });

    it("falls back to the default sender when neither DNS verification nor SMTP credentials are present", () => {
      const result = service.resolveSendingMode({
        verification: unverifiedReport(),
        smtp: undefined,
        consecutiveFailures: 0,
      });
      expect(result.useCustomSender).toBe(false);
    });

    it("falls back to the default sender after reaching the consecutive-failure threshold, even if fully verified", () => {
      const result = service.resolveSendingMode({
        verification: fullyVerifiedReport(),
        smtp: undefined,
        consecutiveFailures: MAX_CONSECUTIVE_SMTP_FAILURES,
      });
      expect(result.useCustomSender).toBe(false);
      expect(result.reason).toMatch(/consecutive failures/i);
    });

    it("still allows the custom sender just below the failure threshold", () => {
      const result = service.resolveSendingMode({
        verification: fullyVerifiedReport(),
        smtp: undefined,
        consecutiveFailures: MAX_CONSECUTIVE_SMTP_FAILURES - 1,
      });
      expect(result.useCustomSender).toBe(true);
    });
  });

  describe("recordSendOutcome", () => {
    const service = new CustomEmailDomainService();

    it("resets the failure count to zero on success", () => {
      const result = service.recordSendOutcome(2, "success");
      expect(result.consecutiveFailures).toBe(0);
      expect(result.justFellBack).toBe(false);
    });

    it("increments the failure count on failure", () => {
      const result = service.recordSendOutcome(1, "failure");
      expect(result.consecutiveFailures).toBe(2);
    });

    it("flags justFellBack exactly when the failure count first reaches the threshold", () => {
      const belowThreshold = service.recordSendOutcome(
        MAX_CONSECUTIVE_SMTP_FAILURES - 2,
        "failure",
      );
      expect(belowThreshold.justFellBack).toBe(false);

      const atThreshold = service.recordSendOutcome(
        MAX_CONSECUTIVE_SMTP_FAILURES - 1,
        "failure",
      );
      expect(atThreshold.consecutiveFailures).toBe(
        MAX_CONSECUTIVE_SMTP_FAILURES,
      );
      expect(atThreshold.justFellBack).toBe(true);
    });

    it("does not re-flag justFellBack once already past the threshold", () => {
      const result = service.recordSendOutcome(
        MAX_CONSECUTIVE_SMTP_FAILURES,
        "failure",
      );
      expect(result.justFellBack).toBe(false);
    });
  });
});
