-- Phase 1: Reliable Meta Webhook Event Persistence & Tenant-Safe Channel Indexes

CREATE TABLE IF NOT EXISTS "MetaWebhookEvent" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "idempotencyKey" VARCHAR(128) NOT NULL,
  "objectType" VARCHAR(64) NOT NULL,
  "entryId" VARCHAR(64),
  "phoneNumberId" VARCHAR(64),
  "customerId" UUID,
  "payload" JSONB NOT NULL,
  "status" VARCHAR(32) NOT NULL DEFAULT 'received',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "lastError" TEXT,
  "processedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "MetaWebhookEvent_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "MetaWebhookEvent_idempotencyKey_key"
  ON "MetaWebhookEvent"("idempotencyKey");

CREATE INDEX IF NOT EXISTS "MetaWebhookEvent_status_createdAt_idx"
  ON "MetaWebhookEvent"("status", "createdAt");

CREATE INDEX IF NOT EXISTS "MetaWebhookEvent_customerId_createdAt_idx"
  ON "MetaWebhookEvent"("customerId", "createdAt");

CREATE INDEX IF NOT EXISTS "MetaWebhookEvent_phoneNumberId_createdAt_idx"
  ON "MetaWebhookEvent"("phoneNumberId", "createdAt");

CREATE INDEX IF NOT EXISTS "ChannelAccount_phoneNumberId_status_idx"
  ON "ChannelAccount"("phoneNumberId", "status");

CREATE INDEX IF NOT EXISTS "ChannelAccount_wabaId_idx"
  ON "ChannelAccount"("wabaId");

-- Enforce cross-tenant uniqueness for actively connected WhatsApp Phone Number IDs
CREATE UNIQUE INDEX IF NOT EXISTS "ChannelAccount_active_whatsapp_phoneNumberId_key"
  ON "ChannelAccount"("phoneNumberId")
  WHERE "channelType" = 'WhatsApp' AND "status" = 'connected' AND "phoneNumberId" IS NOT NULL;
