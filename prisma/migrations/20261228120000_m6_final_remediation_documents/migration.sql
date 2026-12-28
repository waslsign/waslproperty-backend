-- M6 final remediation, phase B (design doc §20.3, §20.4, §20.8).
-- Backfills: every existing issuance document was generated synchronously,
-- so it is GENERATED with generatedAt/createdAt = its old generatedAt; every
-- existing delivery attempt gets its document's version. Existing documents
-- have no pdfSha256/pdfSizeBytes (the bytes were never hashed at the time;
-- nothing is fabricated).
-- CreateEnum
CREATE TYPE "WorkOrderIssuanceDocumentStatus" AS ENUM ('PENDING', 'GENERATED', 'FAILED');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "ActivityEventType" ADD VALUE 'WORK_ORDER_DOCUMENT_GENERATED';
ALTER TYPE "ActivityEventType" ADD VALUE 'WORK_ORDER_DOCUMENT_GENERATION_FAILED';
ALTER TYPE "ActivityEventType" ADD VALUE 'WORK_ORDER_DOCUMENT_ACCESSED';
ALTER TYPE "ActivityEventType" ADD VALUE 'WORK_ORDER_DOCUMENT_ACCESS_REVOKED';

-- AlterEnum
ALTER TYPE "ProcessingJobType" ADD VALUE 'WORK_ORDER_DOCUMENT_GENERATION';

-- AlterTable
ALTER TABLE "work_order_issuance_delivery_attempts" ADD COLUMN     "documentVersion" INTEGER;
UPDATE "work_order_issuance_delivery_attempts" a
   SET "documentVersion" = d."version"
  FROM "work_order_issuance_documents" d
 WHERE d."id" = a."workOrderIssuanceDocumentId";
ALTER TABLE "work_order_issuance_delivery_attempts" ALTER COLUMN "documentVersion" SET NOT NULL;

-- AlterTable
ALTER TABLE "work_order_issuance_documents" ADD COLUMN     "autoDeliveryClaimedAt" TIMESTAMP(3),
ADD COLUMN     "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "generationError" TEXT,
ADD COLUMN     "generationRetryCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "pdfSha256" TEXT,
ADD COLUMN     "pdfSizeBytes" INTEGER,
ADD COLUMN     "status" "WorkOrderIssuanceDocumentStatus" NOT NULL DEFAULT 'GENERATED',
ALTER COLUMN "storageKey" DROP NOT NULL,
ALTER COLUMN "generatedAt" DROP NOT NULL,
ALTER COLUMN "generatedAt" DROP DEFAULT;

UPDATE "work_order_issuance_documents" SET "createdAt" = "generatedAt" WHERE "generatedAt" IS NOT NULL;

-- CreateTable
CREATE TABLE "work_order_document_access_tokens" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "workOrderId" TEXT NOT NULL,
    "contractorId" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "deliveryAttemptId" TEXT,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "revokedReason" TEXT,
    "revokedByUserId" TEXT,
    "lastAccessedAt" TIMESTAMP(3),
    "accessCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "work_order_document_access_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "work_order_document_access_tokens_deliveryAttemptId_key" ON "work_order_document_access_tokens"("deliveryAttemptId");

-- CreateIndex
CREATE UNIQUE INDEX "work_order_document_access_tokens_tokenHash_key" ON "work_order_document_access_tokens"("tokenHash");

-- CreateIndex
CREATE INDEX "work_order_document_access_tokens_organisationId_idx" ON "work_order_document_access_tokens"("organisationId");

-- CreateIndex
CREATE INDEX "work_order_document_access_tokens_workOrderId_idx" ON "work_order_document_access_tokens"("workOrderId");

-- AddForeignKey
ALTER TABLE "work_order_document_access_tokens" ADD CONSTRAINT "work_order_document_access_tokens_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_document_access_tokens" ADD CONSTRAINT "work_order_document_access_tokens_workOrderId_fkey" FOREIGN KEY ("workOrderId") REFERENCES "work_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_document_access_tokens" ADD CONSTRAINT "work_order_document_access_tokens_contractorId_fkey" FOREIGN KEY ("contractorId") REFERENCES "contractors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_document_access_tokens" ADD CONSTRAINT "work_order_document_access_tokens_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "work_order_issuance_documents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_document_access_tokens" ADD CONSTRAINT "work_order_document_access_tokens_deliveryAttemptId_fkey" FOREIGN KEY ("deliveryAttemptId") REFERENCES "work_order_issuance_delivery_attempts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_document_access_tokens" ADD CONSTRAINT "work_order_document_access_tokens_revokedByUserId_fkey" FOREIGN KEY ("revokedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
