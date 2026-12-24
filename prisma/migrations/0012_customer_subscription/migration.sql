-- Additive, nullable subscription fields on "Customer". Existing rows keep NULLs
-- (NULL expiry = no subscription limit), so no existing workspace becomes blocked.

-- CreateEnum
CREATE TYPE "SubscriptionStatus" AS ENUM ('Active', 'Expired');

-- AlterTable
ALTER TABLE "Customer"
  ADD COLUMN "subscriptionStartDate" TIMESTAMP(3),
  ADD COLUMN "subscriptionDurationMonths" INTEGER,
  ADD COLUMN "contractAmount" DECIMAL(12,2),
  ADD COLUMN "subscriptionExpiresAt" TIMESTAMP(3),
  ADD COLUMN "subscriptionStatus" "SubscriptionStatus",
  ADD COLUMN "subscriptionReminderSentAt" TIMESTAMP(3),
  ADD COLUMN "subscriptionExpiredNotifiedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "Customer_subscriptionExpiresAt_idx" ON "Customer"("subscriptionExpiresAt");
