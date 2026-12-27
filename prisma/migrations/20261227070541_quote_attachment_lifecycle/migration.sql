-- CreateEnum
CREATE TYPE "ContractorQuoteDocumentType" AS ENUM ('ORIGINAL_QUOTATION', 'SUPPORTING_DOCUMENT');

-- CreateEnum
CREATE TYPE "ContractorQuoteAttachmentStatus" AS ENUM ('ACTIVE', 'REMOVED');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "ActivityEventType" ADD VALUE 'QUOTE_ATTACHMENTS_ADDED';
ALTER TYPE "ActivityEventType" ADD VALUE 'QUOTE_ATTACHMENT_REPLACED';
ALTER TYPE "ActivityEventType" ADD VALUE 'QUOTE_ATTACHMENT_REMOVED';

-- DropIndex
DROP INDEX "contractor_quote_attachments_contractorQuoteId_idx";

-- AlterTable
ALTER TABLE "contractor_quote_attachments" ADD COLUMN     "documentType" "ContractorQuoteDocumentType" NOT NULL,
ADD COLUMN     "removedAt" TIMESTAMP(3),
ADD COLUMN     "removedByUserId" TEXT,
ADD COLUMN     "replacesAttachmentId" TEXT,
ADD COLUMN     "status" "ContractorQuoteAttachmentStatus" NOT NULL DEFAULT 'ACTIVE';

-- CreateIndex
CREATE UNIQUE INDEX "contractor_quote_attachments_replacesAttachmentId_key" ON "contractor_quote_attachments"("replacesAttachmentId");

-- CreateIndex
CREATE INDEX "contractor_quote_attachments_contractorQuoteId_status_idx" ON "contractor_quote_attachments"("contractorQuoteId", "status");

-- AddForeignKey
ALTER TABLE "contractor_quote_attachments" ADD CONSTRAINT "contractor_quote_attachments_removedByUserId_fkey" FOREIGN KEY ("removedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contractor_quote_attachments" ADD CONSTRAINT "contractor_quote_attachments_replacesAttachmentId_fkey" FOREIGN KEY ("replacesAttachmentId") REFERENCES "contractor_quote_attachments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

