-- CreateEnum
CREATE TYPE "IntegrationLicenseStatus" AS ENUM ('Active', 'Inactive', 'Revoked');

-- CreateTable
CREATE TABLE "IntegrationLicense" (
    "id" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "softwareName" VARCHAR(128) NOT NULL DEFAULT 'External Software',
    "status" "IntegrationLicenseStatus" NOT NULL DEFAULT 'Active',
    "maxApiKeys" INTEGER NOT NULL DEFAULT 5,
    "expiresAt" TIMESTAMP(3),
    "assignedByUserId" UUID,
    "notes" VARCHAR(255),
    "activatedAt" TIMESTAMP(3),
    "deactivatedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "IntegrationLicense_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "IntegrationLicense_customerId_key" ON "IntegrationLicense"("customerId");

-- CreateIndex
CREATE INDEX "IntegrationLicense_status_idx" ON "IntegrationLicense"("status");

-- AddForeignKey
ALTER TABLE "IntegrationLicense" ADD CONSTRAINT "IntegrationLicense_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
