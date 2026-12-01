-- CreateEnum
CREATE TYPE "ExtractionSourceType" AS ENUM ('PDF_TEXT', 'OCR', 'VISION', 'AI_INTERPRETATION', 'CSV_PARSE', 'XLSX_PARSE', 'DERIVED');

-- CreateEnum
CREATE TYPE "ExtractionConfidenceLevel" AS ENUM ('HIGH', 'REVIEW', 'LOW');

-- CreateEnum
CREATE TYPE "ValidationIssueSeverity" AS ENUM ('INFO', 'REVIEW', 'BLOCKING');

-- AlterEnum
ALTER TYPE "AiChannel" ADD VALUE 'BACKGROUND_JOB';

-- AlterEnum
ALTER TYPE "ProcessingJobType" ADD VALUE 'ONBOARDING_DOCUMENT_EXTRACTION';

-- CreateTable
CREATE TABLE "onboarding_extracted_fields" (
    "id" TEXT NOT NULL,
    "onboardingDocumentId" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "fieldPath" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "confidenceScore" DECIMAL(3,2) NOT NULL,
    "confidence" "ExtractionConfidenceLevel" NOT NULL,
    "sourceType" "ExtractionSourceType" NOT NULL,
    "sourcePage" INTEGER,
    "sourceSheet" TEXT,
    "sourceRow" INTEGER,
    "evidence" TEXT,
    "extractionMethod" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "onboarding_extracted_fields_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "onboarding_field_corrections" (
    "id" TEXT NOT NULL,
    "fieldId" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "previousValue" JSONB NOT NULL,
    "newValue" JSONB NOT NULL,
    "correctedByUserId" TEXT NOT NULL,
    "correctedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reason" TEXT,

    CONSTRAINT "onboarding_field_corrections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "onboarding_validation_issues" (
    "id" TEXT NOT NULL,
    "onboardingDocumentId" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "severity" "ValidationIssueSeverity" NOT NULL,
    "message" TEXT NOT NULL,
    "fieldPath" TEXT,
    "resolvedByUserId" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "onboarding_validation_issues_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "onboarding_document_similarities" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "similarToDocumentId" TEXT NOT NULL,
    "similarityScore" DECIMAL(3,2) NOT NULL,
    "relationship" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "onboarding_document_similarities_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "onboarding_extracted_fields_onboardingDocumentId_idx" ON "onboarding_extracted_fields"("onboardingDocumentId");

-- CreateIndex
CREATE UNIQUE INDEX "onboarding_extracted_fields_onboardingDocumentId_fieldPath_key" ON "onboarding_extracted_fields"("onboardingDocumentId", "fieldPath");

-- CreateIndex
CREATE INDEX "onboarding_field_corrections_fieldId_idx" ON "onboarding_field_corrections"("fieldId");

-- CreateIndex
CREATE INDEX "onboarding_validation_issues_onboardingDocumentId_idx" ON "onboarding_validation_issues"("onboardingDocumentId");

-- CreateIndex
CREATE INDEX "onboarding_document_similarities_organisationId_idx" ON "onboarding_document_similarities"("organisationId");

-- CreateIndex
CREATE UNIQUE INDEX "onboarding_document_similarities_documentId_similarToDocume_key" ON "onboarding_document_similarities"("documentId", "similarToDocumentId");

-- AddForeignKey
ALTER TABLE "onboarding_extracted_fields" ADD CONSTRAINT "onboarding_extracted_fields_onboardingDocumentId_fkey" FOREIGN KEY ("onboardingDocumentId") REFERENCES "onboarding_documents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "onboarding_extracted_fields" ADD CONSTRAINT "onboarding_extracted_fields_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "onboarding_field_corrections" ADD CONSTRAINT "onboarding_field_corrections_fieldId_fkey" FOREIGN KEY ("fieldId") REFERENCES "onboarding_extracted_fields"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "onboarding_field_corrections" ADD CONSTRAINT "onboarding_field_corrections_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "onboarding_field_corrections" ADD CONSTRAINT "onboarding_field_corrections_correctedByUserId_fkey" FOREIGN KEY ("correctedByUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "onboarding_validation_issues" ADD CONSTRAINT "onboarding_validation_issues_onboardingDocumentId_fkey" FOREIGN KEY ("onboardingDocumentId") REFERENCES "onboarding_documents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "onboarding_validation_issues" ADD CONSTRAINT "onboarding_validation_issues_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "onboarding_validation_issues" ADD CONSTRAINT "onboarding_validation_issues_resolvedByUserId_fkey" FOREIGN KEY ("resolvedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "onboarding_document_similarities" ADD CONSTRAINT "onboarding_document_similarities_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "onboarding_documents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "onboarding_document_similarities" ADD CONSTRAINT "onboarding_document_similarities_similarToDocumentId_fkey" FOREIGN KEY ("similarToDocumentId") REFERENCES "onboarding_documents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "onboarding_document_similarities" ADD CONSTRAINT "onboarding_document_similarities_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
