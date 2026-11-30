-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "ActivityEventType" ADD VALUE 'ONBOARDING_SESSION_CREATED';
ALTER TYPE "ActivityEventType" ADD VALUE 'ONBOARDING_SESSION_CANCELLED';
ALTER TYPE "ActivityEventType" ADD VALUE 'ONBOARDING_DOCUMENT_UPLOADED';
ALTER TYPE "ActivityEventType" ADD VALUE 'ONBOARDING_DOCUMENT_CLASSIFIED';
ALTER TYPE "ActivityEventType" ADD VALUE 'ONBOARDING_DOCUMENT_CLASSIFICATION_FAILED';
