-- CreateEnum
CREATE TYPE "LeadStage" AS ENUM ('New', 'Qualified', 'Follow_up', 'Converted', 'Lost');

-- CreateEnum
CREATE TYPE "ConsentStatus" AS ENUM ('Opted_In', 'Consent_Pending', 'Opted_Out');

-- CreateEnum
CREATE TYPE "ChannelType" AS ENUM ('WhatsApp', 'Telegram');

-- CreateEnum
CREATE TYPE "ChannelStatus" AS ENUM ('connected', 'disconnected', 'connecting');

-- CreateEnum
CREATE TYPE "MessageSenderType" AS ENUM ('Customer', 'Agent', 'AI', 'System');

-- CreateEnum
CREATE TYPE "MessageType" AS ENUM ('text', 'template', 'image', 'document', 'note');

-- CreateEnum
CREATE TYPE "MessageStatus" AS ENUM ('queued', 'sent', 'delivered', 'read', 'failed');

-- CreateEnum
CREATE TYPE "TemplateCategory" AS ENUM ('Marketing', 'Utility', 'Authentication');

-- CreateEnum
CREATE TYPE "TemplateStatus" AS ENUM ('Draft', 'Pending', 'Approved', 'Rejected');

-- CreateTable
CREATE TABLE "Lead" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "assignedTo" UUID,
    "legacyCode" INTEGER,
    "companyName" VARCHAR(191),
    "name" VARCHAR(191) NOT NULL,
    "phone" VARCHAR(32) NOT NULL,
    "email" VARCHAR(191),
    "country" VARCHAR(64),
    "interestedCountry" VARCHAR(64),
    "consentStatus" "ConsentStatus" NOT NULL DEFAULT 'Consent_Pending',
    "consentDate" TIMESTAMP(3),
    "source" VARCHAR(64) NOT NULL,
    "stage" "LeadStage" NOT NULL DEFAULT 'New',
    "lastConversationAt" TIMESTAMP(3),
    "nextFollowupAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "Lead_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LeadNote" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "leadId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "content" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LeadNote_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Contact" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "leadId" UUID,
    "assignedTo" UUID,
    "companyName" VARCHAR(191),
    "name" VARCHAR(191) NOT NULL,
    "phone" VARCHAR(32) NOT NULL,
    "email" VARCHAR(191),
    "channel" VARCHAR(32) NOT NULL DEFAULT 'WhatsApp',
    "source" VARCHAR(64),
    "label" VARCHAR(64),
    "consentStatus" "ConsentStatus" NOT NULL DEFAULT 'Consent_Pending',
    "lastContactedAt" TIMESTAMP(3),
    "customerSince" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "Contact_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContactOrder" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "contactId" UUID NOT NULL,
    "item" VARCHAR(191) NOT NULL,
    "amount" DECIMAL(12,4) NOT NULL,
    "orderDate" TIMESTAMP(3) NOT NULL,
    "status" VARCHAR(64) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ContactOrder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ChannelAccount" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "channelType" "ChannelType" NOT NULL,
    "businessName" VARCHAR(191) NOT NULL,
    "phoneOrUsername" VARCHAR(64) NOT NULL,
    "wabaId" VARCHAR(64),
    "phoneNumberId" VARCHAR(64),
    "accessTokenEncrypted" TEXT,
    "botTokenEncrypted" TEXT,
    "status" "ChannelStatus" NOT NULL DEFAULT 'disconnected',
    "qualityRating" VARCHAR(32),
    "messagingLimit" VARCHAR(64),
    "lastSyncedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ChannelAccount_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Conversation" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "channelAccountId" UUID NOT NULL,
    "leadId" UUID,
    "assignedTo" UUID,
    "channel" "ChannelType" NOT NULL,
    "externalContactId" VARCHAR(64) NOT NULL,
    "tags" JSONB,
    "optedOut" BOOLEAN NOT NULL DEFAULT false,
    "aiPaused" BOOLEAN NOT NULL DEFAULT false,
    "unreadCount" INTEGER NOT NULL DEFAULT 0,
    "lastInboundAt" TIMESTAMP(3),
    "lastMessagePreview" VARCHAR(255),
    "lastMessageAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Conversation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Message" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "conversationId" UUID NOT NULL,
    "senderUserId" UUID,
    "senderType" "MessageSenderType" NOT NULL,
    "externalMessageId" VARCHAR(191),
    "messageType" "MessageType" NOT NULL DEFAULT 'text',
    "body" TEXT NOT NULL,
    "mediaUrl" VARCHAR(512),
    "mediaMimeType" VARCHAR(64),
    "status" "MessageStatus" NOT NULL DEFAULT 'queued',
    "errorReason" VARCHAR(255),
    "isInternalNote" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Message_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WhatsAppTemplate" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "metaTemplateId" VARCHAR(64),
    "name" VARCHAR(128) NOT NULL,
    "title" VARCHAR(191) NOT NULL,
    "category" "TemplateCategory" NOT NULL,
    "language" VARCHAR(32) NOT NULL,
    "status" "TemplateStatus" NOT NULL DEFAULT 'Draft',
    "header" JSONB,
    "body" TEXT NOT NULL,
    "footer" VARCHAR(128),
    "variables" JSONB,
    "buttons" JSONB,
    "rejectionReason" VARCHAR(255),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "WhatsAppTemplate_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Lead_customerId_phone_idx" ON "Lead"("customerId", "phone");
CREATE INDEX "Lead_customerId_email_idx" ON "Lead"("customerId", "email");
CREATE INDEX "Lead_customerId_stage_deletedAt_idx" ON "Lead"("customerId", "stage", "deletedAt");
CREATE INDEX "Lead_customerId_assignedTo_idx" ON "Lead"("customerId", "assignedTo");

-- CreateIndex
CREATE INDEX "LeadNote_customerId_leadId_createdAt_idx" ON "LeadNote"("customerId", "leadId", "createdAt");

-- CreateIndex
CREATE INDEX "Contact_customerId_phone_idx" ON "Contact"("customerId", "phone");
CREATE INDEX "Contact_customerId_email_idx" ON "Contact"("customerId", "email");
CREATE INDEX "Contact_customerId_deletedAt_idx" ON "Contact"("customerId", "deletedAt");

-- CreateIndex
CREATE INDEX "ContactOrder_customerId_contactId_idx" ON "ContactOrder"("customerId", "contactId");

-- CreateIndex
CREATE INDEX "ChannelAccount_customerId_channelType_idx" ON "ChannelAccount"("customerId", "channelType");

-- CreateIndex
CREATE UNIQUE INDEX "Conversation_customerId_channel_externalContactId_key" ON "Conversation"("customerId", "channel", "externalContactId");
CREATE INDEX "Conversation_customerId_assignedTo_lastMessageAt_idx" ON "Conversation"("customerId", "assignedTo", "lastMessageAt");

-- CreateIndex
CREATE UNIQUE INDEX "Message_externalMessageId_key" ON "Message"("externalMessageId");
CREATE INDEX "Message_customerId_conversationId_createdAt_idx" ON "Message"("customerId", "conversationId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "WhatsAppTemplate_customerId_name_language_key" ON "WhatsAppTemplate"("customerId", "name", "language");
CREATE INDEX "WhatsAppTemplate_customerId_status_deletedAt_idx" ON "WhatsAppTemplate"("customerId", "status", "deletedAt");

-- AddForeignKey
ALTER TABLE "Lead" ADD CONSTRAINT "Lead_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Lead" ADD CONSTRAINT "Lead_assignedTo_fkey" FOREIGN KEY ("assignedTo") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LeadNote" ADD CONSTRAINT "LeadNote_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "LeadNote" ADD CONSTRAINT "LeadNote_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "LeadNote" ADD CONSTRAINT "LeadNote_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Contact" ADD CONSTRAINT "Contact_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Contact" ADD CONSTRAINT "Contact_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Contact" ADD CONSTRAINT "Contact_assignedTo_fkey" FOREIGN KEY ("assignedTo") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContactOrder" ADD CONSTRAINT "ContactOrder_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ContactOrder" ADD CONSTRAINT "ContactOrder_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "Contact"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ChannelAccount" ADD CONSTRAINT "ChannelAccount_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Conversation" ADD CONSTRAINT "Conversation_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Conversation" ADD CONSTRAINT "Conversation_channelAccountId_fkey" FOREIGN KEY ("channelAccountId") REFERENCES "ChannelAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Conversation" ADD CONSTRAINT "Conversation_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Conversation" ADD CONSTRAINT "Conversation_assignedTo_fkey" FOREIGN KEY ("assignedTo") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Message" ADD CONSTRAINT "Message_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Message" ADD CONSTRAINT "Message_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Message" ADD CONSTRAINT "Message_senderUserId_fkey" FOREIGN KEY ("senderUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WhatsAppTemplate" ADD CONSTRAINT "WhatsAppTemplate_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
