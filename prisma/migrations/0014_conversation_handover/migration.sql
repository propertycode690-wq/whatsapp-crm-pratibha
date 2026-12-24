-- Additive AI -> human handover state on "Conversation". Existing rows default to 'None'
-- (AI handling unchanged); no data is modified.

-- CreateEnum
CREATE TYPE "HandoverStatus" AS ENUM ('None', 'Pending', 'Assigned');

-- AlterTable
ALTER TABLE "Conversation"
  ADD COLUMN "handoverStatus" "HandoverStatus" NOT NULL DEFAULT 'None',
  ADD COLUMN "handoverReason" VARCHAR(64),
  ADD COLUMN "handoverNote" VARCHAR(500),
  ADD COLUMN "handoverRequestedAt" TIMESTAMP(3),
  ADD COLUMN "handoverRequestedBy" UUID,
  ADD COLUMN "handoverReminderSentAt" TIMESTAMP(3),
  ADD COLUMN "aiFailureCount" INTEGER NOT NULL DEFAULT 0;

-- CreateIndex
CREATE INDEX "Conversation_customerId_handoverStatus_idx" ON "Conversation"("customerId", "handoverStatus");
