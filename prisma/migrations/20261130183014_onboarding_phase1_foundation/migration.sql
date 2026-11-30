-- CreateEnum
CREATE TYPE "OnboardingType" AS ENUM ('NEW_SCHEME', 'EXISTING_SCHEME_MIGRATION');

-- CreateEnum
CREATE TYPE "OnboardingStatus" AS ENUM ('DRAFT', 'PROCESSING_DOCUMENTS', 'READY_FOR_REVIEW', 'REQUIRES_ATTENTION', 'AWAITING_FINANCIAL_APPROVAL', 'READY_TO_ACTIVATE', 'ACTIVATING', 'ACTIVE', 'ACTIVATION_FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "OnboardingDocumentCategory" AS ENUM ('REGISTERED_STRATA_PLAN', 'LOT_ENTITLEMENT_SCHEDULE', 'STRATA_ROLL_OR_LOT_ROLL', 'NON_FINANCIAL_INTAKE_FORM', 'FINANCIAL_INTAKE_FORM', 'BALANCE_SHEET', 'INCOME_AND_EXPENDITURE_STATEMENT', 'FUND_BALANCE_STATEMENT', 'CASH_MANAGEMENT_REPORT', 'APPROVED_BUDGET_OR_LEVY_SCHEDULE', 'LEVY_AND_ARREARS_REPORT', 'CREDITORS_AND_AGED_PAYABLES', 'BANK_STATEMENT_OR_RECONCILIATION', 'TRIAL_BALANCE_OR_GENERAL_LEDGER', 'UNCLASSIFIED');

-- CreateEnum
CREATE TYPE "OnboardingDocumentStatus" AS ENUM ('UPLOADED', 'SCANNING', 'QUEUED_FOR_CLASSIFICATION', 'CLASSIFYING', 'CLASSIFIED', 'NEEDS_REVIEW', 'FAILED');

-- CreateEnum
CREATE TYPE "ProcessingJobType" AS ENUM ('ONBOARDING_DOCUMENT_CLASSIFICATION');

-- CreateEnum
CREATE TYPE "ProcessingJobStatus" AS ENUM ('PENDING', 'CLAIMED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'DEAD_LETTER');

-- CreateTable
CREATE TABLE "onboarding_sessions" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "createdByUserId" TEXT NOT NULL,
    "type" "OnboardingType" NOT NULL,
    "status" "OnboardingStatus" NOT NULL DEFAULT 'DRAFT',
    "stateJurisdiction" TEXT,
    "schemeType" "PropertyType",
    "previousManagementProvider" TEXT,
    "managementCommencementDate" TIMESTAMP(3),
    "financialMigrationCutoverDate" TIMESTAMP(3),
    "assignedStrataManagerUserId" TEXT,
    "assignedFinancialReviewerUserId" TEXT,
    "propertyId" TEXT,
    "financialApprovalSubmittedByUserId" TEXT,
    "financialApprovalSubmittedAt" TIMESTAMP(3),
    "financialApprovalApprovedByUserId" TEXT,
    "financialApprovalApprovedAt" TIMESTAMP(3),
    "financialApprovalInvalidatedAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "onboarding_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "onboarding_documents" (
    "id" TEXT NOT NULL,
    "onboardingSessionId" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "uploadedByUserId" TEXT NOT NULL,
    "storageKey" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "contentType" TEXT NOT NULL,
    "fileSize" INTEGER NOT NULL,
    "fileHash" TEXT NOT NULL,
    "category" "OnboardingDocumentCategory" NOT NULL DEFAULT 'UNCLASSIFIED',
    "categoryConfidence" DECIMAL(3,2),
    "status" "OnboardingDocumentStatus" NOT NULL DEFAULT 'UPLOADED',
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "onboarding_documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "processing_jobs" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "jobType" "ProcessingJobType" NOT NULL,
    "status" "ProcessingJobStatus" NOT NULL DEFAULT 'PENDING',
    "idempotencyKey" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "resultJson" JSONB,
    "lastError" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 3,
    "claimedByWorkerId" TEXT,
    "claimedAt" TIMESTAMP(3),
    "leaseExpiresAt" TIMESTAMP(3),
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "processing_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "onboarding_sessions_organisationId_status_idx" ON "onboarding_sessions"("organisationId", "status");

-- CreateIndex
CREATE INDEX "onboarding_documents_onboardingSessionId_idx" ON "onboarding_documents"("onboardingSessionId");

-- CreateIndex
CREATE UNIQUE INDEX "onboarding_documents_onboardingSessionId_fileHash_key" ON "onboarding_documents"("onboardingSessionId", "fileHash");

-- CreateIndex
CREATE UNIQUE INDEX "processing_jobs_idempotencyKey_key" ON "processing_jobs"("idempotencyKey");

-- CreateIndex
CREATE INDEX "processing_jobs_status_leaseExpiresAt_idx" ON "processing_jobs"("status", "leaseExpiresAt");

-- CreateIndex
CREATE INDEX "processing_jobs_organisationId_idx" ON "processing_jobs"("organisationId");

-- AddForeignKey
ALTER TABLE "onboarding_sessions" ADD CONSTRAINT "onboarding_sessions_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "onboarding_sessions" ADD CONSTRAINT "onboarding_sessions_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "onboarding_sessions" ADD CONSTRAINT "onboarding_sessions_assignedStrataManagerUserId_fkey" FOREIGN KEY ("assignedStrataManagerUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "onboarding_sessions" ADD CONSTRAINT "onboarding_sessions_assignedFinancialReviewerUserId_fkey" FOREIGN KEY ("assignedFinancialReviewerUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "onboarding_sessions" ADD CONSTRAINT "onboarding_sessions_financialApprovalSubmittedByUserId_fkey" FOREIGN KEY ("financialApprovalSubmittedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "onboarding_sessions" ADD CONSTRAINT "onboarding_sessions_financialApprovalApprovedByUserId_fkey" FOREIGN KEY ("financialApprovalApprovedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "onboarding_sessions" ADD CONSTRAINT "onboarding_sessions_propertyId_fkey" FOREIGN KEY ("propertyId") REFERENCES "properties"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "onboarding_documents" ADD CONSTRAINT "onboarding_documents_onboardingSessionId_fkey" FOREIGN KEY ("onboardingSessionId") REFERENCES "onboarding_sessions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "onboarding_documents" ADD CONSTRAINT "onboarding_documents_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "onboarding_documents" ADD CONSTRAINT "onboarding_documents_uploadedByUserId_fkey" FOREIGN KEY ("uploadedByUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "processing_jobs" ADD CONSTRAINT "processing_jobs_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
