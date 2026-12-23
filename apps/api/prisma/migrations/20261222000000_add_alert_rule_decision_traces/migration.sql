-- CreateTable
CREATE TABLE "AlertRuleDecisionTrace" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "workspaceId" TEXT,
    "ruleId" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "txHash" TEXT NOT NULL,
    "ruleVersion" INTEGER NOT NULL,
    "matched" BOOLEAN NOT NULL,
    "reasonCodes" JSONB NOT NULL,
    "evaluatedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AlertRuleDecisionTrace_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AlertRuleDecisionTrace_ruleId_createdAt_idx" ON "AlertRuleDecisionTrace"("ruleId", "createdAt");

-- CreateIndex
CREATE INDEX "AlertRuleDecisionTrace_workspaceId_createdAt_idx" ON "AlertRuleDecisionTrace"("workspaceId", "createdAt");

-- CreateIndex
CREATE INDEX "AlertRuleDecisionTrace_userId_createdAt_idx" ON "AlertRuleDecisionTrace"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "AlertRuleDecisionTrace_paymentId_createdAt_idx" ON "AlertRuleDecisionTrace"("paymentId", "createdAt");
