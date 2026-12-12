-- CreateEnum
CREATE TYPE "CampaignType" AS ENUM ('Bulk', 'Manual');

-- CreateEnum
CREATE TYPE "CampaignStatus" AS ENUM ('Draft', 'Scheduled', 'Running', 'Paused', 'Completed', 'Cancelled');

-- CreateEnum
CREATE TYPE "RecipientStatus" AS ENUM ('Pending', 'Sent', 'Delivered', 'Read', 'Failed');

-- CreateEnum
CREATE TYPE "AutomationTriggerType" AS ENUM ('SCHEDULE_ANNUAL', 'EVENT_RELATIVE', 'SCHEDULE_ONCE', 'EXTERNAL_EVENT', 'SCHEDULE_RECURRING');

-- CreateEnum
CREATE TYPE "AutomationStatus" AS ENUM ('Draft', 'Active', 'Paused', 'Disabled');

-- CreateEnum
CREATE TYPE "ExecutionStatus" AS ENUM ('Success', 'Failed', 'Skipped');

-- CreateEnum
CREATE TYPE "AppointmentStatus" AS ENUM ('Scheduled', 'Confirmed', 'Completed', 'Missed', 'Rescheduled', 'Cancelled');

-- CreateEnum
CREATE TYPE "InvoiceStatus" AS ENUM ('Overdue', 'Pending', 'Partially_Paid', 'Paid');

-- CreateTable
CREATE TABLE "AudienceGroup" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "name" VARCHAR(128) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AudienceGroup_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AudienceContact" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "groupId" UUID,
    "name" VARCHAR(191) NOT NULL,
    "phone" VARCHAR(32) NOT NULL,
    "dob" VARCHAR(32),
    "email" VARCHAR(191),
    "city" VARCHAR(64),
    "importSource" VARCHAR(32) NOT NULL DEFAULT 'MANUAL',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AudienceContact_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Campaign" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "templateId" UUID,
    "channel" "ChannelType" NOT NULL DEFAULT 'WhatsApp',
    "name" VARCHAR(191) NOT NULL,
    "description" TEXT,
    "type" "CampaignType" NOT NULL DEFAULT 'Bulk',
    "status" "CampaignStatus" NOT NULL DEFAULT 'Draft',
    "templateSnapshot" JSONB,
    "variableMappings" JSONB,
    "audienceSource" VARCHAR(32) NOT NULL,
    "audienceGroupName" VARCHAR(128),
    "totalRecipients" INTEGER NOT NULL DEFAULT 0,
    "stats" JSONB,
    "scheduledFor" TIMESTAMP(3),
    "timezone" VARCHAR(64),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "Campaign_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CampaignRecipient" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "campaignId" UUID NOT NULL,
    "audienceContactId" UUID,
    "name" VARCHAR(191) NOT NULL,
    "phone" VARCHAR(32) NOT NULL,
    "status" "RecipientStatus" NOT NULL DEFAULT 'Pending',
    "externalMessageId" VARCHAR(191),
    "errorReason" VARCHAR(255),
    "sentAt" TIMESTAMP(3),
    "deliveredAt" TIMESTAMP(3),
    "readAt" TIMESTAMP(3),

    CONSTRAINT "CampaignRecipient_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Automation" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "templateId" UUID,
    "name" VARCHAR(191) NOT NULL,
    "description" TEXT,
    "type" VARCHAR(64) NOT NULL,
    "triggerType" "AutomationTriggerType" NOT NULL,
    "quietHours" JSONB,
    "conditions" JSONB,
    "audienceConfig" JSONB,
    "variableMappings" JSONB,
    "schedule" JSONB,
    "status" "AutomationStatus" NOT NULL DEFAULT 'Draft',
    "stats" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "Automation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AutomationExecution" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "automationId" UUID NOT NULL,
    "recipientName" VARCHAR(191) NOT NULL,
    "recipientPhone" VARCHAR(32) NOT NULL,
    "status" "ExecutionStatus" NOT NULL,
    "reason" VARCHAR(255),
    "duplicateKey" VARCHAR(191),
    "isTest" BOOLEAN NOT NULL DEFAULT false,
    "executedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AutomationExecution_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FestivalCampaign" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "templateId" UUID,
    "name" VARCHAR(191) NOT NULL,
    "festivalKey" VARCHAR(64) NOT NULL,
    "year" INTEGER NOT NULL,
    "celebrationDate" TIMESTAMP(3) NOT NULL,
    "audienceGroup" VARCHAR(128),
    "status" "CampaignStatus" NOT NULL DEFAULT 'Draft',
    "stats" JSONB,
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FestivalCampaign_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Appointment" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "contactId" UUID,
    "customerName" VARCHAR(191) NOT NULL,
    "phone" VARCHAR(32) NOT NULL,
    "appointmentType" VARCHAR(128) NOT NULL,
    "counselorName" VARCHAR(191),
    "scheduledDate" VARCHAR(32) NOT NULL,
    "scheduledTime" VARCHAR(32) NOT NULL,
    "timezone" VARCHAR(64),
    "status" "AppointmentStatus" NOT NULL DEFAULT 'Scheduled',
    "source" VARCHAR(64) NOT NULL,
    "reminderStatus" VARCHAR(64),
    "remindersSent" INTEGER NOT NULL DEFAULT 0,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Appointment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentInvoice" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "contactId" UUID,
    "invoiceNumber" VARCHAR(64) NOT NULL,
    "clientName" VARCHAR(191) NOT NULL,
    "phone" VARCHAR(32) NOT NULL,
    "email" VARCHAR(191),
    "totalAmount" DECIMAL(12,4) NOT NULL,
    "paidAmount" DECIMAL(12,4) NOT NULL DEFAULT 0.0000,
    "outstandingAmount" DECIMAL(12,4) NOT NULL,
    "currency" VARCHAR(16) NOT NULL DEFAULT 'USD',
    "dueDate" TIMESTAMP(3) NOT NULL,
    "status" "InvoiceStatus" NOT NULL DEFAULT 'Pending',
    "sourceId" VARCHAR(64),
    "reminderStatus" VARCHAR(64),
    "reminderCount" INTEGER NOT NULL DEFAULT 0,
    "items" JSONB,
    "paymentsHistory" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PaymentInvoice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PaymentReminderRule" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "rules" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PaymentReminderRule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AiAgentConfig" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "agentEnabled" BOOLEAN NOT NULL DEFAULT false,
    "automationEnabled" BOOLEAN NOT NULL DEFAULT false,
    "selectedProvider" VARCHAR(32) NOT NULL DEFAULT 'chatgpt',
    "autoFallbackEnabled" BOOLEAN NOT NULL DEFAULT true,
    "fallbackProvider" VARCHAR(32),
    "monthlySpendCapUsd" DECIMAL(12,4) NOT NULL DEFAULT 50.0000,
    "providerCredentialsEncrypted" JSONB,
    "systemInstructions" TEXT,
    "settings" JSONB,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AiAgentConfig_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AiKnowledgeItem" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "type" VARCHAR(32) NOT NULL,
    "title" VARCHAR(191) NOT NULL,
    "content" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "AiKnowledgeItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AiActivityLog" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "conversationId" UUID,
    "provider" VARCHAR(32) NOT NULL,
    "activityType" VARCHAR(64) NOT NULL,
    "details" TEXT NOT NULL,
    "status" VARCHAR(32) NOT NULL,
    "tokenCostUsd" DECIMAL(10,4),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AiActivityLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AudienceGroup_customerId_name_key" ON "AudienceGroup"("customerId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "AudienceContact_customerId_phone_key" ON "AudienceContact"("customerId", "phone");
CREATE INDEX "AudienceContact_customerId_groupId_idx" ON "AudienceContact"("customerId", "groupId");

-- CreateIndex
CREATE INDEX "Campaign_customerId_status_deletedAt_idx" ON "Campaign"("customerId", "status", "deletedAt");

-- CreateIndex
CREATE INDEX "CampaignRecipient_customerId_campaignId_status_idx" ON "CampaignRecipient"("customerId", "campaignId", "status");
CREATE INDEX "CampaignRecipient_externalMessageId_idx" ON "CampaignRecipient"("externalMessageId");

-- CreateIndex
CREATE INDEX "Automation_customerId_status_deletedAt_idx" ON "Automation"("customerId", "status", "deletedAt");

-- CreateIndex
CREATE INDEX "AutomationExecution_customerId_duplicateKey_idx" ON "AutomationExecution"("customerId", "duplicateKey");
CREATE INDEX "AutomationExecution_customerId_automationId_executedAt_idx" ON "AutomationExecution"("customerId", "automationId", "executedAt");

-- CreateIndex
CREATE INDEX "FestivalCampaign_customerId_year_idx" ON "FestivalCampaign"("customerId", "year");

-- CreateIndex
CREATE INDEX "Appointment_customerId_status_scheduledDate_idx" ON "Appointment"("customerId", "status", "scheduledDate");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentInvoice_customerId_invoiceNumber_key" ON "PaymentInvoice"("customerId", "invoiceNumber");
CREATE INDEX "PaymentInvoice_customerId_status_dueDate_idx" ON "PaymentInvoice"("customerId", "status", "dueDate");

-- CreateIndex
CREATE UNIQUE INDEX "PaymentReminderRule_customerId_key" ON "PaymentReminderRule"("customerId");

-- CreateIndex
CREATE UNIQUE INDEX "AiAgentConfig_customerId_key" ON "AiAgentConfig"("customerId");

-- CreateIndex
CREATE INDEX "AiKnowledgeItem_customerId_deletedAt_idx" ON "AiKnowledgeItem"("customerId", "deletedAt");

-- CreateIndex
CREATE INDEX "AiActivityLog_customerId_createdAt_idx" ON "AiActivityLog"("customerId", "createdAt");

-- AddForeignKey
ALTER TABLE "AudienceGroup" ADD CONSTRAINT "AudienceGroup_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AudienceContact" ADD CONSTRAINT "AudienceContact_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "AudienceContact" ADD CONSTRAINT "AudienceContact_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "AudienceGroup"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Campaign" ADD CONSTRAINT "Campaign_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Campaign" ADD CONSTRAINT "Campaign_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "WhatsAppTemplate"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CampaignRecipient" ADD CONSTRAINT "CampaignRecipient_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CampaignRecipient" ADD CONSTRAINT "CampaignRecipient_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "Campaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CampaignRecipient" ADD CONSTRAINT "CampaignRecipient_audienceContactId_fkey" FOREIGN KEY ("audienceContactId") REFERENCES "AudienceContact"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Automation" ADD CONSTRAINT "Automation_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Automation" ADD CONSTRAINT "Automation_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "WhatsAppTemplate"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AutomationExecution" ADD CONSTRAINT "AutomationExecution_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "AutomationExecution" ADD CONSTRAINT "AutomationExecution_automationId_fkey" FOREIGN KEY ("automationId") REFERENCES "Automation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FestivalCampaign" ADD CONSTRAINT "FestivalCampaign_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "FestivalCampaign" ADD CONSTRAINT "FestivalCampaign_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "WhatsAppTemplate"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Appointment" ADD CONSTRAINT "Appointment_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Appointment" ADD CONSTRAINT "Appointment_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "Contact"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentInvoice" ADD CONSTRAINT "PaymentInvoice_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PaymentInvoice" ADD CONSTRAINT "PaymentInvoice_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "Contact"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PaymentReminderRule" ADD CONSTRAINT "PaymentReminderRule_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WalletTransaction" ADD CONSTRAINT "WalletTransaction_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "Campaign"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AiAgentConfig" ADD CONSTRAINT "AiAgentConfig_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AiKnowledgeItem" ADD CONSTRAINT "AiKnowledgeItem_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AiActivityLog" ADD CONSTRAINT "AiActivityLog_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
