-- CreateTable
CREATE TABLE "LeadSource" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "sourceKey" VARCHAR(64) NOT NULL,
    "name" VARCHAR(128) NOT NULL,
    "connected" BOOLEAN NOT NULL DEFAULT false,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "receivedCount" INTEGER NOT NULL DEFAULT 0,
    "lastSyncAt" TIMESTAMP(3),
    "lastTestStatus" VARCHAR(64),
    "credentialsEncrypted" JSONB,
    "fieldMapping" JSONB,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LeadSource_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MetaAdsWorkspace" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "connected" BOOLEAN NOT NULL DEFAULT false,
    "adAccountId" VARCHAR(64),
    "pageName" VARCHAR(191),
    "dailySpendCap" DECIMAL(12,4),
    "conversionFeedback" BOOLEAN NOT NULL DEFAULT false,
    "campaignsSnapshot" JSONB,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MetaAdsWorkspace_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExternalIntegration" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "softwareName" VARCHAR(128) NOT NULL,
    "category" VARCHAR(64) NOT NULL,
    "apiEndpoint" VARCHAR(255) NOT NULL,
    "authType" VARCHAR(32) NOT NULL,
    "apiKeyEncrypted" TEXT,
    "connected" BOOLEAN NOT NULL DEFAULT false,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "lastSyncAt" TIMESTAMP(3),
    "lastSyncStatus" VARCHAR(64),
    "mappings" JSONB,
    "syncPreferences" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "ExternalIntegration_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExternalSyncLog" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "integrationId" UUID NOT NULL,
    "action" VARCHAR(64) NOT NULL,
    "recordsProcessed" INTEGER NOT NULL DEFAULT 0,
    "successRecords" INTEGER NOT NULL DEFAULT 0,
    "failedRecords" INTEGER NOT NULL DEFAULT 0,
    "status" VARCHAR(32) NOT NULL,
    "message" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ExternalSyncLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GoogleBusinessProfile" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "status" VARCHAR(32) NOT NULL DEFAULT 'disconnected',
    "googleEmail" VARCHAR(191),
    "placeId" VARCHAR(128),
    "locationName" VARCHAR(191),
    "tokensEncrypted" JSONB,
    "lastSyncAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GoogleBusinessProfile_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GooglePlacesSearch" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "keyword" VARCHAR(191) NOT NULL,
    "category" VARCHAR(128),
    "location" VARCHAR(191),
    "totalFound" INTEGER NOT NULL DEFAULT 0,
    "status" VARCHAR(32) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GooglePlacesSearch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GoogleExtractedBusiness" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "searchId" UUID,
    "name" VARCHAR(191) NOT NULL,
    "category" VARCHAR(128),
    "phone" VARCHAR(32),
    "email" VARCHAR(191),
    "website" VARCHAR(255),
    "address" VARCHAR(255),
    "city" VARCHAR(64),
    "country" VARCHAR(64),
    "placeId" VARCHAR(128),
    "rating" DECIMAL(3,2),
    "reviewCount" INTEGER NOT NULL DEFAULT 0,
    "source" VARCHAR(64) NOT NULL DEFAULT 'Google Places',
    "status" VARCHAR(32) NOT NULL DEFAULT 'Extracted',
    "extractedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GoogleExtractedBusiness_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InstagramCommentRule" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "keyword" VARCHAR(128) NOT NULL,
    "publicReply" TEXT,
    "privateReply" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "InstagramCommentRule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InstagramCommentLog" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "ruleId" UUID,
    "commenter" VARCHAR(128) NOT NULL,
    "postId" VARCHAR(128),
    "keyword" VARCHAR(128) NOT NULL,
    "status" VARCHAR(128) NOT NULL,
    "guardrailExpiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InstagramCommentLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlatformSetting" (
    "id" UUID NOT NULL,
    "key" VARCHAR(64) NOT NULL,
    "value" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PlatformSetting_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MetaTechPartnerApplication" (
    "id" UUID NOT NULL,
    "applicationCode" VARCHAR(64) NOT NULL,
    "track" VARCHAR(128) NOT NULL,
    "status" VARCHAR(32) NOT NULL DEFAULT 'Draft',
    "businessInfo" JSONB,
    "verificationChecklist" JSONB,
    "documents" JSONB,
    "permissions" JSONB,
    "rejectionReason" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MetaTechPartnerApplication_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Notification" (
    "id" UUID NOT NULL,
    "customerId" UUID,
    "userId" UUID,
    "targetRole" VARCHAR(32) NOT NULL,
    "type" VARCHAR(64) NOT NULL,
    "title" VARCHAR(191) NOT NULL,
    "message" TEXT NOT NULL,
    "route" VARCHAR(191),
    "isRead" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Notification_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ImportExportJob" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "jobType" VARCHAR(32) NOT NULL,
    "module" VARCHAR(64) NOT NULL,
    "status" VARCHAR(32) NOT NULL,
    "fileKey" VARCHAR(255),
    "totalRows" INTEGER NOT NULL DEFAULT 0,
    "processedRows" INTEGER NOT NULL DEFAULT 0,
    "failedRows" INTEGER NOT NULL DEFAULT 0,
    "errorReport" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "ImportExportJob_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "LeadSource_customerId_sourceKey_key" ON "LeadSource"("customerId", "sourceKey");

-- CreateIndex
CREATE UNIQUE INDEX "MetaAdsWorkspace_customerId_key" ON "MetaAdsWorkspace"("customerId");

-- CreateIndex
CREATE INDEX "ExternalIntegration_customerId_deletedAt_idx" ON "ExternalIntegration"("customerId", "deletedAt");

-- CreateIndex
CREATE INDEX "ExternalSyncLog_customerId_integrationId_createdAt_idx" ON "ExternalSyncLog"("customerId", "integrationId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "GoogleBusinessProfile_customerId_key" ON "GoogleBusinessProfile"("customerId");

-- CreateIndex
CREATE INDEX "GooglePlacesSearch_customerId_createdAt_idx" ON "GooglePlacesSearch"("customerId", "createdAt");

-- CreateIndex
CREATE INDEX "GoogleExtractedBusiness_customerId_status_extractedAt_idx" ON "GoogleExtractedBusiness"("customerId", "status", "extractedAt");
CREATE INDEX "GoogleExtractedBusiness_customerId_placeId_idx" ON "GoogleExtractedBusiness"("customerId", "placeId");

-- CreateIndex
CREATE INDEX "InstagramCommentRule_customerId_enabled_idx" ON "InstagramCommentRule"("customerId", "enabled");

-- CreateIndex
CREATE INDEX "InstagramCommentLog_customerId_commenter_guardrailExpiresAt_idx" ON "InstagramCommentLog"("customerId", "commenter", "guardrailExpiresAt");
CREATE INDEX "InstagramCommentLog_customerId_createdAt_idx" ON "InstagramCommentLog"("customerId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "PlatformSetting_key_key" ON "PlatformSetting"("key");

-- CreateIndex
CREATE UNIQUE INDEX "MetaTechPartnerApplication_applicationCode_key" ON "MetaTechPartnerApplication"("applicationCode");

-- CreateIndex
CREATE INDEX "Notification_customerId_userId_isRead_idx" ON "Notification"("customerId", "userId", "isRead");

-- CreateIndex
CREATE INDEX "ImportExportJob_customerId_createdAt_idx" ON "ImportExportJob"("customerId", "createdAt");

-- AddForeignKey
ALTER TABLE "LeadSource" ADD CONSTRAINT "LeadSource_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MetaAdsWorkspace" ADD CONSTRAINT "MetaAdsWorkspace_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExternalIntegration" ADD CONSTRAINT "ExternalIntegration_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExternalSyncLog" ADD CONSTRAINT "ExternalSyncLog_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ExternalSyncLog" ADD CONSTRAINT "ExternalSyncLog_integrationId_fkey" FOREIGN KEY ("integrationId") REFERENCES "ExternalIntegration"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GoogleBusinessProfile" ADD CONSTRAINT "GoogleBusinessProfile_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GooglePlacesSearch" ADD CONSTRAINT "GooglePlacesSearch_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GoogleExtractedBusiness" ADD CONSTRAINT "GoogleExtractedBusiness_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "GoogleExtractedBusiness" ADD CONSTRAINT "GoogleExtractedBusiness_searchId_fkey" FOREIGN KEY ("searchId") REFERENCES "GooglePlacesSearch"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InstagramCommentRule" ADD CONSTRAINT "InstagramCommentRule_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InstagramCommentLog" ADD CONSTRAINT "InstagramCommentLog_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "InstagramCommentLog" ADD CONSTRAINT "InstagramCommentLog_ruleId_fkey" FOREIGN KEY ("ruleId") REFERENCES "InstagramCommentRule"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ImportExportJob" ADD CONSTRAINT "ImportExportJob_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ImportExportJob" ADD CONSTRAINT "ImportExportJob_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
