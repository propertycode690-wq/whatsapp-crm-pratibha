-- Additive: Instagram DM keyword rules + per-event idempotency for comment/DM automation.
-- Existing rules default to trigger = 'comment' (current behaviour); no data is modified.

-- AlterTable
ALTER TABLE "InstagramCommentRule" ADD COLUMN "trigger" VARCHAR(16) NOT NULL DEFAULT 'comment';

-- AlterTable
ALTER TABLE "InstagramCommentLog"
  ADD COLUMN "eventType" VARCHAR(16) NOT NULL DEFAULT 'comment',
  ADD COLUMN "eventKey" VARCHAR(160),
  ADD COLUMN "publicReplyId" VARCHAR(128),
  ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- CreateIndex (NULL eventKey rows from before this migration are unaffected)
CREATE UNIQUE INDEX "InstagramCommentLog_customerId_eventKey_key" ON "InstagramCommentLog"("customerId", "eventKey");
