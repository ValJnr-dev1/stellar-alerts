-- Break-glass dual-approval forensic access grants (#1160)
-- Additive-only migration (zero-downtime compatible).

CREATE TABLE IF NOT EXISTS "BreakGlassGrant" (
    "id" TEXT NOT NULL,
    "requesterId" TEXT NOT NULL,
    "approverId" TEXT,
    "workspaceId" TEXT NOT NULL,
    "ticketReference" TEXT NOT NULL,
    "justification" TEXT NOT NULL,
    "ttlMinutes" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "notifyOwner" BOOLEAN NOT NULL DEFAULT true,
    "approvalSignature" TEXT,
    "tokenId" TEXT,
    "tokenHash" TEXT,
    "requestExpiresAt" TIMESTAMP(3) NOT NULL,
    "approvedAt" TIMESTAMP(3),
    "activatedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "deniedAt" TIMESTAMP(3),
    "denialReason" TEXT,
    "revokedAt" TIMESTAMP(3),
    "revokedById" TEXT,
    "revocationReason" TEXT,
    "queryCount" INTEGER NOT NULL DEFAULT 0,
    "lastQueryAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BreakGlassGrant_pkey" PRIMARY KEY ("id"),
    -- Defense in depth for the service-level rules: two distinct people, and
    -- a token lifetime that can never exceed the 60 minute hard cap.
    CONSTRAINT "BreakGlassGrant_distinct_approver_check"
      CHECK ("approverId" IS NULL OR "approverId" <> "requesterId"),
    CONSTRAINT "BreakGlassGrant_ttl_range_check"
      CHECK ("ttlMinutes" BETWEEN 15 AND 60)
);

-- safe-migration: brand-new empty table created in this same migration
CREATE UNIQUE INDEX IF NOT EXISTS "BreakGlassGrant_tokenId_key" ON "BreakGlassGrant"("tokenId");
-- safe-migration: brand-new empty table created in this same migration
CREATE UNIQUE INDEX IF NOT EXISTS "BreakGlassGrant_tokenHash_key" ON "BreakGlassGrant"("tokenHash");
-- safe-migration: brand-new empty table created in this same migration
CREATE INDEX IF NOT EXISTS "BreakGlassGrant_status_createdAt_idx" ON "BreakGlassGrant"("status", "createdAt");
-- safe-migration: brand-new empty table created in this same migration
CREATE INDEX IF NOT EXISTS "BreakGlassGrant_requesterId_idx" ON "BreakGlassGrant"("requesterId");
-- safe-migration: brand-new empty table created in this same migration
CREATE INDEX IF NOT EXISTS "BreakGlassGrant_approverId_idx" ON "BreakGlassGrant"("approverId");
-- safe-migration: brand-new empty table created in this same migration
CREATE INDEX IF NOT EXISTS "BreakGlassGrant_workspaceId_createdAt_idx" ON "BreakGlassGrant"("workspaceId", "createdAt");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'BreakGlassGrant_requesterId_fkey'
  ) THEN
    ALTER TABLE "BreakGlassGrant"
      ADD CONSTRAINT "BreakGlassGrant_requesterId_fkey"
      FOREIGN KEY ("requesterId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'BreakGlassGrant_approverId_fkey'
  ) THEN
    ALTER TABLE "BreakGlassGrant"
      ADD CONSTRAINT "BreakGlassGrant_approverId_fkey"
      FOREIGN KEY ("approverId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'BreakGlassGrant_workspaceId_fkey'
  ) THEN
    ALTER TABLE "BreakGlassGrant"
      ADD CONSTRAINT "BreakGlassGrant_workspaceId_fkey"
      FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
