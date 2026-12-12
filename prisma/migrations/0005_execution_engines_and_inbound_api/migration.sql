-- AlterTable
ALTER TABLE "Contact" ADD COLUMN "dateOfBirth" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "Appointment" ADD COLUMN "externalAppointmentId" VARCHAR(128);

-- CreateTable
CREATE TABLE "ScheduledAutomationJob" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "automationId" UUID,
    "appointmentId" UUID,
    "invoiceId" UUID,
    "contactId" UUID,
    "eventType" VARCHAR(64) NOT NULL,
    "recipientName" VARCHAR(191) NOT NULL,
    "recipientPhone" VARCHAR(32) NOT NULL,
    "payload" JSONB,
    "scheduledFor" TIMESTAMP(3) NOT NULL,
    "status" VARCHAR(32) NOT NULL DEFAULT 'Pending',
    "cancelReason" VARCHAR(255),
    "executedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ScheduledAutomationJob_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WorkspaceApiKey" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "integrationId" UUID,
    "name" VARCHAR(128) NOT NULL,
    "keyPrefix" VARCHAR(32) NOT NULL,
    "keyHash" VARCHAR(128) NOT NULL,
    "lastUsedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WorkspaceApiKey_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InboundEventReceipt" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "integrationId" UUID,
    "externalEventId" VARCHAR(191) NOT NULL,
    "eventType" VARCHAR(64) NOT NULL,
    "status" VARCHAR(32) NOT NULL,
    "payloadHash" VARCHAR(64),
    "responseSummary" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InboundEventReceipt_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Appointment_customerId_externalAppointmentId_idx" ON "Appointment"("customerId", "externalAppointmentId");

-- CreateIndex
CREATE INDEX "ScheduledAutomationJob_status_scheduledFor_idx" ON "ScheduledAutomationJob"("status", "scheduledFor");

-- CreateIndex
CREATE INDEX "ScheduledAutomationJob_customerId_appointmentId_status_idx" ON "ScheduledAutomationJob"("customerId", "appointmentId", "status");

-- CreateIndex
CREATE INDEX "ScheduledAutomationJob_customerId_invoiceId_status_idx" ON "ScheduledAutomationJob"("customerId", "invoiceId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "WorkspaceApiKey_keyHash_key" ON "WorkspaceApiKey"("keyHash");

-- CreateIndex
CREATE INDEX "WorkspaceApiKey_customerId_revokedAt_idx" ON "WorkspaceApiKey"("customerId", "revokedAt");

-- CreateIndex
CREATE INDEX "InboundEventReceipt_customerId_createdAt_idx" ON "InboundEventReceipt"("customerId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "InboundEventReceipt_customerId_externalEventId_key" ON "InboundEventReceipt"("customerId", "externalEventId");

-- AddForeignKey
ALTER TABLE "ScheduledAutomationJob" ADD CONSTRAINT "ScheduledAutomationJob_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScheduledAutomationJob" ADD CONSTRAINT "ScheduledAutomationJob_automationId_fkey" FOREIGN KEY ("automationId") REFERENCES "Automation"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScheduledAutomationJob" ADD CONSTRAINT "ScheduledAutomationJob_appointmentId_fkey" FOREIGN KEY ("appointmentId") REFERENCES "Appointment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScheduledAutomationJob" ADD CONSTRAINT "ScheduledAutomationJob_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "PaymentInvoice"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ScheduledAutomationJob" ADD CONSTRAINT "ScheduledAutomationJob_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "Contact"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkspaceApiKey" ADD CONSTRAINT "WorkspaceApiKey_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkspaceApiKey" ADD CONSTRAINT "WorkspaceApiKey_integrationId_fkey" FOREIGN KEY ("integrationId") REFERENCES "ExternalIntegration"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InboundEventReceipt" ADD CONSTRAINT "InboundEventReceipt_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InboundEventReceipt" ADD CONSTRAINT "InboundEventReceipt_integrationId_fkey" FOREIGN KEY ("integrationId") REFERENCES "ExternalIntegration"("id") ON DELETE SET NULL ON UPDATE CASCADE;

