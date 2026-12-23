CREATE TABLE "WorkspaceOwnershipTransfer" (
    "workspaceId" TEXT NOT NULL PRIMARY KEY REFERENCES "Workspace"("id") ON DELETE CASCADE,
    "id" TEXT NOT NULL UNIQUE,
    "initiatorId" TEXT NOT NULL,
    "recipientId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL
);
