import { sanitizeString, REDACT_TOKEN, REDACT_VALUE } from '../../lib/sanitizer';
import { maskDestination, maskEmail, maskPhone } from '../../utils/privacy';

export type FailureCategory =
  | 'rate_limited'
  | 'auth_error'
  | 'invalid_destination'
  | 'timeout'
  | 'network_error'
  | 'provider_unavailable'
  | 'unknown';

export interface RedactedFailureSummary {
  summary: string;
  category: FailureCategory;
  actionableHint: string;
}

const MAX_FAILURE_SUMMARY_LENGTH = 280;

// Provider-specific secret & credential patterns not already covered by lib/sanitizer.ts
const TELEGRAM_BOT_TOKEN_REGEX = /\bbot\d+:[A-Za-z0-9_-]{16,}/gi;
const SLACK_WEBHOOK_URL_REGEX = /https?:\/\/hooks\.slack\.com\/services\/[^\s"'<>)]+/gi;
const DISCORD_WEBHOOK_URL_REGEX =
  /https?:\/\/(?:discord|discordapp)\.com\/api\/webhooks\/\d+\/[^\s"'<>)]+/gi;
const URL_EMBEDDED_CREDENTIALS_REGEX = /(https?:\/\/)([^:\s/@]+):([^@\s/]+)@/gi;
const SENSITIVE_QUERY_PARAM_REGEX =
  /([?&](?:token|key|api_key|apikey|secret|sig|signature|access_token|refresh_token|auth|password|routing_key)=)[^&\s"'<>)]+/gi;
const PROVIDER_TOKEN_PREFIX_REGEX =
  /\b(?:whsec_[A-Za-z0-9_-]{8,}|sk_(?:live|test)_[A-Za-z0-9]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|AC[a-f0-9]{32}|SG\.[A-Za-z0-9._-]{12,}|gh[pousr]_[A-Za-z0-9]{16,})\b/g;
const EMAIL_IN_TEXT_REGEX = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const E164_PHONE_REGEX = /(?<!\w)\+[1-9]\d{7,14}\b/g;
const UNIX_FILE_PATH_REGEX = /(?:\/(?:home|app|usr|var|opt|srv|etc|tmp|Users)\/[^\s:)"']+)/g;
const WINDOWS_FILE_PATH_REGEX = /[A-Z]:\\[^\s:)"']+/g;
const HEADER_SECRET_PAIR_REGEX =
  /\b(authorization|x-api-key|x-signature|x-webhook-secret|x-stellar-signature)\s*[:=]\s*[^\s,;)"']+/gi;

/**
 * Strips stack frames, redacts credentials/tokens/PII, and normalizes raw
 * provider errors into a single safe, actionable summary string (#1212).
 */
export function redactErrorMessage(rawError: string | null | undefined): string | null {
  if (!rawError || typeof rawError !== 'string') return null;
  const trimmed = rawError.trim();
  if (!trimmed) return null;

  // Keep only the primary error line before any JS stack trace frames.
  const firstLine = trimmed.split(/\r?\n\s*at\s+/)[0].split(/\r?\n/)[0].trim();
  if (!firstLine) return null;

  let safe = sanitizeString(firstLine);
  safe = safe.replace(TELEGRAM_BOT_TOKEN_REGEX, `bot${REDACT_TOKEN}`);
  safe = safe.replace(SLACK_WEBHOOK_URL_REGEX, 'https://hooks.slack.com/services/[REDACTED]');
  safe = safe.replace(DISCORD_WEBHOOK_URL_REGEX, 'https://discord.com/api/webhooks/[REDACTED]');
  safe = safe.replace(URL_EMBEDDED_CREDENTIALS_REGEX, '$1[REDACTED_CREDENTIALS]@');
  safe = safe.replace(SENSITIVE_QUERY_PARAM_REGEX, `$1${REDACT_VALUE}`);
  safe = safe.replace(PROVIDER_TOKEN_PREFIX_REGEX, REDACT_TOKEN);
  safe = safe.replace(HEADER_SECRET_PAIR_REGEX, `$1=${REDACT_VALUE}`);
  safe = safe.replace(EMAIL_IN_TEXT_REGEX, (email) => maskEmail(email));
  safe = safe.replace(E164_PHONE_REGEX, (phone) => maskPhone(phone));
  safe = safe.replace(UNIX_FILE_PATH_REGEX, '[internal-path]');
  safe = safe.replace(WINDOWS_FILE_PATH_REGEX, '[internal-path]');
  safe = safe.replace(/\s+/g, ' ').trim();

  if (safe.length > MAX_FAILURE_SUMMARY_LENGTH) {
    return `${safe.slice(0, MAX_FAILURE_SUMMARY_LENGTH - 1)}…`;
  }
  return safe;
}

/**
 * Classifies a provider error into a structured failure category with an
 * operator-facing remediation hint.
 */
export function classifyFailureReason(rawError: string): {
  category: FailureCategory;
  actionableHint: string;
} {
  const lower = rawError.toLowerCase();

  if (/\b429\b|rate[\s_-]?limit|too many requests|throttl/.test(lower)) {
    return {
      category: 'rate_limited',
      actionableHint:
        'Provider rate limit reached. Retry after backoff or reduce alert burst frequency.',
    };
  }

  if (
    /\b401\b|\b403\b|unauthoriz|forbidden|invalid[\s_-]?(token|key|secret|credential|signature)|auth(?:entication)? failed/.test(
      lower,
    )
  ) {
    return {
      category: 'auth_error',
      actionableHint:
        'Channel credentials or webhook signature were rejected. Verify channel configuration before retrying.',
    };
  }

  if (
    /\b400\b|\b404\b|\b410\b|chat not found|user is deactivated|blocked by the user|bounce|invalid recipient|invalid webhook|no such|unsubscribed/.test(
      lower,
    )
  ) {
    return {
      category: 'invalid_destination',
      actionableHint:
        'Destination rejected the alert. Verify the recipient address, webhook URL, or chat link.',
    };
  }

  if (/timeout|timed out|etimedout|aborterror|deadline exceeded/.test(lower)) {
    return {
      category: 'timeout',
      actionableHint:
        'Provider timed out before acknowledging delivery. Retry when the endpoint is responsive.',
    };
  }

  if (
    /econnrefused|econnreset|enotfound|eai_again|ehostunreach|socket hang up|network error|fetch failed|dns/.test(
      lower,
    )
  ) {
    return {
      category: 'network_error',
      actionableHint:
        'Network error reaching the notification provider. Check endpoint reachability and retry.',
    };
  }

  if (/\b50[0-9]\b|internal server error|bad gateway|service unavailable|gateway timeout/.test(lower)) {
    return {
      category: 'provider_unavailable',
      actionableHint:
        'Upstream provider returned a server error. Safe to retry once the provider recovers.',
    };
  }

  return {
    category: 'unknown',
    actionableHint:
      'Delivery failed. Inspect attempt details and channel configuration before retrying.',
  };
}

/**
 * Produces both the redacted summary string and actionable remediation metadata
 * for a delivery's failure reason.
 */
export function redactFailureReason(
  rawError: string | null | undefined,
): RedactedFailureSummary | null {
  const summary = redactErrorMessage(rawError);
  if (!summary) return null;
  const { category, actionableHint } = classifyFailureReason(rawError ?? summary);
  return { summary, category, actionableHint };
}

/**
 * Masks delivery destinations across all notification channels without leaking
 * webhook path tokens, query secrets, emails, phone numbers, or chat IDs.
 */
export function redactDestination(
  destination: string | null | undefined,
  channel: string,
): string {
  if (!destination) return '';
  const ch = channel.toLowerCase();

  if (ch === 'slack' || destination.includes('hooks.slack.com/services/')) {
    return 'https://hooks.slack.com/services/[REDACTED]';
  }
  if (
    ch === 'discord' ||
    destination.includes('discord.com/api/webhooks/') ||
    destination.includes('discordapp.com/api/webhooks/')
  ) {
    return 'https://discord.com/api/webhooks/[REDACTED]';
  }

  if (/^https?:\/\//i.test(destination)) {
    try {
      const parsed = new URL(destination);
      return `${parsed.protocol}//${parsed.host}/***`;
    } catch {
      return 'https://[REDACTED]';
    }
  }

  return maskDestination(destination, channel);
}
