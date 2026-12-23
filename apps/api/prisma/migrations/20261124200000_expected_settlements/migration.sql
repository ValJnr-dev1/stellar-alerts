CREATE SEQUENCE "MerchantMemoId" AS BIGINT;

CREATE TABLE "ExpectedSettlement" (
  "id" TEXT PRIMARY KEY,
  "walletId" TEXT NOT NULL REFERENCES "Wallet"("id") ON DELETE CASCADE,
  "workspaceId" TEXT NOT NULL REFERENCES "Workspace"("id") ON DELETE CASCADE,
  "kind" TEXT NOT NULL,
  "memo" TEXT NOT NULL,
  "asset" TEXT NOT NULL,
  "issuer" TEXT NOT NULL DEFAULT '',
  "amount" DECIMAL(65,30) NOT NULL,
  "received" DECIMAL(65,30) NOT NULL DEFAULT 0,
  "tolerance" DECIMAL(65,30) NOT NULL DEFAULT 0,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  UNIQUE ("walletId", "kind", "memo", "asset", "issuer")
);

CREATE INDEX "ExpectedSettlement_workspaceId_kind_createdAt_idx"
  ON "ExpectedSettlement" ("workspaceId", "kind", "createdAt");

CREATE TABLE "SettlementDiscrepancy" (
  "id" TEXT PRIMARY KEY,
  "settlementId" TEXT NOT NULL REFERENCES "ExpectedSettlement"("id") ON DELETE CASCADE,
  "pagingToken" TEXT NOT NULL,
  "code" TEXT NOT NULL,
  "delta" DECIMAL(65,30) NOT NULL,
  "receivedAt" TIMESTAMP(3) NOT NULL,
  UNIQUE ("settlementId", "pagingToken", "code")
);

CREATE TABLE "SettlementOperation" (
  "walletId" TEXT NOT NULL REFERENCES "Wallet"("id") ON DELETE CASCADE,
  "pagingToken" TEXT NOT NULL,
  PRIMARY KEY ("walletId", "pagingToken")
);
