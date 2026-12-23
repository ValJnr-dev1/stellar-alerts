-- Migration: wallet_security_timeline and unified_search_cursor
-- Issue #1217: WalletSecurityEvent
-- Issue #1215: SearchCursor (stable pagination state)

-- ── #1217 Wallet Security Timeline ───────────────────────────────────────

CREATE TABLE "WalletSecurityEvent" (
    "id"              TEXT NOT NULL PRIMARY KEY,
    "walletId"        TEXT NOT NULL REFERENCES "Wallet"("id") ON DELETE CASCADE,
    "userId"          TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE,
    -- Normalized event type
    "eventType"       TEXT NOT NULL,
    -- Horizon / Soroban source operation type (raw)
    "sourceType"      TEXT NOT NULL,
    "txHash"          TEXT NOT NULL,
    "ledgerSeq"       INTEGER NOT NULL,
    "operationIndex"  INTEGER NOT NULL DEFAULT 0,
    "affectedAccount" TEXT,
    -- Serialised source-specific detail payload (signer weight, trustline asset, etc.)
    "detail"          JSONB NOT NULL,
    "severity"        TEXT NOT NULL DEFAULT 'info', -- info | warning | critical
    "recordedAt"      TIMESTAMPTZ NOT NULL,
    "createdAt"       TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    -- Idempotency: same op on the same ledger cannot produce duplicate events
    CONSTRAINT "WalletSecurityEvent_idempotency_key"
        UNIQUE ("txHash", "ledgerSeq", "operationIndex", "eventType")
);

CREATE INDEX "WalletSecurityEvent_walletId_idx"   ON "WalletSecurityEvent"("walletId");
CREATE INDEX "WalletSecurityEvent_userId_idx"      ON "WalletSecurityEvent"("userId");
CREATE INDEX "WalletSecurityEvent_eventType_idx"   ON "WalletSecurityEvent"("eventType");
CREATE INDEX "WalletSecurityEvent_ledgerSeq_idx"   ON "WalletSecurityEvent"("ledgerSeq");
CREATE INDEX "WalletSecurityEvent_recordedAt_idx"  ON "WalletSecurityEvent"("recordedAt");
CREATE INDEX "WalletSecurityEvent_severity_idx"    ON "WalletSecurityEvent"("severity");
CREATE INDEX "WalletSecurityEvent_txHash_idx"      ON "WalletSecurityEvent"("txHash");
