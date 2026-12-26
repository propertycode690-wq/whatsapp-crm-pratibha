-- Additive: soft delete support for conversations (preserves billing/audit/opt-out history).

-- AlterTable
ALTER TABLE "Conversation" ADD COLUMN "deletedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "Conversation_customerId_deletedAt_idx" ON "Conversation"("customerId", "deletedAt");
