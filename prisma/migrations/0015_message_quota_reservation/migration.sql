-- Additive: tracks outgoing WhatsApp messages admitted against the monthly quota.
-- No existing table is altered and no existing data is modified.

-- CreateEnum
CREATE TYPE "QuotaReservationStatus" AS ENUM ('Reserved', 'Consumed', 'Released');

-- CreateTable
CREATE TABLE "MessageQuotaReservation" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "messageId" UUID NOT NULL,
    "period" VARCHAR(7) NOT NULL,
    "status" "QuotaReservationStatus" NOT NULL DEFAULT 'Reserved',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MessageQuotaReservation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "MessageQuotaReservation_messageId_key" ON "MessageQuotaReservation"("messageId");

-- CreateIndex
CREATE INDEX "MessageQuotaReservation_customerId_period_status_idx" ON "MessageQuotaReservation"("customerId", "period", "status");
