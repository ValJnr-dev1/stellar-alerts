-- Ledger-referenced balance snapshots per wallet, network and asset (#1209).
-- Additive only: a new table, its indexes and a foreign key to Wallet.

-- CreateTable
CREATE TABLE "BalanceSnapshot" (
    "id" TEXT NOT NULL,
    "walletId" TEXT NOT NULL,
    "network" TEXT NOT NULL,
    "asset" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "amount" TEXT,
    "ledgerSequence" INTEGER NOT NULL,
    "observedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BalanceSnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "BalanceSnapshot_walletId_network_asset_ledgerSequence_key" ON "BalanceSnapshot"("walletId", "network", "asset", "ledgerSequence");

-- CreateIndex
CREATE INDEX "BalanceSnapshot_walletId_observedAt_idx" ON "BalanceSnapshot"("walletId", "observedAt");

-- AddForeignKey
ALTER TABLE "BalanceSnapshot" ADD CONSTRAINT "BalanceSnapshot_walletId_fkey" FOREIGN KEY ("walletId") REFERENCES "Wallet"("id") ON DELETE CASCADE ON UPDATE CASCADE;
