-- CreateEnum
CREATE TYPE "ContractorQuoteExtractionStatus" AS ENUM ('PENDING', 'PROCESSING', 'COMPLETED', 'REQUIRES_REVIEW', 'FAILED', 'SUPERSEDED');

-- CreateEnum
CREATE TYPE "QuoteComparisonSummaryStatus" AS ENUM ('DRAFT', 'FINALISED');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "ActivityEventType" ADD VALUE 'QUOTE_EXTRACTION_STARTED';
ALTER TYPE "ActivityEventType" ADD VALUE 'QUOTE_EXTRACTION_COMPLETED';
ALTER TYPE "ActivityEventType" ADD VALUE 'QUOTE_EXTRACTION_FAILED';
ALTER TYPE "ActivityEventType" ADD VALUE 'QUOTE_EXTRACTED_FIELD_CORRECTED';
ALTER TYPE "ActivityEventType" ADD VALUE 'QUOTE_EXTRACTED_FIELD_ACCEPTED';
ALTER TYPE "ActivityEventType" ADD VALUE 'QUOTE_EXTRACTED_FIELD_PROMOTED';
ALTER TYPE "ActivityEventType" ADD VALUE 'QUOTE_COMPARISON_SUMMARY_GENERATED';
ALTER TYPE "ActivityEventType" ADD VALUE 'QUOTE_COMPARISON_SUMMARY_EDITED';

-- AlterEnum
ALTER TYPE "ProcessingJobType" ADD VALUE 'CONTRACTOR_QUOTE_ATTACHMENT_EXTRACTION';

-- AlterTable
ALTER TABLE "committee_submission_packs" ADD COLUMN     "comparisonSummaryId" TEXT;

-- CreateTable
CREATE TABLE "contractor_quote_extractions" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "contractorQuoteAttachmentId" TEXT NOT NULL,
    "contractorQuoteId" TEXT NOT NULL,
    "status" "ContractorQuoteExtractionStatus" NOT NULL DEFAULT 'PENDING',
    "requestedByUserId" TEXT NOT NULL,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),
    "failureReason" TEXT,
    "processingJobId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "contractor_quote_extractions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "contractor_quote_extracted_fields" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "contractorQuoteExtractionId" TEXT NOT NULL,
    "fieldPath" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "confidenceScore" DECIMAL(3,2) NOT NULL,
    "confidence" "ExtractionConfidenceLevel" NOT NULL,
    "sourceType" "ExtractionSourceType" NOT NULL,
    "sourcePage" INTEGER,
    "evidence" TEXT,
    "extractionMethod" TEXT NOT NULL,
    "currentValue" JSONB NOT NULL,
    "acceptedAt" TIMESTAMP(3),
    "acceptedByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "contractor_quote_extracted_fields_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "contractor_quote_field_corrections" (
    "id" TEXT NOT NULL,
    "fieldId" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "previousValue" JSONB NOT NULL,
    "newValue" JSONB NOT NULL,
    "correctedByUserId" TEXT NOT NULL,
    "correctedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reason" TEXT,

    CONSTRAINT "contractor_quote_field_corrections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "quote_comparison_summaries" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "maintenanceRequestId" TEXT NOT NULL,
    "quoteIds" TEXT[],
    "aiGeneratedContent" JSONB NOT NULL,
    "editedContent" JSONB,
    "editedByUserId" TEXT,
    "editedAt" TIMESTAMP(3),
    "status" "QuoteComparisonSummaryStatus" NOT NULL DEFAULT 'DRAFT',
    "generatedByUserId" TEXT NOT NULL,
    "generatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "quote_comparison_summaries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "contractor_quote_extractions_contractorQuoteAttachmentId_key" ON "contractor_quote_extractions"("contractorQuoteAttachmentId");

-- CreateIndex
CREATE INDEX "contractor_quote_extractions_organisationId_idx" ON "contractor_quote_extractions"("organisationId");

-- CreateIndex
CREATE INDEX "contractor_quote_extractions_contractorQuoteId_idx" ON "contractor_quote_extractions"("contractorQuoteId");

-- CreateIndex
CREATE INDEX "contractor_quote_extracted_fields_organisationId_idx" ON "contractor_quote_extracted_fields"("organisationId");

-- CreateIndex
CREATE INDEX "contractor_quote_extracted_fields_contractorQuoteExtraction_idx" ON "contractor_quote_extracted_fields"("contractorQuoteExtractionId", "fieldPath");

-- CreateIndex
CREATE INDEX "contractor_quote_field_corrections_fieldId_idx" ON "contractor_quote_field_corrections"("fieldId");

-- CreateIndex
CREATE INDEX "quote_comparison_summaries_organisationId_idx" ON "quote_comparison_summaries"("organisationId");

-- CreateIndex
CREATE INDEX "quote_comparison_summaries_maintenanceRequestId_idx" ON "quote_comparison_summaries"("maintenanceRequestId");

-- AddForeignKey
ALTER TABLE "contractor_quote_extractions" ADD CONSTRAINT "contractor_quote_extractions_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contractor_quote_extractions" ADD CONSTRAINT "contractor_quote_extractions_contractorQuoteAttachmentId_fkey" FOREIGN KEY ("contractorQuoteAttachmentId") REFERENCES "contractor_quote_attachments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contractor_quote_extractions" ADD CONSTRAINT "contractor_quote_extractions_contractorQuoteId_fkey" FOREIGN KEY ("contractorQuoteId") REFERENCES "contractor_quotes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contractor_quote_extractions" ADD CONSTRAINT "contractor_quote_extractions_requestedByUserId_fkey" FOREIGN KEY ("requestedByUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contractor_quote_extracted_fields" ADD CONSTRAINT "contractor_quote_extracted_fields_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contractor_quote_extracted_fields" ADD CONSTRAINT "contractor_quote_extracted_fields_contractorQuoteExtractio_fkey" FOREIGN KEY ("contractorQuoteExtractionId") REFERENCES "contractor_quote_extractions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contractor_quote_extracted_fields" ADD CONSTRAINT "contractor_quote_extracted_fields_acceptedByUserId_fkey" FOREIGN KEY ("acceptedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contractor_quote_field_corrections" ADD CONSTRAINT "contractor_quote_field_corrections_fieldId_fkey" FOREIGN KEY ("fieldId") REFERENCES "contractor_quote_extracted_fields"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contractor_quote_field_corrections" ADD CONSTRAINT "contractor_quote_field_corrections_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contractor_quote_field_corrections" ADD CONSTRAINT "contractor_quote_field_corrections_correctedByUserId_fkey" FOREIGN KEY ("correctedByUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quote_comparison_summaries" ADD CONSTRAINT "quote_comparison_summaries_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quote_comparison_summaries" ADD CONSTRAINT "quote_comparison_summaries_maintenanceRequestId_fkey" FOREIGN KEY ("maintenanceRequestId") REFERENCES "maintenance_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quote_comparison_summaries" ADD CONSTRAINT "quote_comparison_summaries_generatedByUserId_fkey" FOREIGN KEY ("generatedByUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quote_comparison_summaries" ADD CONSTRAINT "quote_comparison_summaries_editedByUserId_fkey" FOREIGN KEY ("editedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

