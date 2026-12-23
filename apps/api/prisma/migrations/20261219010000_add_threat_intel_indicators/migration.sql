-- Cross-tenant threat-intelligence indicators, feed attribution and exposure
-- matches (#1159).
-- Additive-only migration (zero-downtime compatible).

CREATE TABLE IF NOT EXISTS "ThreatIndicator" (
    "id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "severity" TEXT NOT NULL DEFAULT 'medium',
    "confidence" INTEGER NOT NULL DEFAULT 50,
    "category" TEXT NOT NULL DEFAULT 'other',
    "label" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ThreatIndicator_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "ThreatIndicatorSource" (
    "id" TEXT NOT NULL,
    "indicatorId" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "externalId" TEXT,
    "severity" TEXT NOT NULL,
    "confidence" INTEGER NOT NULL,
    "category" TEXT NOT NULL,
    "label" TEXT,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ThreatIndicatorSource_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "ThreatIntelMatch" (
    "id" TEXT NOT NULL,
    "indicatorId" TEXT NOT NULL,
    "walletId" TEXT NOT NULL,
    "workspaceId" TEXT,
    "paymentId" TEXT,
    "txHash" TEXT NOT NULL,
    "matchedAddress" TEXT NOT NULL,
    "matchedRole" TEXT NOT NULL,
    "origin" TEXT NOT NULL,
    "severity" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ThreatIntelMatch_pkey" PRIMARY KEY ("id")
);

-- safe-migration: brand-new empty table created in this same migration
CREATE UNIQUE INDEX IF NOT EXISTS "ThreatIndicator_type_value_key" ON "ThreatIndicator"("type", "value");
-- safe-migration: brand-new empty table created in this same migration
CREATE INDEX IF NOT EXISTS "ThreatIndicator_active_severity_idx" ON "ThreatIndicator"("active", "severity");
-- safe-migration: brand-new empty table created in this same migration
CREATE UNIQUE INDEX IF NOT EXISTS "ThreatIndicatorSource_indicatorId_sourceId_key" ON "ThreatIndicatorSource"("indicatorId", "sourceId");
-- safe-migration: brand-new empty table created in this same migration
CREATE INDEX IF NOT EXISTS "ThreatIndicatorSource_sourceId_lastSeenAt_idx" ON "ThreatIndicatorSource"("sourceId", "lastSeenAt");
-- safe-migration: brand-new empty table created in this same migration
CREATE UNIQUE INDEX IF NOT EXISTS "ThreatIntelMatch_indicatorId_walletId_txHash_key" ON "ThreatIntelMatch"("indicatorId", "walletId", "txHash");
-- safe-migration: brand-new empty table created in this same migration
CREATE INDEX IF NOT EXISTS "ThreatIntelMatch_walletId_createdAt_idx" ON "ThreatIntelMatch"("walletId", "createdAt");
-- safe-migration: brand-new empty table created in this same migration
CREATE INDEX IF NOT EXISTS "ThreatIntelMatch_workspaceId_createdAt_idx" ON "ThreatIntelMatch"("workspaceId", "createdAt");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ThreatIndicatorSource_indicatorId_fkey'
  ) THEN
    ALTER TABLE "ThreatIndicatorSource"
      ADD CONSTRAINT "ThreatIndicatorSource_indicatorId_fkey"
      FOREIGN KEY ("indicatorId") REFERENCES "ThreatIndicator"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ThreatIntelMatch_indicatorId_fkey'
  ) THEN
    ALTER TABLE "ThreatIntelMatch"
      ADD CONSTRAINT "ThreatIntelMatch_indicatorId_fkey"
      FOREIGN KEY ("indicatorId") REFERENCES "ThreatIndicator"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
