-- CreateEnum
CREATE TYPE "MembershipStatus" AS ENUM ('ACTIVE', 'EXPIRED', 'CANCELLED', 'PENDING');

-- DropIndex
DROP INDEX IF EXISTS "Appointment_customerId_externalAppointmentId_idx";

-- AlterTable
ALTER TABLE "Appointment" ADD COLUMN     "bookingId" VARCHAR(128),
ADD COLUMN     "location" VARCHAR(191);

-- AlterTable
ALTER TABLE "Contact" ADD COLUMN     "address" VARCHAR(512),
ADD COLUMN     "description" TEXT,
ADD COLUMN     "externalId" VARCHAR(128),
ADD COLUMN     "preferredLanguage" VARCHAR(16),
ADD COLUMN     "timezone" VARCHAR(64);

-- AlterTable
ALTER TABLE "PaymentInvoice" ADD COLUMN     "externalId" VARCHAR(128),
ADD COLUMN     "paymentLink" VARCHAR(512);

-- CreateTable
CREATE TABLE "ContactMembership" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "contactId" UUID NOT NULL,
    "externalId" VARCHAR(128) NOT NULL,
    "planName" VARCHAR(191) NOT NULL,
    "startDate" TIMESTAMP(3),
    "expiryDate" TIMESTAMP(3),
    "status" "MembershipStatus" NOT NULL DEFAULT 'ACTIVE',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ContactMembership_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ContactMembership_customerId_status_expiryDate_idx" ON "ContactMembership"("customerId", "status", "expiryDate");

-- CreateIndex
CREATE INDEX "ContactMembership_customerId_contactId_idx" ON "ContactMembership"("customerId", "contactId");

-- CreateIndex
CREATE UNIQUE INDEX "ContactMembership_customerId_externalId_key" ON "ContactMembership"("customerId", "externalId");

-- CreateIndex
CREATE UNIQUE INDEX "Appointment_customerId_externalAppointmentId_key" ON "Appointment"("customerId", "externalAppointmentId");

-- CreateIndex
CREATE INDEX "Contact_customerId_externalId_idx" ON "Contact"("customerId", "externalId");

-- CreateIndex
CREATE INDEX "PaymentInvoice_customerId_externalId_idx" ON "PaymentInvoice"("customerId", "externalId");

-- AddForeignKey
ALTER TABLE "ContactMembership" ADD CONSTRAINT "ContactMembership_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContactMembership" ADD CONSTRAINT "ContactMembership_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "Contact"("id") ON DELETE CASCADE ON UPDATE CASCADE;
