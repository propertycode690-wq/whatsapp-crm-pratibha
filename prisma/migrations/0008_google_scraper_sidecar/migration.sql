-- AlterTable
ALTER TABLE "GooglePlacesSearch"
  ADD COLUMN "externalJobId" VARCHAR(64),
  ADD COLUMN "errorReason" TEXT,
  ADD COLUMN "completedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "GooglePlacesSearch_externalJobId_idx" ON "GooglePlacesSearch"("externalJobId");

-- DropIndex
DROP INDEX IF EXISTS "GoogleExtractedBusiness_customerId_placeId_idx";

-- CreateIndex
CREATE UNIQUE INDEX "GoogleExtractedBusiness_customerId_placeId_key" ON "GoogleExtractedBusiness"("customerId", "placeId");
