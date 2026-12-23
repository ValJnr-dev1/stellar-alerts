import type {
  ThreatCategory,
  ThreatIndicatorType,
  ThreatSeverity,
} from './threat-intel.parsers';

export const THREAT_INTEL_ALERT_TYPE = 'THREAT_INTEL_MATCH' as const;

/** Payload carried on a THREAT_INTEL_MATCH alert job / webhook (#1159). */
export interface ThreatIntelAlertDetails {
  alertType: typeof THREAT_INTEL_ALERT_TYPE;
  indicatorId: string;
  indicatorType: ThreatIndicatorType;
  matchedAddress: string;
  /** 'counterparty' = the other side of the payment; 'wallet' = the watched wallet itself. */
  matchedRole: 'counterparty' | 'wallet';
  severity: ThreatSeverity;
  confidence: number;
  category: ThreatCategory;
  label: string | null;
  sources: string[];
  /** 'realtime' during ingestion, 'retroactive' from the 30-day back-scan. */
  origin: 'realtime' | 'retroactive';
  detectedAt: string;
}
