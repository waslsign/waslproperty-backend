-- CreateEnum
CREATE TYPE "GstRegistrationStatus" AS ENUM ('REGISTERED', 'NOT_REGISTERED');

-- CreateEnum
CREATE TYPE "SupplierInvoiceGstTreatment" AS ENUM ('RECOVERABLE', 'NOT_RECOVERABLE', 'NO_GST');

-- CreateEnum
CREATE TYPE "PurchaseCommitmentValuationBasis" AS ENUM ('GST_INCLUSIVE', 'GST_EXCLUSIVE');

-- CreateEnum
CREATE TYPE "WorkOrderInvoiceKind" AS ENUM ('DEPOSIT', 'PROGRESS', 'FINAL', 'CANCELLATION_CHARGE', 'RETAINED_OBLIGATION');

-- CreateEnum
CREATE TYPE "WorkOrderInvoiceIntakeChannel" AS ENUM ('STAFF_ENTRY', 'CONTRACTOR_SUBMISSION', 'LINKED_EXISTING');

-- CreateEnum
CREATE TYPE "WorkOrderInvoiceMatchStatus" AS ENUM ('DRAFT', 'APPROVED', 'REJECTED', 'REVERSED', 'UNLINKED');

-- CreateEnum
CREATE TYPE "WorkOrderAttachmentKind" AS ENUM ('PROGRESS_PHOTO', 'COMPLETION_PHOTO', 'COMPLIANCE_CERTIFICATE', 'WARRANTY', 'INSPECTION_REPORT', 'COMPLETION_REPORT', 'OTHER_SUPPORTING', 'SUPPLIER_INVOICE');

-- CreateEnum
CREATE TYPE "WorkOrderAttachmentStatus" AS ENUM ('ACTIVE', 'REJECTED');

-- CreateEnum
CREATE TYPE "WorkOrderSubmissionKind" AS ENUM ('PROGRESS_UPDATE', 'COMPLETION_REPORT', 'INVOICE');

-- CreateEnum
CREATE TYPE "WorkOrderSubmissionChannel" AS ENUM ('CONTRACTOR_LINK', 'STAFF_RECORDED');

-- CreateEnum
CREATE TYPE "WorkOrderSubmissionStatus" AS ENUM ('RECEIVED', 'CHANGES_REQUESTED', 'ACCEPTED', 'SUPERSEDED', 'CONVERTED', 'REJECTED');

-- CreateEnum
CREATE TYPE "WorkOrderSubmissionPurpose" AS ENUM ('COMPLETION_FEEDBACK', 'INVOICE');

-- CreateEnum
CREATE TYPE "CompletionRequirementExceptionPolicy" AS ENUM ('NOT_ALLOWED', 'ALLOWED_WITH_AUTHORITY');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "ActivityEventType" ADD VALUE 'WORK_ORDER_PROGRESS_RECORDED';
ALTER TYPE "ActivityEventType" ADD VALUE 'WORK_ORDER_FEEDBACK_REQUESTED';
ALTER TYPE "ActivityEventType" ADD VALUE 'WORK_ORDER_SUBMISSION_LINK_REVOKED';
ALTER TYPE "ActivityEventType" ADD VALUE 'WORK_ORDER_COMPLETION_SUBMITTED';
ALTER TYPE "ActivityEventType" ADD VALUE 'WORK_ORDER_COMPLETION_CHANGES_REQUESTED';
ALTER TYPE "ActivityEventType" ADD VALUE 'WORK_ORDER_COMPLETION_ACCEPTED';
ALTER TYPE "ActivityEventType" ADD VALUE 'WORK_ORDER_EVIDENCE_ADDED';
ALTER TYPE "ActivityEventType" ADD VALUE 'WORK_ORDER_EVIDENCE_REJECTED';
ALTER TYPE "ActivityEventType" ADD VALUE 'WORK_ORDER_REQUIREMENT_EXCEPTION_GRANTED';
ALTER TYPE "ActivityEventType" ADD VALUE 'WORK_ORDER_INVOICE_RECEIVED';
ALTER TYPE "ActivityEventType" ADD VALUE 'WORK_ORDER_INVOICE_LINKED';
ALTER TYPE "ActivityEventType" ADD VALUE 'WORK_ORDER_INVOICE_UNLINKED';
ALTER TYPE "ActivityEventType" ADD VALUE 'WORK_ORDER_INVOICE_MATCH_EVALUATED';
ALTER TYPE "ActivityEventType" ADD VALUE 'WORK_ORDER_INVOICE_APPROVED';
ALTER TYPE "ActivityEventType" ADD VALUE 'WORK_ORDER_INVOICE_REJECTED';
ALTER TYPE "ActivityEventType" ADD VALUE 'WORK_ORDER_INVOICE_REVERSED';
ALTER TYPE "ActivityEventType" ADD VALUE 'WORK_ORDER_OBLIGATION_EXCEPTION_APPROVED';
ALTER TYPE "ActivityEventType" ADD VALUE 'PURCHASE_COMMITMENT_VALUATION_CORRECTED';
ALTER TYPE "ActivityEventType" ADD VALUE 'PURCHASE_COMMITMENT_REOPENED';
ALTER TYPE "ActivityEventType" ADD VALUE 'WORK_ORDER_FINANCIAL_CLOSEOUT';
ALTER TYPE "ActivityEventType" ADD VALUE 'SUPPLIER_INVOICE_REVERSED';
ALTER TYPE "ActivityEventType" ADD VALUE 'CONTRACTOR_SUPPLIER_LINKED';
ALTER TYPE "ActivityEventType" ADD VALUE 'CONTRACTOR_SUPPLIER_UNLINKED';
ALTER TYPE "ActivityEventType" ADD VALUE 'GST_REGISTRATION_DECLARED';
ALTER TYPE "ActivityEventType" ADD VALUE 'WORK_ORDER_INVOICE_EXTRACTION_STARTED';
ALTER TYPE "ActivityEventType" ADD VALUE 'WORK_ORDER_INVOICE_EXTRACTION_COMPLETED';
ALTER TYPE "ActivityEventType" ADD VALUE 'WORK_ORDER_INVOICE_EXTRACTION_FAILED';
ALTER TYPE "ActivityEventType" ADD VALUE 'MAINTENANCE_COMPLETION_FEEDBACK_RECEIVED';

-- AlterEnum
ALTER TYPE "ProcessingJobType" ADD VALUE 'WORK_ORDER_INVOICE_EXTRACTION';

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "PurchaseCommitmentEventType" ADD VALUE 'CONSUMPTION_REVERSED';
ALTER TYPE "PurchaseCommitmentEventType" ADD VALUE 'REOPENED';

-- AlterEnum
ALTER TYPE "SupplierInvoiceStatus" ADD VALUE 'REVERSED';

-- AlterTable
ALTER TABLE "purchase_commitments" ADD COLUMN     "valuationBasis" "PurchaseCommitmentValuationBasis" NOT NULL DEFAULT 'GST_INCLUSIVE';

-- AlterTable
ALTER TABLE "supplier_invoices" ADD COLUMN     "gstTreatment" "SupplierInvoiceGstTreatment",
ADD COLUMN     "invoiceNumberNormalised" TEXT,
ADD COLUMN     "recognisedExpenseAmount" DECIMAL(12,2),
ADD COLUMN     "reversalJournalEntryId" TEXT,
ADD COLUMN     "reversalReason" TEXT,
ADD COLUMN     "reversedAt" TIMESTAMP(3),
ADD COLUMN     "reversedByUserId" TEXT;

-- AlterTable
ALTER TABLE "work_order_variations" ADD COLUMN     "amountDeltaExclGst" DECIMAL(10,2),
ADD COLUMN     "gstAmountDelta" DECIMAL(10,2);

-- CreateTable
CREATE TABLE "gst_registration_periods" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "propertyId" TEXT NOT NULL,
    "financialConfigurationId" TEXT NOT NULL,
    "status" "GstRegistrationStatus" NOT NULL,
    "effectiveFrom" DATE NOT NULL,
    "effectiveTo" DATE,
    "reason" TEXT,
    "recordedByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "gst_registration_periods_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "contractor_supplier_links" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "propertyId" TEXT NOT NULL,
    "contractorId" TEXT NOT NULL,
    "supplierId" TEXT NOT NULL,
    "linkedByUserId" TEXT NOT NULL,
    "linkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMP(3),
    "endedByUserId" TEXT,
    "endReason" TEXT,

    CONSTRAINT "contractor_supplier_links_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "maintenance_completion_policies" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "propertyId" TEXT,
    "notifyReporterOnAcceptance" BOOLEAN NOT NULL DEFAULT true,
    "requestReporterFeedback" BOOLEAN NOT NULL DEFAULT false,
    "depositInvoicesPermitted" BOOLEAN NOT NULL DEFAULT false,
    "updatedByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "maintenance_completion_policies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "maintenance_completion_requirements" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "policyId" TEXT NOT NULL,
    "category" "MaintenanceCategory",
    "kind" "WorkOrderAttachmentKind" NOT NULL,
    "minimumCount" INTEGER NOT NULL DEFAULT 1,
    "mandatory" BOOLEAN NOT NULL DEFAULT true,
    "exceptionPolicy" "CompletionRequirementExceptionPolicy" NOT NULL DEFAULT 'NOT_ALLOWED',
    "description" TEXT,

    CONSTRAINT "maintenance_completion_requirements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "work_order_attachments" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "propertyId" TEXT NOT NULL,
    "workOrderId" TEXT NOT NULL,
    "kind" "WorkOrderAttachmentKind" NOT NULL,
    "status" "WorkOrderAttachmentStatus" NOT NULL DEFAULT 'ACTIVE',
    "storageKey" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "contentType" TEXT NOT NULL,
    "fileSize" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "description" TEXT,
    "submissionId" TEXT,
    "uploadedByUserId" TEXT,
    "uploadedViaTokenId" TEXT,
    "rejectedAt" TIMESTAMP(3),
    "rejectedByUserId" TEXT,
    "rejectionReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "work_order_attachments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "work_order_submissions" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "propertyId" TEXT NOT NULL,
    "workOrderId" TEXT NOT NULL,
    "contractorId" TEXT,
    "kind" "WorkOrderSubmissionKind" NOT NULL,
    "channel" "WorkOrderSubmissionChannel" NOT NULL,
    "status" "WorkOrderSubmissionStatus" NOT NULL DEFAULT 'RECEIVED',
    "notes" TEXT,
    "reportedCompletedOn" DATE,
    "declaredInvoiceNumber" TEXT,
    "declaredInvoiceDate" DATE,
    "declaredTotalAmount" DECIMAL(12,2),
    "declaredGstAmount" DECIMAL(12,2),
    "declaredCurrencyCode" TEXT,
    "declaredInvoiceKind" "WorkOrderInvoiceKind",
    "submittedViaTokenId" TEXT,
    "submittedByUserId" TEXT,
    "idempotencyKey" TEXT,
    "requestFingerprint" TEXT,
    "reviewedByUserId" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "reviewNotes" TEXT,
    "convertedSupplierInvoiceId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "work_order_submissions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "work_order_submission_tokens" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "workOrderId" TEXT NOT NULL,
    "contractorId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "purposes" "WorkOrderSubmissionPurpose"[],
    "message" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "revokedReason" TEXT,
    "revokedByUserId" TEXT,
    "otpCodeHash" TEXT,
    "otpExpiresAt" TIMESTAMP(3),
    "otpAttempts" INTEGER NOT NULL DEFAULT 0,
    "otpRequestedAt" TIMESTAMP(3),
    "otpVerifiedAt" TIMESTAMP(3),
    "verifiedSessionHash" TEXT,
    "verifiedSessionExpiresAt" TIMESTAMP(3),
    "submissionCount" INTEGER NOT NULL DEFAULT 0,
    "uploadCount" INTEGER NOT NULL DEFAULT 0,
    "lastUsedAt" TIMESTAMP(3),
    "emailStatus" "DeliveryAttemptStatus",
    "emailAttemptedAt" TIMESTAMP(3),
    "emailError" TEXT,
    "createdByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "work_order_submission_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "work_order_completion_acceptances" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "propertyId" TEXT NOT NULL,
    "workOrderId" TEXT NOT NULL,
    "submissionId" TEXT,
    "acceptedByUserId" TEXT NOT NULL,
    "acceptedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "notes" TEXT,
    "requirementsSnapshot" JSONB NOT NULL,
    "policySource" TEXT NOT NULL,
    "contractorEligibilitySnapshot" JSONB,

    CONSTRAINT "work_order_completion_acceptances_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "work_order_requirement_exceptions" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "workOrderId" TEXT NOT NULL,
    "requirementId" TEXT NOT NULL,
    "kind" "WorkOrderAttachmentKind" NOT NULL,
    "reason" TEXT NOT NULL,
    "grantedByUserId" TEXT NOT NULL,
    "grantedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "work_order_requirement_exceptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "work_order_invoice_matches" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "propertyId" TEXT NOT NULL,
    "workOrderId" TEXT NOT NULL,
    "supplierInvoiceId" TEXT NOT NULL,
    "invoiceKind" "WorkOrderInvoiceKind" NOT NULL,
    "intakeChannel" "WorkOrderInvoiceIntakeChannel" NOT NULL,
    "submissionId" TEXT,
    "invoiceDocumentId" TEXT,
    "declaredCurrencyCode" TEXT NOT NULL,
    "status" "WorkOrderInvoiceMatchStatus" NOT NULL DEFAULT 'DRAFT',
    "lastEvaluatedAt" TIMESTAMP(3),
    "lastEvaluation" JSONB,
    "linkedByUserId" TEXT NOT NULL,
    "linkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "unlinkedAt" TIMESTAMP(3),
    "unlinkedByUserId" TEXT,
    "unlinkReason" TEXT,
    "approvalIdempotencyKey" TEXT,
    "approvedAt" TIMESTAMP(3),
    "approvedByUserId" TEXT,
    "approvedBasisAmount" DECIMAL(14,2),
    "approvedValuationBasis" "PurchaseCommitmentValuationBasis",
    "commitmentConsumptionEventId" TEXT,
    "acknowledgedWarnings" JSONB,
    "acknowledgementNote" TEXT,
    "approvalSnapshot" JSONB,
    "reversedAt" TIMESTAMP(3),
    "consumptionRestored" BOOLEAN,
    "consumptionReversalEventId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "work_order_invoice_matches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "work_order_obligation_exceptions" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "propertyId" TEXT NOT NULL,
    "workOrderId" TEXT NOT NULL,
    "supplierInvoiceId" TEXT NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "reason" TEXT NOT NULL,
    "overrideReason" TEXT,
    "approvedByUserId" TEXT NOT NULL,
    "approvedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "commitmentEventId" TEXT NOT NULL,

    CONSTRAINT "work_order_obligation_exceptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "work_order_financial_closeouts" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "propertyId" TEXT NOT NULL,
    "workOrderId" TEXT NOT NULL,
    "purchaseCommitmentId" TEXT,
    "releasedAmount" DECIMAL(14,2) NOT NULL,
    "releaseEventId" TEXT,
    "noFurtherObligationsConfirmed" BOOLEAN NOT NULL,
    "noFurtherInvoicesExpected" BOOLEAN NOT NULL,
    "checklistSnapshot" JSONB NOT NULL,
    "notes" TEXT,
    "closedByUserId" TEXT NOT NULL,
    "closedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "work_order_financial_closeouts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "work_order_invoice_extractions" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "workOrderId" TEXT NOT NULL,
    "attachmentId" TEXT NOT NULL,
    "status" "ContractorQuoteExtractionStatus" NOT NULL DEFAULT 'PENDING',
    "requestedByUserId" TEXT NOT NULL,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),
    "failureReason" TEXT,
    "processingJobId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "work_order_invoice_extractions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "work_order_invoice_extracted_fields" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "workOrderInvoiceExtractionId" TEXT NOT NULL,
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

    CONSTRAINT "work_order_invoice_extracted_fields_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "work_order_invoice_field_corrections" (
    "id" TEXT NOT NULL,
    "fieldId" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "previousValue" JSONB NOT NULL,
    "newValue" JSONB NOT NULL,
    "correctedByUserId" TEXT NOT NULL,
    "correctedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reason" TEXT,

    CONSTRAINT "work_order_invoice_field_corrections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "maintenance_completion_feedback" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "maintenanceRequestId" TEXT NOT NULL,
    "workOrderId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "rating" INTEGER NOT NULL,
    "comment" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "maintenance_completion_feedback_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "gst_registration_periods_organisationId_idx" ON "gst_registration_periods"("organisationId");

-- CreateIndex
CREATE INDEX "gst_registration_periods_propertyId_effectiveFrom_idx" ON "gst_registration_periods"("propertyId", "effectiveFrom");

-- CreateIndex
CREATE INDEX "contractor_supplier_links_organisationId_idx" ON "contractor_supplier_links"("organisationId");

-- CreateIndex
CREATE INDEX "contractor_supplier_links_contractorId_idx" ON "contractor_supplier_links"("contractorId");

-- CreateIndex
CREATE INDEX "contractor_supplier_links_supplierId_idx" ON "contractor_supplier_links"("supplierId");

-- CreateIndex
CREATE INDEX "contractor_supplier_links_propertyId_idx" ON "contractor_supplier_links"("propertyId");

-- CreateIndex
CREATE INDEX "maintenance_completion_policies_organisationId_idx" ON "maintenance_completion_policies"("organisationId");

-- CreateIndex
CREATE UNIQUE INDEX "maintenance_completion_policies_organisationId_propertyId_key" ON "maintenance_completion_policies"("organisationId", "propertyId");

-- CreateIndex
CREATE INDEX "maintenance_completion_requirements_organisationId_idx" ON "maintenance_completion_requirements"("organisationId");

-- CreateIndex
CREATE UNIQUE INDEX "maintenance_completion_requirements_policyId_category_kind_key" ON "maintenance_completion_requirements"("policyId", "category", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "work_order_attachments_storageKey_key" ON "work_order_attachments"("storageKey");

-- CreateIndex
CREATE INDEX "work_order_attachments_workOrderId_idx" ON "work_order_attachments"("workOrderId");

-- CreateIndex
CREATE INDEX "work_order_attachments_organisationId_sha256_idx" ON "work_order_attachments"("organisationId", "sha256");

-- CreateIndex
CREATE INDEX "work_order_attachments_submissionId_idx" ON "work_order_attachments"("submissionId");

-- CreateIndex
CREATE UNIQUE INDEX "work_order_submissions_convertedSupplierInvoiceId_key" ON "work_order_submissions"("convertedSupplierInvoiceId");

-- CreateIndex
CREATE INDEX "work_order_submissions_organisationId_idx" ON "work_order_submissions"("organisationId");

-- CreateIndex
CREATE INDEX "work_order_submissions_workOrderId_kind_createdAt_idx" ON "work_order_submissions"("workOrderId", "kind", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "work_order_submissions_submittedViaTokenId_idempotencyKey_key" ON "work_order_submissions"("submittedViaTokenId", "idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "work_order_submission_tokens_tokenHash_key" ON "work_order_submission_tokens"("tokenHash");

-- CreateIndex
CREATE INDEX "work_order_submission_tokens_workOrderId_idx" ON "work_order_submission_tokens"("workOrderId");

-- CreateIndex
CREATE INDEX "work_order_submission_tokens_organisationId_idx" ON "work_order_submission_tokens"("organisationId");

-- CreateIndex
CREATE UNIQUE INDEX "work_order_completion_acceptances_workOrderId_key" ON "work_order_completion_acceptances"("workOrderId");

-- CreateIndex
CREATE INDEX "work_order_completion_acceptances_organisationId_idx" ON "work_order_completion_acceptances"("organisationId");

-- CreateIndex
CREATE INDEX "work_order_requirement_exceptions_organisationId_idx" ON "work_order_requirement_exceptions"("organisationId");

-- CreateIndex
CREATE UNIQUE INDEX "work_order_requirement_exceptions_workOrderId_requirementId_key" ON "work_order_requirement_exceptions"("workOrderId", "requirementId");

-- CreateIndex
CREATE UNIQUE INDEX "work_order_invoice_matches_supplierInvoiceId_key" ON "work_order_invoice_matches"("supplierInvoiceId");

-- CreateIndex
CREATE UNIQUE INDEX "work_order_invoice_matches_submissionId_key" ON "work_order_invoice_matches"("submissionId");

-- CreateIndex
CREATE UNIQUE INDEX "work_order_invoice_matches_approvalIdempotencyKey_key" ON "work_order_invoice_matches"("approvalIdempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "work_order_invoice_matches_commitmentConsumptionEventId_key" ON "work_order_invoice_matches"("commitmentConsumptionEventId");

-- CreateIndex
CREATE UNIQUE INDEX "work_order_invoice_matches_consumptionReversalEventId_key" ON "work_order_invoice_matches"("consumptionReversalEventId");

-- CreateIndex
CREATE INDEX "work_order_invoice_matches_organisationId_idx" ON "work_order_invoice_matches"("organisationId");

-- CreateIndex
CREATE INDEX "work_order_invoice_matches_workOrderId_status_idx" ON "work_order_invoice_matches"("workOrderId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "work_order_obligation_exceptions_supplierInvoiceId_key" ON "work_order_obligation_exceptions"("supplierInvoiceId");

-- CreateIndex
CREATE UNIQUE INDEX "work_order_obligation_exceptions_commitmentEventId_key" ON "work_order_obligation_exceptions"("commitmentEventId");

-- CreateIndex
CREATE INDEX "work_order_obligation_exceptions_organisationId_idx" ON "work_order_obligation_exceptions"("organisationId");

-- CreateIndex
CREATE INDEX "work_order_obligation_exceptions_workOrderId_idx" ON "work_order_obligation_exceptions"("workOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "work_order_financial_closeouts_workOrderId_key" ON "work_order_financial_closeouts"("workOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "work_order_financial_closeouts_releaseEventId_key" ON "work_order_financial_closeouts"("releaseEventId");

-- CreateIndex
CREATE INDEX "work_order_financial_closeouts_organisationId_idx" ON "work_order_financial_closeouts"("organisationId");

-- CreateIndex
CREATE INDEX "work_order_financial_closeouts_propertyId_idx" ON "work_order_financial_closeouts"("propertyId");

-- CreateIndex
CREATE UNIQUE INDEX "work_order_invoice_extractions_attachmentId_key" ON "work_order_invoice_extractions"("attachmentId");

-- CreateIndex
CREATE INDEX "work_order_invoice_extractions_organisationId_idx" ON "work_order_invoice_extractions"("organisationId");

-- CreateIndex
CREATE INDEX "work_order_invoice_extractions_workOrderId_idx" ON "work_order_invoice_extractions"("workOrderId");

-- CreateIndex
CREATE INDEX "work_order_invoice_extracted_fields_organisationId_idx" ON "work_order_invoice_extracted_fields"("organisationId");

-- CreateIndex
CREATE INDEX "work_order_invoice_extracted_fields_workOrderInvoiceExtract_idx" ON "work_order_invoice_extracted_fields"("workOrderInvoiceExtractionId", "fieldPath");

-- CreateIndex
CREATE INDEX "work_order_invoice_field_corrections_fieldId_idx" ON "work_order_invoice_field_corrections"("fieldId");

-- CreateIndex
CREATE INDEX "maintenance_completion_feedback_organisationId_idx" ON "maintenance_completion_feedback"("organisationId");

-- CreateIndex
CREATE INDEX "maintenance_completion_feedback_workOrderId_idx" ON "maintenance_completion_feedback"("workOrderId");

-- CreateIndex
CREATE UNIQUE INDEX "maintenance_completion_feedback_maintenanceRequestId_userId_key" ON "maintenance_completion_feedback"("maintenanceRequestId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "supplier_invoices_reversalJournalEntryId_key" ON "supplier_invoices"("reversalJournalEntryId");

-- CreateIndex
CREATE INDEX "supplier_invoices_propertyId_supplierId_invoiceNumberNormal_idx" ON "supplier_invoices"("propertyId", "supplierId", "invoiceNumberNormalised");

-- AddForeignKey
ALTER TABLE "supplier_invoices" ADD CONSTRAINT "supplier_invoices_reversalJournalEntryId_fkey" FOREIGN KEY ("reversalJournalEntryId") REFERENCES "journal_entries"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supplier_invoices" ADD CONSTRAINT "supplier_invoices_reversedByUserId_fkey" FOREIGN KEY ("reversedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gst_registration_periods" ADD CONSTRAINT "gst_registration_periods_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gst_registration_periods" ADD CONSTRAINT "gst_registration_periods_propertyId_fkey" FOREIGN KEY ("propertyId") REFERENCES "properties"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gst_registration_periods" ADD CONSTRAINT "gst_registration_periods_financialConfigurationId_fkey" FOREIGN KEY ("financialConfigurationId") REFERENCES "financial_configurations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gst_registration_periods" ADD CONSTRAINT "gst_registration_periods_recordedByUserId_fkey" FOREIGN KEY ("recordedByUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contractor_supplier_links" ADD CONSTRAINT "contractor_supplier_links_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contractor_supplier_links" ADD CONSTRAINT "contractor_supplier_links_propertyId_fkey" FOREIGN KEY ("propertyId") REFERENCES "properties"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contractor_supplier_links" ADD CONSTRAINT "contractor_supplier_links_contractorId_fkey" FOREIGN KEY ("contractorId") REFERENCES "contractors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contractor_supplier_links" ADD CONSTRAINT "contractor_supplier_links_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "suppliers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contractor_supplier_links" ADD CONSTRAINT "contractor_supplier_links_linkedByUserId_fkey" FOREIGN KEY ("linkedByUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contractor_supplier_links" ADD CONSTRAINT "contractor_supplier_links_endedByUserId_fkey" FOREIGN KEY ("endedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "maintenance_completion_policies" ADD CONSTRAINT "maintenance_completion_policies_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "maintenance_completion_policies" ADD CONSTRAINT "maintenance_completion_policies_propertyId_fkey" FOREIGN KEY ("propertyId") REFERENCES "properties"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "maintenance_completion_policies" ADD CONSTRAINT "maintenance_completion_policies_updatedByUserId_fkey" FOREIGN KEY ("updatedByUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "maintenance_completion_requirements" ADD CONSTRAINT "maintenance_completion_requirements_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "maintenance_completion_requirements" ADD CONSTRAINT "maintenance_completion_requirements_policyId_fkey" FOREIGN KEY ("policyId") REFERENCES "maintenance_completion_policies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_attachments" ADD CONSTRAINT "work_order_attachments_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_attachments" ADD CONSTRAINT "work_order_attachments_propertyId_fkey" FOREIGN KEY ("propertyId") REFERENCES "properties"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_attachments" ADD CONSTRAINT "work_order_attachments_workOrderId_fkey" FOREIGN KEY ("workOrderId") REFERENCES "work_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_attachments" ADD CONSTRAINT "work_order_attachments_submissionId_fkey" FOREIGN KEY ("submissionId") REFERENCES "work_order_submissions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_attachments" ADD CONSTRAINT "work_order_attachments_uploadedByUserId_fkey" FOREIGN KEY ("uploadedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_attachments" ADD CONSTRAINT "work_order_attachments_uploadedViaTokenId_fkey" FOREIGN KEY ("uploadedViaTokenId") REFERENCES "work_order_submission_tokens"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_attachments" ADD CONSTRAINT "work_order_attachments_rejectedByUserId_fkey" FOREIGN KEY ("rejectedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_submissions" ADD CONSTRAINT "work_order_submissions_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_submissions" ADD CONSTRAINT "work_order_submissions_propertyId_fkey" FOREIGN KEY ("propertyId") REFERENCES "properties"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_submissions" ADD CONSTRAINT "work_order_submissions_workOrderId_fkey" FOREIGN KEY ("workOrderId") REFERENCES "work_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_submissions" ADD CONSTRAINT "work_order_submissions_contractorId_fkey" FOREIGN KEY ("contractorId") REFERENCES "contractors"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_submissions" ADD CONSTRAINT "work_order_submissions_submittedViaTokenId_fkey" FOREIGN KEY ("submittedViaTokenId") REFERENCES "work_order_submission_tokens"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_submissions" ADD CONSTRAINT "work_order_submissions_submittedByUserId_fkey" FOREIGN KEY ("submittedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_submissions" ADD CONSTRAINT "work_order_submissions_reviewedByUserId_fkey" FOREIGN KEY ("reviewedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_submissions" ADD CONSTRAINT "work_order_submissions_convertedSupplierInvoiceId_fkey" FOREIGN KEY ("convertedSupplierInvoiceId") REFERENCES "supplier_invoices"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_submission_tokens" ADD CONSTRAINT "work_order_submission_tokens_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_submission_tokens" ADD CONSTRAINT "work_order_submission_tokens_workOrderId_fkey" FOREIGN KEY ("workOrderId") REFERENCES "work_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_submission_tokens" ADD CONSTRAINT "work_order_submission_tokens_contractorId_fkey" FOREIGN KEY ("contractorId") REFERENCES "contractors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_submission_tokens" ADD CONSTRAINT "work_order_submission_tokens_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_submission_tokens" ADD CONSTRAINT "work_order_submission_tokens_revokedByUserId_fkey" FOREIGN KEY ("revokedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_completion_acceptances" ADD CONSTRAINT "work_order_completion_acceptances_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_completion_acceptances" ADD CONSTRAINT "work_order_completion_acceptances_propertyId_fkey" FOREIGN KEY ("propertyId") REFERENCES "properties"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_completion_acceptances" ADD CONSTRAINT "work_order_completion_acceptances_workOrderId_fkey" FOREIGN KEY ("workOrderId") REFERENCES "work_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_completion_acceptances" ADD CONSTRAINT "work_order_completion_acceptances_submissionId_fkey" FOREIGN KEY ("submissionId") REFERENCES "work_order_submissions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_completion_acceptances" ADD CONSTRAINT "work_order_completion_acceptances_acceptedByUserId_fkey" FOREIGN KEY ("acceptedByUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_requirement_exceptions" ADD CONSTRAINT "work_order_requirement_exceptions_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_requirement_exceptions" ADD CONSTRAINT "work_order_requirement_exceptions_workOrderId_fkey" FOREIGN KEY ("workOrderId") REFERENCES "work_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_requirement_exceptions" ADD CONSTRAINT "work_order_requirement_exceptions_requirementId_fkey" FOREIGN KEY ("requirementId") REFERENCES "maintenance_completion_requirements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_requirement_exceptions" ADD CONSTRAINT "work_order_requirement_exceptions_grantedByUserId_fkey" FOREIGN KEY ("grantedByUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_invoice_matches" ADD CONSTRAINT "work_order_invoice_matches_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_invoice_matches" ADD CONSTRAINT "work_order_invoice_matches_propertyId_fkey" FOREIGN KEY ("propertyId") REFERENCES "properties"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_invoice_matches" ADD CONSTRAINT "work_order_invoice_matches_workOrderId_fkey" FOREIGN KEY ("workOrderId") REFERENCES "work_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_invoice_matches" ADD CONSTRAINT "work_order_invoice_matches_supplierInvoiceId_fkey" FOREIGN KEY ("supplierInvoiceId") REFERENCES "supplier_invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_invoice_matches" ADD CONSTRAINT "work_order_invoice_matches_submissionId_fkey" FOREIGN KEY ("submissionId") REFERENCES "work_order_submissions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_invoice_matches" ADD CONSTRAINT "work_order_invoice_matches_invoiceDocumentId_fkey" FOREIGN KEY ("invoiceDocumentId") REFERENCES "work_order_attachments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_invoice_matches" ADD CONSTRAINT "work_order_invoice_matches_linkedByUserId_fkey" FOREIGN KEY ("linkedByUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_invoice_matches" ADD CONSTRAINT "work_order_invoice_matches_unlinkedByUserId_fkey" FOREIGN KEY ("unlinkedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_invoice_matches" ADD CONSTRAINT "work_order_invoice_matches_approvedByUserId_fkey" FOREIGN KEY ("approvedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_obligation_exceptions" ADD CONSTRAINT "work_order_obligation_exceptions_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_obligation_exceptions" ADD CONSTRAINT "work_order_obligation_exceptions_propertyId_fkey" FOREIGN KEY ("propertyId") REFERENCES "properties"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_obligation_exceptions" ADD CONSTRAINT "work_order_obligation_exceptions_workOrderId_fkey" FOREIGN KEY ("workOrderId") REFERENCES "work_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_obligation_exceptions" ADD CONSTRAINT "work_order_obligation_exceptions_supplierInvoiceId_fkey" FOREIGN KEY ("supplierInvoiceId") REFERENCES "supplier_invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_obligation_exceptions" ADD CONSTRAINT "work_order_obligation_exceptions_approvedByUserId_fkey" FOREIGN KEY ("approvedByUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_financial_closeouts" ADD CONSTRAINT "work_order_financial_closeouts_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_financial_closeouts" ADD CONSTRAINT "work_order_financial_closeouts_propertyId_fkey" FOREIGN KEY ("propertyId") REFERENCES "properties"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_financial_closeouts" ADD CONSTRAINT "work_order_financial_closeouts_workOrderId_fkey" FOREIGN KEY ("workOrderId") REFERENCES "work_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_financial_closeouts" ADD CONSTRAINT "work_order_financial_closeouts_purchaseCommitmentId_fkey" FOREIGN KEY ("purchaseCommitmentId") REFERENCES "purchase_commitments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_financial_closeouts" ADD CONSTRAINT "work_order_financial_closeouts_closedByUserId_fkey" FOREIGN KEY ("closedByUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_invoice_extractions" ADD CONSTRAINT "work_order_invoice_extractions_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_invoice_extractions" ADD CONSTRAINT "work_order_invoice_extractions_workOrderId_fkey" FOREIGN KEY ("workOrderId") REFERENCES "work_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_invoice_extractions" ADD CONSTRAINT "work_order_invoice_extractions_attachmentId_fkey" FOREIGN KEY ("attachmentId") REFERENCES "work_order_attachments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_invoice_extractions" ADD CONSTRAINT "work_order_invoice_extractions_requestedByUserId_fkey" FOREIGN KEY ("requestedByUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_invoice_extracted_fields" ADD CONSTRAINT "work_order_invoice_extracted_fields_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_invoice_extracted_fields" ADD CONSTRAINT "work_order_invoice_extracted_fields_workOrderInvoiceExtrac_fkey" FOREIGN KEY ("workOrderInvoiceExtractionId") REFERENCES "work_order_invoice_extractions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_invoice_extracted_fields" ADD CONSTRAINT "work_order_invoice_extracted_fields_acceptedByUserId_fkey" FOREIGN KEY ("acceptedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_invoice_field_corrections" ADD CONSTRAINT "work_order_invoice_field_corrections_fieldId_fkey" FOREIGN KEY ("fieldId") REFERENCES "work_order_invoice_extracted_fields"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_invoice_field_corrections" ADD CONSTRAINT "work_order_invoice_field_corrections_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_invoice_field_corrections" ADD CONSTRAINT "work_order_invoice_field_corrections_correctedByUserId_fkey" FOREIGN KEY ("correctedByUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "maintenance_completion_feedback" ADD CONSTRAINT "maintenance_completion_feedback_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "maintenance_completion_feedback" ADD CONSTRAINT "maintenance_completion_feedback_maintenanceRequestId_fkey" FOREIGN KEY ("maintenanceRequestId") REFERENCES "maintenance_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "maintenance_completion_feedback" ADD CONSTRAINT "maintenance_completion_feedback_workOrderId_fkey" FOREIGN KEY ("workOrderId") REFERENCES "work_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "maintenance_completion_feedback" ADD CONSTRAINT "maintenance_completion_feedback_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------
-- M7 hand-written additions (maintenance-m7-architecture-design.md §4).
-- ---------------------------------------------------------------------------

-- ADR-035 §4: every pre-M7 commitment is GST_INCLUSIVE (what M6 actually
-- committed). The column DEFAULT above already backfilled every existing row;
-- no event is written and no amount changes.

-- §4.2: backfill the duplicate-detection key for every existing invoice.
UPDATE "supplier_invoices"
SET "invoiceNumberNormalised" = upper(regexp_replace("invoiceNumber", '[^A-Za-z0-9]', '', 'g'))
WHERE "invoiceNumberNormalised" IS NULL;

-- §5: at most one ACTIVE contractor ↔ supplier link per (contractor, property).
CREATE UNIQUE INDEX "contractor_supplier_links_active_contractor_property_key"
  ON "contractor_supplier_links"("contractorId", "propertyId")
  WHERE "endedAt" IS NULL;

-- §6: exactly one organisation-level completion policy (propertyId NULL) —
-- the composite unique above treats NULLs as distinct.
CREATE UNIQUE INDEX "maintenance_completion_policies_org_level_key"
  ON "maintenance_completion_policies"("organisationId")
  WHERE "propertyId" IS NULL;

-- §6: one "every category" requirement row per (policy, kind) — the composite
-- unique (policyId, category, kind) treats a NULL category as distinct.
CREATE UNIQUE INDEX "maintenance_completion_requirements_all_categories_key"
  ON "maintenance_completion_requirements"("policyId", "kind")
  WHERE "category" IS NULL;

-- ADR-035 §2: a GST registration period never ends before it starts.
ALTER TABLE "gst_registration_periods"
  ADD CONSTRAINT "gst_registration_periods_effective_range_check"
  CHECK ("effectiveTo" IS NULL OR "effectiveTo" >= "effectiveFrom");

-- §18.5: reporter completion feedback rating 1–5.
ALTER TABLE "maintenance_completion_feedback"
  ADD CONSTRAINT "maintenance_completion_feedback_rating_check"
  CHECK ("rating" BETWEEN 1 AND 5);
