-- CreateEnum
CREATE TYPE "OnboardingDocumentExtractionStatus" AS ENUM ('NOT_APPLICABLE', 'PENDING', 'EXTRACTING', 'EXTRACTED', 'NEEDS_REVIEW', 'FAILED');

-- AlterTable
ALTER TABLE "onboarding_documents" ADD COLUMN     "extractionError" TEXT,
ADD COLUMN     "extractionStatus" "OnboardingDocumentExtractionStatus" NOT NULL DEFAULT 'NOT_APPLICABLE';
