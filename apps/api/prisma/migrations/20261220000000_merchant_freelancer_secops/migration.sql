-- Migration: merchant_freelancer_secops
-- Adds schema for:
--   #1156 TreasurySweepConfig / TreasurySweepProposal
--   #1154 PosStore / PosTerminal / PosShift / PosShiftPayment
--   #1150 RetainerSchedule / RetainerCycle
--   #1158 WorkspaceContainment / PlatformAuditLog

-- ── #1156 Treasury Sweep ──────────────────────────────────────────────────

CREATE TABLE "TreasurySweepConfig" (
    "id"              TEXT NOT NULL PRIMARY KEY,
    "userId"          TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE,
    "hotWalletKey"    TEXT NOT NULL,
    "coldWalletKey"   TEXT NOT NULL,
    "asset"           TEXT NOT NULL DEFAULT 'XLM',
    "assetIssuer"     TEXT,
    "maxExposure"     DECIMAL(28,7) NOT NULL,
    "minFloat"        DECIMAL(28,7) NOT NULL DEFAULT 10,
    "subentryCount"   INTEGER NOT NULL DEFAULT 0,
    "feeBufferXlm"    DECIMAL(28,7) NOT NULL DEFAULT 0.00001,
    "isActive"        BOOLEAN NOT NULL DEFAULT TRUE,
    "networkPassphrase" TEXT NOT NULL DEFAULT 'Test SDF Network ; September 2015',
    "createdAt"       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    "updatedAt"       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX "TreasurySweepConfig_userId_idx" ON "TreasurySweepConfig"("userId");
CREATE INDEX "TreasurySweepConfig_hotWalletKey_idx" ON "TreasurySweepConfig"("hotWalletKey");

CREATE TABLE "TreasurySweepProposal" (
    "id"              TEXT NOT NULL PRIMARY KEY,
    "configId"        TEXT NOT NULL REFERENCES "TreasurySweepConfig"("id") ON DELETE CASCADE,
    "hotBalance"      DECIMAL(28,7) NOT NULL,
    "sweepAmount"     DECIMAL(28,7) NOT NULL,
    "reservedAmount"  DECIMAL(28,7) NOT NULL,
    "unsignedXdr"     TEXT NOT NULL,
    "status"          TEXT NOT NULL DEFAULT 'pending', -- pending | signed | submitted | expired
    "createdAt"       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    "expiresAt"       TIMESTAMPTZ NOT NULL
);

CREATE INDEX "TreasurySweepProposal_configId_idx" ON "TreasurySweepProposal"("configId");
CREATE INDEX "TreasurySweepProposal_status_idx" ON "TreasurySweepProposal"("status");

-- ── #1154 POS Terminal ────────────────────────────────────────────────────

CREATE TABLE "PosStore" (
    "id"          TEXT NOT NULL PRIMARY KEY,
    "userId"      TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE,
    "name"        TEXT NOT NULL,
    "address"     TEXT,
    "createdAt"   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX "PosStore_userId_idx" ON "PosStore"("userId");

CREATE TABLE "PosTerminal" (
    "id"              TEXT NOT NULL PRIMARY KEY,
    "storeId"         TEXT NOT NULL REFERENCES "PosStore"("id") ON DELETE CASCADE,
    "label"           TEXT NOT NULL,
    "muxedId"         BIGINT,
    "memoPrefix"      TEXT,
    "readToken"       TEXT NOT NULL,
    "isActive"        BOOLEAN NOT NULL DEFAULT TRUE,
    "createdAt"       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX "PosTerminal_readToken_key" ON "PosTerminal"("readToken");
CREATE INDEX "PosTerminal_storeId_idx" ON "PosTerminal"("storeId");
CREATE INDEX "PosTerminal_muxedId_idx" ON "PosTerminal"("muxedId");

CREATE TABLE "PosShift" (
    "id"            TEXT NOT NULL PRIMARY KEY,
    "terminalId"    TEXT NOT NULL REFERENCES "PosTerminal"("id") ON DELETE CASCADE,
    "cashierLabel"  TEXT,
    "openedAt"      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    "closedAt"      TIMESTAMPTZ,
    "status"        TEXT NOT NULL DEFAULT 'open', -- open | closed
    "zReportJson"   JSONB
);

CREATE INDEX "PosShift_terminalId_idx" ON "PosShift"("terminalId");
CREATE INDEX "PosShift_status_idx" ON "PosShift"("status");

CREATE TABLE "PosShiftPayment" (
    "id"          TEXT NOT NULL PRIMARY KEY,
    "shiftId"     TEXT NOT NULL REFERENCES "PosShift"("id") ON DELETE CASCADE,
    "txHash"      TEXT NOT NULL,
    "amount"      DECIMAL(28,7) NOT NULL,
    "asset"       TEXT NOT NULL,
    "fromAddress" TEXT NOT NULL,
    "memo"        TEXT,
    "receivedAt"  TIMESTAMPTZ NOT NULL,
    "isRefund"    BOOLEAN NOT NULL DEFAULT FALSE,
    "createdAt"   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX "PosShiftPayment_txHash_key" ON "PosShiftPayment"("txHash");
CREATE INDEX "PosShiftPayment_shiftId_idx" ON "PosShiftPayment"("shiftId");

-- ── #1150 Retainer Schedule ───────────────────────────────────────────────

CREATE TABLE "RetainerSchedule" (
    "id"              TEXT NOT NULL PRIMARY KEY,
    "userId"          TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE,
    "clientAddress"   TEXT NOT NULL,
    "clientLabel"     TEXT,
    "asset"           TEXT NOT NULL DEFAULT 'XLM',
    "assetIssuer"     TEXT,
    "expectedAmount"  DECIMAL(28,7) NOT NULL,
    "amountTolerance" DECIMAL(28,7) NOT NULL DEFAULT 0,
    "cadence"         TEXT NOT NULL, -- weekly | biweekly | monthly | custom
    "customCron"      TEXT,
    "gracePeriodDays" INTEGER NOT NULL DEFAULT 3,
    "memoMatch"       TEXT,
    "isActive"        BOOLEAN NOT NULL DEFAULT TRUE,
    "createdAt"       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    "updatedAt"       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX "RetainerSchedule_userId_idx" ON "RetainerSchedule"("userId");
CREATE INDEX "RetainerSchedule_clientAddress_idx" ON "RetainerSchedule"("clientAddress");

CREATE TABLE "RetainerCycle" (
    "id"            TEXT NOT NULL PRIMARY KEY,
    "scheduleId"    TEXT NOT NULL REFERENCES "RetainerSchedule"("id") ON DELETE CASCADE,
    "dueAt"         TIMESTAMPTZ NOT NULL,
    "gracePeriodEnd" TIMESTAMPTZ NOT NULL,
    "status"        TEXT NOT NULL DEFAULT 'pending', -- pending | paid | overdue | partial
    "paidAt"        TIMESTAMPTZ,
    "paidAmount"    DECIMAL(28,7),
    "txHash"        TEXT,
    "createdAt"     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    "updatedAt"     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX "RetainerCycle_scheduleId_idx" ON "RetainerCycle"("scheduleId");
CREATE INDEX "RetainerCycle_status_idx" ON "RetainerCycle"("status");
CREATE INDEX "RetainerCycle_dueAt_idx" ON "RetainerCycle"("dueAt");

-- ── #1158 SecOps Containment ──────────────────────────────────────────────

CREATE TABLE "WorkspaceContainment" (
    "id"            TEXT NOT NULL PRIMARY KEY,
    "userId"        TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE,
    "incidentId"    TEXT NOT NULL,
    "justification" TEXT NOT NULL,
    "actions"       TEXT[] NOT NULL,  -- SUSPEND_WEBHOOK_EGRESS | PAUSE_WATCHERS | REVOKE_ALL_SESSIONS | FULL_QUARANTINE
    "activatedBy"   TEXT NOT NULL,
    "activatedAt"   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    "liftedAt"      TIMESTAMPTZ,
    "liftedBy"      TEXT,
    "isActive"      BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE INDEX "WorkspaceContainment_userId_idx" ON "WorkspaceContainment"("userId");
CREATE INDEX "WorkspaceContainment_incidentId_idx" ON "WorkspaceContainment"("incidentId");
CREATE INDEX "WorkspaceContainment_isActive_idx" ON "WorkspaceContainment"("isActive");

CREATE TABLE "PlatformAuditLog" (
    "id"          TEXT NOT NULL PRIMARY KEY,
    "eventType"   TEXT NOT NULL,
    "actorId"     TEXT NOT NULL,
    "targetId"    TEXT,
    "payload"     JSONB NOT NULL,
    "createdAt"   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX "PlatformAuditLog_eventType_idx" ON "PlatformAuditLog"("eventType");
CREATE INDEX "PlatformAuditLog_actorId_idx" ON "PlatformAuditLog"("actorId");
CREATE INDEX "PlatformAuditLog_targetId_idx" ON "PlatformAuditLog"("targetId");
