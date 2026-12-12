-- Phase 2: Meta Option A (WhatsApp Embedded Signup + Facebook & Instagram Lead Ads)

ALTER TABLE "ChannelAccount"
  ADD COLUMN IF NOT EXISTS "metaUserId" VARCHAR(64),
  ADD COLUMN IF NOT EXISTS "businessPortfolioId" VARCHAR(64),
  ADD COLUMN IF NOT EXISTS "tokenType" VARCHAR(32),
  ADD COLUMN IF NOT EXISTS "tokenExpiresAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "grantedScopes" JSONB,
  ADD COLUMN IF NOT EXISTS "webhookSubscribed" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS "ChannelAccount_customerId_phoneNumberId_idx"
  ON "ChannelAccount"("customerId", "phoneNumberId");

ALTER TABLE "LeadSource"
  ADD COLUMN IF NOT EXISTS "externalAccountId" VARCHAR(128),
  ADD COLUMN IF NOT EXISTS "tokenExpiresAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "metadata" JSONB;

CREATE INDEX IF NOT EXISTS "LeadSource_sourceKey_externalAccountId_idx"
  ON "LeadSource"("sourceKey", "externalAccountId");

