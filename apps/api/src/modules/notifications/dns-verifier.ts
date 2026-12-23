/**
 * DNS-based domain verification for custom email sending (#1176).
 *
 * Verifies that a workspace actually controls the domain it wants to send
 * branded alert/receipt emails from, by checking four independent DNS
 * records: an ownership TXT token, SPF `include:` alignment, a DKIM selector
 * TXT record, and a DMARC policy record. Each check is independently
 * optional to run (so a caller can re-check just the one that previously
 * failed) and never throws on a missing/misconfigured record — it always
 * returns a structured result the caller can act on or surface to the user.
 */

import { promises as dns } from "dns";

/** Injectable so tests can mock DNS without touching the network. */
export type TxtResolver = (hostname: string) => Promise<string[][]>;

const defaultResolver: TxtResolver = (hostname) => dns.resolveTxt(hostname);

export interface OwnershipVerificationResult {
  verified: boolean;
  recordHost: string;
  reason?: string;
}

export interface SpfVerificationResult {
  verified: boolean;
  record?: string;
  reason?: string;
}

export interface DkimVerificationResult {
  verified: boolean;
  selector: string;
  recordHost: string;
  publicKeyPresent: boolean;
  reason?: string;
}

export type DmarcPolicy = "none" | "quarantine" | "reject";

export interface DmarcVerificationResult {
  verified: boolean;
  policy?: DmarcPolicy;
  record?: string;
  reason?: string;
}

export interface DomainVerificationReport {
  domain: string;
  ownership: OwnershipVerificationResult;
  spf: SpfVerificationResult;
  dkim: DkimVerificationResult;
  dmarc: DmarcVerificationResult;
  /** True only when every individual check passed. */
  fullyVerified: boolean;
}

/** Flattens dns.resolveTxt's `string[][]` chunks into whole joined record strings. */
function flattenTxtRecords(records: string[][]): string[] {
  return records.map((chunks) => chunks.join(""));
}

async function lookupTxt(
  resolver: TxtResolver,
  hostname: string,
): Promise<string[]> {
  try {
    const records = await resolver(hostname);
    return flattenTxtRecords(records);
  } catch (cause: any) {
    if (cause?.code === "ENODATA" || cause?.code === "ENOTFOUND") return [];
    throw cause;
  }
}

/**
 * Verify domain ownership via a one-time TXT token the workspace is asked to
 * publish at `_stellar-alerts-verification.<domain>`.
 */
export async function verifyDomainOwnership(
  domain: string,
  expectedToken: string,
  resolver: TxtResolver = defaultResolver,
): Promise<OwnershipVerificationResult> {
  const recordHost = `_stellar-alerts-verification.${domain}`;
  const records = await lookupTxt(resolver, recordHost);

  if (records.length === 0) {
    return {
      verified: false,
      recordHost,
      reason: "No ownership verification TXT record found.",
    };
  }

  const match = records.some((record) => record.trim() === expectedToken);
  return match
    ? { verified: true, recordHost }
    : {
        verified: false,
        recordHost,
        reason: "Ownership TXT record found but token does not match.",
      };
}

/**
 * Verify the domain's SPF record includes Stellar Alerts' sending infrastructure
 * (`include:<expectedInclude>`), so platform-sent mail aligns under SPF.
 */
export async function verifySpfAlignment(
  domain: string,
  expectedInclude: string,
  resolver: TxtResolver = defaultResolver,
): Promise<SpfVerificationResult> {
  const records = await lookupTxt(resolver, domain);
  const spfRecord = records.find((record) =>
    record.toLowerCase().startsWith("v=spf1"),
  );

  if (!spfRecord) {
    return {
      verified: false,
      reason: "No SPF (v=spf1) TXT record found on the domain.",
    };
  }

  const includes = spfRecord
    .toLowerCase()
    .includes(`include:${expectedInclude.toLowerCase()}`);
  return includes
    ? { verified: true, record: spfRecord }
    : {
        verified: false,
        record: spfRecord,
        reason: `SPF record is present but does not include:${expectedInclude}.`,
      };
}

/**
 * Verify a DKIM selector's public key TXT record exists and is well-formed
 * (`v=DKIM1` with a non-empty `p=` public key).
 */
export async function verifyDkim(
  domain: string,
  selector: string,
  resolver: TxtResolver = defaultResolver,
): Promise<DkimVerificationResult> {
  const recordHost = `${selector}._domainkey.${domain}`;
  const records = await lookupTxt(resolver, recordHost);
  const dkimRecord = records.find((record) =>
    record.toLowerCase().includes("v=dkim1"),
  );

  if (!dkimRecord) {
    return {
      verified: false,
      selector,
      recordHost,
      publicKeyPresent: false,
      reason: "No DKIM (v=DKIM1) TXT record found for this selector.",
    };
  }

  const publicKeyMatch = /p=([^;]+)/i.exec(dkimRecord);
  const publicKeyPresent = Boolean(
    publicKeyMatch && publicKeyMatch[1].trim().length > 0,
  );

  return publicKeyPresent
    ? { verified: true, selector, recordHost, publicKeyPresent }
    : {
        verified: false,
        selector,
        recordHost,
        publicKeyPresent: false,
        reason:
          "DKIM record found but its public key (p=) is empty or revoked.",
      };
}

/**
 * Verify a DMARC policy record exists at `_dmarc.<domain>` with an enforcing
 * policy (`quarantine` or `reject`). `p=none` is parsed successfully but is
 * reported as not fully protective, matching real-world DMARC guidance.
 */
export async function verifyDmarc(
  domain: string,
  resolver: TxtResolver = defaultResolver,
): Promise<DmarcVerificationResult> {
  const recordHost = `_dmarc.${domain}`;
  const records = await lookupTxt(resolver, recordHost);
  const dmarcRecord = records.find((record) =>
    record.toLowerCase().startsWith("v=dmarc1"),
  );

  if (!dmarcRecord) {
    return { verified: false, reason: "No DMARC (v=DMARC1) TXT record found." };
  }

  const policyMatch = /p=(none|quarantine|reject)/i.exec(dmarcRecord);
  if (!policyMatch) {
    return {
      verified: false,
      record: dmarcRecord,
      reason: "DMARC record found but has no valid p= policy tag.",
    };
  }

  const policy = policyMatch[1].toLowerCase() as DmarcPolicy;
  return policy === "none"
    ? {
        verified: false,
        policy,
        record: dmarcRecord,
        reason:
          'DMARC policy is "none" — published but not enforcing; upgrade to quarantine or reject.',
      }
    : { verified: true, policy, record: dmarcRecord };
}

export interface DomainVerificationOptions {
  ownershipToken: string;
  spfInclude: string;
  dkimSelector: string;
  resolver?: TxtResolver;
}

/**
 * Run every verification check for a domain and return a combined report.
 * Checks run independently and concurrently — one failing does not prevent
 * the others from reporting their own result.
 */
export async function runFullDomainVerification(
  domain: string,
  options: DomainVerificationOptions,
): Promise<DomainVerificationReport> {
  const resolver = options.resolver ?? defaultResolver;

  const [ownership, spf, dkim, dmarc] = await Promise.all([
    verifyDomainOwnership(domain, options.ownershipToken, resolver),
    verifySpfAlignment(domain, options.spfInclude, resolver),
    verifyDkim(domain, options.dkimSelector, resolver),
    verifyDmarc(domain, resolver),
  ]);

  return {
    domain,
    ownership,
    spf,
    dkim,
    dmarc,
    fullyVerified:
      ownership.verified && spf.verified && dkim.verified && dmarc.verified,
  };
}
