/**
 * Custom email domain service (#1176).
 *
 * Lets a workspace send branded payment alerts/receipts from its own verified
 * domain (`alerts@company.com`) instead of a generic Stellar Alerts address,
 * via either verified DKIM/SPF/DMARC DNS alignment or BYO-SMTP credentials
 * encrypted at rest. A workspace whose custom sender starts failing falls
 * back to the default platform sender automatically, with an owner warning,
 * rather than silently dropping client-facing emails.
 */

import { cryptoVault } from "../../utils/crypto-vault";
import {
  runFullDomainVerification,
  type DomainVerificationOptions,
  type DomainVerificationReport,
  type TxtResolver,
} from "./dns-verifier";

/** Consecutive SMTP send failures before a workspace is reverted to the default sender. */
export const MAX_CONSECUTIVE_SMTP_FAILURES = 3;

export interface SmtpCredentials {
  host: string;
  port: number;
  secure: boolean;
  username: string;
  password: string;
}

/** The DB-persisted shape: credentials never stored in plaintext. */
export interface EncryptedSmtpCredentials {
  host: string;
  port: number;
  secure: boolean;
  username: string;
  encryptedPassword: string;
}

export interface CustomEmailDomainConfig {
  workspaceId: string;
  domain: string;
  fromAddress: string;
  verification: DomainVerificationReport;
  smtp?: EncryptedSmtpCredentials;
  consecutiveFailures: number;
  fallbackActive: boolean;
}

export class CustomEmailDomainService {
  /**
   * Verify a workspace's domain against the ownership/SPF/DKIM/DMARC checks.
   * Safe to call repeatedly (e.g. a "re-check" button) — it never persists
   * anything and never throws on a misconfigured/missing record.
   */
  async verifyDomain(
    domain: string,
    options: DomainVerificationOptions,
  ): Promise<DomainVerificationReport> {
    return runFullDomainVerification(domain, options);
  }

  /**
   * Encrypt BYO-SMTP credentials for storage. The password is the only field
   * that needs confidentiality; host/port/secure/username are stored in the
   * clear alongside it (matching how the repo's other encrypted-secret
   * tables keep queryable metadata next to the encrypted payload).
   */
  encryptSmtpCredentials(
    credentials: SmtpCredentials,
  ): EncryptedSmtpCredentials {
    return {
      host: credentials.host,
      port: credentials.port,
      secure: credentials.secure,
      username: credentials.username,
      encryptedPassword: cryptoVault.encrypt(credentials.password),
    };
  }

  /** Decrypt stored SMTP credentials back into a usable form. */
  decryptSmtpCredentials(encrypted: EncryptedSmtpCredentials): SmtpCredentials {
    return {
      host: encrypted.host,
      port: encrypted.port,
      secure: encrypted.secure,
      username: encrypted.username,
      password: cryptoVault.decrypt(encrypted.encryptedPassword),
    };
  }

  /**
   * Round-trip helper: encrypts then immediately decrypts, for callers (and
   * tests) that want to assert the stored form is recoverable without
   * reaching into `cryptoVault` directly.
   */
  roundTripSmtpCredentials(credentials: SmtpCredentials): SmtpCredentials {
    return this.decryptSmtpCredentials(
      this.encryptSmtpCredentials(credentials),
    );
  }

  /**
   * Decide whether a workspace's custom sender (DNS-verified or BYO-SMTP) may
   * be used, or whether it must fall back to the default platform sender.
   *
   * A workspace is eligible for its custom sender only when:
   *  - full DNS verification passed, OR valid SMTP credentials are configured, AND
   *  - it hasn't exceeded `MAX_CONSECUTIVE_SMTP_FAILURES` consecutive send failures.
   */
  resolveSendingMode(
    config: Pick<
      CustomEmailDomainConfig,
      "verification" | "smtp" | "consecutiveFailures"
    >,
  ): { useCustomSender: boolean; reason: string } {
    if (config.consecutiveFailures >= MAX_CONSECUTIVE_SMTP_FAILURES) {
      return {
        useCustomSender: false,
        reason: `Custom sender disabled after ${config.consecutiveFailures} consecutive failures; falling back to the default platform sender.`,
      };
    }

    if (config.verification.fullyVerified) {
      return {
        useCustomSender: true,
        reason: "Domain is fully DNS-verified (SPF/DKIM/DMARC aligned).",
      };
    }

    if (config.smtp) {
      return {
        useCustomSender: true,
        reason: "BYO-SMTP credentials are configured.",
      };
    }

    return {
      useCustomSender: false,
      reason:
        "Domain is not fully verified and no BYO-SMTP credentials are configured.",
    };
  }

  /**
   * Record the outcome of a send attempt and return the updated failure
   * count plus whether this attempt just tripped the fallback threshold.
   */
  recordSendOutcome(
    consecutiveFailures: number,
    outcome: "success" | "failure",
  ): { consecutiveFailures: number; justFellBack: boolean } {
    if (outcome === "success") {
      return { consecutiveFailures: 0, justFellBack: false };
    }

    const updated = consecutiveFailures + 1;
    return {
      consecutiveFailures: updated,
      justFellBack: updated === MAX_CONSECUTIVE_SMTP_FAILURES,
    };
  }
}

export const customEmailDomainService = new CustomEmailDomainService();

export type { TxtResolver };
