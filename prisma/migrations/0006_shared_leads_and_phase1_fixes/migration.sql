-- Phase 1: Shared Leads Pool, Attribution Tracking, Global Deduplication & Multi-Tenant Channel Constraints
-- Non-destructive forward-only migration preserving all existing customer, contact, conversation, and lead data.

-- 1. Relax NOT NULL on Lead.customerId, LeadNote.customerId, ImportExportJob.customerId, and ExternalSyncLog.integrationId
ALTER TABLE "Lead" ALTER COLUMN "customerId" DROP NOT NULL;
ALTER TABLE "LeadNote" ALTER COLUMN "customerId" DROP NOT NULL;
ALTER TABLE "ImportExportJob" ALTER COLUMN "customerId" DROP NOT NULL;
ALTER TABLE "ExternalSyncLog" ALTER COLUMN "integrationId" DROP NOT NULL;

ALTER TABLE "ExternalSyncLog" DROP CONSTRAINT IF EXISTS "ExternalSyncLog_integrationId_fkey";
ALTER TABLE "ExternalSyncLog"
  ADD CONSTRAINT "ExternalSyncLog_integrationId_fkey"
  FOREIGN KEY ("integrationId") REFERENCES "ExternalIntegration"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

-- 2. Add Shared Leads tracking, normalized phone, and Ads/Source attribution fields on Lead
ALTER TABLE "Lead"
  ADD COLUMN IF NOT EXISTS "createdByUserId" UUID,
  ADD COLUMN IF NOT EXISTS "leadSourceId" UUID,
  ADD COLUMN IF NOT EXISTS "phoneNormalized" VARCHAR(32),
  ADD COLUMN IF NOT EXISTS "externalLeadId" VARCHAR(128),
  ADD COLUMN IF NOT EXISTS "externalCampaignId" VARCHAR(128),
  ADD COLUMN IF NOT EXISTS "externalCampaignName" VARCHAR(191),
  ADD COLUMN IF NOT EXISTS "externalAdId" VARCHAR(128),
  ADD COLUMN IF NOT EXISTS "externalFormId" VARCHAR(128),
  ADD COLUMN IF NOT EXISTS "attributionMeta" JSONB;

-- 3. Add FKs for createdByUserId and leadSourceId safely
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'Lead_createdByUserId_fkey'
  ) THEN
    ALTER TABLE "Lead"
      ADD CONSTRAINT "Lead_createdByUserId_fkey"
      FOREIGN KEY ("createdByUserId") REFERENCES "User"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'Lead_leadSourceId_fkey'
  ) THEN
    ALTER TABLE "Lead"
      ADD CONSTRAINT "Lead_leadSourceId_fkey"
      FOREIGN KEY ("leadSourceId") REFERENCES "LeadSource"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

-- 4. Backfill phoneNormalized cleanly without overwriting any existing phone or customerId
UPDATE "Lead"
SET "phoneNormalized" = CASE
  WHEN REGEXP_REPLACE("phone", '[^0-9]', '', 'g') <> '' THEN '+' || REGEXP_REPLACE("phone", '[^0-9]', '', 'g')
  ELSE NULL
END
WHERE "phoneNormalized" IS NULL;

-- 5. Lookup & Attribution Indexes
CREATE INDEX IF NOT EXISTS "Lead_phoneNormalized_deletedAt_idx" ON "Lead"("phoneNormalized", "deletedAt");
CREATE INDEX IF NOT EXISTS "Lead_createdByUserId_idx" ON "Lead"("createdByUserId");
CREATE INDEX IF NOT EXISTS "Lead_createdAt_idx" ON "Lead"("createdAt");
CREATE INDEX IF NOT EXISTS "Lead_externalCampaignId_idx" ON "Lead"("externalCampaignId");

-- 6. Partial Unique Indexes for active shared phone deduplication & active WhatsApp phoneNumberId ownership
CREATE UNIQUE INDEX IF NOT EXISTS "Lead_active_phoneNormalized_shared_key"
  ON "Lead"("phoneNormalized")
  WHERE "deletedAt" IS NULL AND "phoneNormalized" IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "ChannelAccount_active_phoneNumberId_key"
  ON "ChannelAccount"("phoneNumberId")
  WHERE "status" = 'connected' AND "phoneNumberId" IS NOT NULL;

