-- Phase 2 & 3: WhatsApp Business App Coexistence Schema (Forward-Only, Non-Destructive)

DO $$ BEGIN
  CREATE TYPE "ChannelOnboardingMode" AS ENUM ('CLOUD_API', 'COEXISTENCE');
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
  CREATE TYPE "MessageOrigin" AS ENUM ('CRM_API', 'WHATSAPP_BUSINESS_APP', 'CUSTOMER_INBOUND', 'HISTORY_SYNC');
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

ALTER TYPE "MessageType" ADD VALUE IF NOT EXISTS 'audio';
ALTER TYPE "MessageType" ADD VALUE IF NOT EXISTS 'video';
ALTER TYPE "MessageType" ADD VALUE IF NOT EXISTS 'sticker';
ALTER TYPE "MessageType" ADD VALUE IF NOT EXISTS 'interactive';
ALTER TYPE "MessageType" ADD VALUE IF NOT EXISTS 'location';
ALTER TYPE "MessageType" ADD VALUE IF NOT EXISTS 'contacts';
ALTER TYPE "MessageType" ADD VALUE IF NOT EXISTS 'reaction';
ALTER TYPE "MessageType" ADD VALUE IF NOT EXISTS 'unsupported';

ALTER TABLE "ChannelAccount"
  ADD COLUMN IF NOT EXISTS "onboardingMode" "ChannelOnboardingMode" NOT NULL DEFAULT 'CLOUD_API',
  ADD COLUMN IF NOT EXISTS "isOnBizApp" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "coexistenceStatus" VARCHAR(32),
  ADD COLUMN IF NOT EXISTS "contactsSyncStatus" VARCHAR(32),
  ADD COLUMN IF NOT EXISTS "historySyncStatus" VARCHAR(32),
  ADD COLUMN IF NOT EXISTS "lastErrorCode" VARCHAR(64),
  ADD COLUMN IF NOT EXISTS "lastErrorMessage" VARCHAR(255);

ALTER TABLE "Message"
  ADD COLUMN IF NOT EXISTS "origin" "MessageOrigin" NOT NULL DEFAULT 'CRM_API',
  ADD COLUMN IF NOT EXISTS "metadata" JSONB,
  ADD COLUMN IF NOT EXISTS "providerTimestamp" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "Message_customerId_conversationId_providerTimestamp_idx"
  ON "Message"("customerId", "conversationId", "providerTimestamp");
