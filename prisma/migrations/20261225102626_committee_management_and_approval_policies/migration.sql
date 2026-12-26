-- CreateEnum
CREATE TYPE "CommitteePosition" AS ENUM ('CHAIR', 'SECRETARY', 'TREASURER', 'MEMBER');

-- CreateEnum
CREATE TYPE "CommitteeApprovalRequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'EXPIRED', 'SUPERSEDED');

-- CreateEnum
CREATE TYPE "CommitteeApprovalOutcome" AS ENUM ('QUOTE_APPROVED', 'ALL_QUOTES_REJECTED', 'JOB_REJECTED', 'EXPIRED_NO_QUORUM', 'SUPERSEDED_BY_MATERIAL_CHANGE');

-- CreateEnum
CREATE TYPE "CommitteeDecisionType" AS ENUM ('APPROVE_QUOTE', 'REJECT_ALL_QUOTES', 'REJECT_JOB', 'ABSTAIN');

-- CreateEnum
CREATE TYPE "CommitteeDecisionChannel" AS ENUM ('PORTAL', 'EXTERNAL_LINK');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "ActivityEventType" ADD VALUE 'COMMITTEE_MEMBER_ADDED';
ALTER TYPE "ActivityEventType" ADD VALUE 'COMMITTEE_MEMBERSHIP_ENDED';
ALTER TYPE "ActivityEventType" ADD VALUE 'COMMITTEE_POSITION_CHANGED';
ALTER TYPE "ActivityEventType" ADD VALUE 'PROPERTY_APPROVAL_POLICY_UPDATED';
ALTER TYPE "ActivityEventType" ADD VALUE 'COMMITTEE_APPROVAL_POLICY_UPDATED';
ALTER TYPE "ActivityEventType" ADD VALUE 'COMMITTEE_SUBMISSION_PACK_PREPARED';
ALTER TYPE "ActivityEventType" ADD VALUE 'COMMITTEE_APPROVAL_REQUESTED';
ALTER TYPE "ActivityEventType" ADD VALUE 'COMMITTEE_DECISION_RECORDED';
ALTER TYPE "ActivityEventType" ADD VALUE 'COMMITTEE_APPROVAL_RESOLVED';
ALTER TYPE "ActivityEventType" ADD VALUE 'COMMITTEE_APPROVAL_SUPERSEDED';

-- AlterEnum
ALTER TYPE "ContractorQuoteSource" ADD VALUE 'DIRECT_WORK';

-- AlterTable
ALTER TABLE "approval_policy_rules" ADD COLUMN     "delegatedAuthorityLimit" DECIMAL(12,2),
ADD COLUMN     "emergencyBypassAllowed" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "overBudgetRequiresCommittee" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "requiredApprovalCount" INTEGER,
ADD COLUMN     "requiresCommittee" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "property_memberships" ADD COLUMN     "committeePosition" "CommitteePosition";

-- CreateTable
CREATE TABLE "property_approval_policies" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "propertyId" TEXT NOT NULL,
    "currencyCode" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdByUserId" TEXT NOT NULL,
    "updatedByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "property_approval_policies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "property_approval_policy_rules" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "propertyId" TEXT NOT NULL,
    "policyId" TEXT NOT NULL,
    "minAmount" DECIMAL(12,2) NOT NULL,
    "maxAmount" DECIMAL(12,2),
    "workflowMode" "WorkflowMode" NOT NULL,
    "requiresCommittee" BOOLEAN NOT NULL DEFAULT false,
    "requiredApprovalCount" INTEGER,
    "delegatedAuthorityLimit" DECIMAL(12,2),
    "emergencyBypassAllowed" BOOLEAN NOT NULL DEFAULT false,
    "overBudgetRequiresCommittee" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "property_approval_policy_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "committee_approval_policies" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "propertyId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "defaultRequiredApprovalCount" INTEGER NOT NULL DEFAULT 1,
    "requestExpiryDays" INTEGER NOT NULL DEFAULT 14,
    "emergencyRatificationGraceDays" INTEGER NOT NULL DEFAULT 7,
    "createdByUserId" TEXT NOT NULL,
    "updatedByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "committee_approval_policies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "committee_submission_packs" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "propertyId" TEXT NOT NULL,
    "maintenanceRequestId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "scopeDescription" TEXT NOT NULL,
    "managerNotes" TEXT,
    "financialAllocationSnapshot" JSONB NOT NULL,
    "budgetAvailabilitySnapshot" JSONB NOT NULL,
    "quotesSnapshot" JSONB NOT NULL,
    "selectedQuoteId" TEXT,
    "propertyAndLocationSnapshot" JSONB NOT NULL,
    "supersededByPackId" TEXT,
    "preparedByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "committee_submission_packs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "committee_approval_requests" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "propertyId" TEXT NOT NULL,
    "maintenanceRequestId" TEXT NOT NULL,
    "submissionPackId" TEXT NOT NULL,
    "status" "CommitteeApprovalRequestStatus" NOT NULL DEFAULT 'PENDING',
    "outcome" "CommitteeApprovalOutcome",
    "requiredApprovalCount" INTEGER NOT NULL,
    "approvalPolicySnapshot" JSONB NOT NULL,
    "supersededByRequestId" TEXT,
    "createdByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3),
    "decidedAt" TIMESTAMP(3),

    CONSTRAINT "committee_approval_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "committee_approval_eligible_approvers" (
    "id" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "propertyMembershipId" TEXT NOT NULL,

    CONSTRAINT "committee_approval_eligible_approvers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "committee_decisions" (
    "id" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "propertyMembershipId" TEXT NOT NULL,
    "decisionType" "CommitteeDecisionType" NOT NULL,
    "approvedQuoteId" TEXT,
    "rejectionReason" TEXT,
    "conflictOfInterest" BOOLEAN NOT NULL DEFAULT false,
    "comment" TEXT,
    "channel" "CommitteeDecisionChannel" NOT NULL,
    "decidedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "committee_decisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "committee_approval_comments" (
    "id" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "propertyMembershipId" TEXT,
    "authorUserId" TEXT,
    "body" TEXT NOT NULL,
    "channel" "CommitteeDecisionChannel" NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "committee_approval_comments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "committee_approval_tokens" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "propertyMembershipId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "tokenExpiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "otpCodeHash" TEXT,
    "otpExpiresAt" TIMESTAMP(3),
    "otpAttempts" INTEGER NOT NULL DEFAULT 0,
    "otpRequestedAt" TIMESTAMP(3),
    "otpVerifiedAt" TIMESTAMP(3),
    "createdByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "committee_approval_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "property_approval_policies_propertyId_key" ON "property_approval_policies"("propertyId");

-- CreateIndex
CREATE INDEX "property_approval_policies_organisationId_idx" ON "property_approval_policies"("organisationId");

-- CreateIndex
CREATE INDEX "property_approval_policy_rules_organisationId_idx" ON "property_approval_policy_rules"("organisationId");

-- CreateIndex
CREATE INDEX "property_approval_policy_rules_propertyId_idx" ON "property_approval_policy_rules"("propertyId");

-- CreateIndex
CREATE INDEX "property_approval_policy_rules_policyId_idx" ON "property_approval_policy_rules"("policyId");

-- CreateIndex
CREATE UNIQUE INDEX "committee_approval_policies_propertyId_key" ON "committee_approval_policies"("propertyId");

-- CreateIndex
CREATE UNIQUE INDEX "committee_submission_packs_supersededByPackId_key" ON "committee_submission_packs"("supersededByPackId");

-- CreateIndex
CREATE INDEX "committee_submission_packs_organisationId_idx" ON "committee_submission_packs"("organisationId");

-- CreateIndex
CREATE INDEX "committee_submission_packs_propertyId_idx" ON "committee_submission_packs"("propertyId");

-- CreateIndex
CREATE UNIQUE INDEX "committee_submission_packs_maintenanceRequestId_version_key" ON "committee_submission_packs"("maintenanceRequestId", "version");

-- CreateIndex
CREATE UNIQUE INDEX "committee_approval_requests_supersededByRequestId_key" ON "committee_approval_requests"("supersededByRequestId");

-- CreateIndex
CREATE INDEX "committee_approval_requests_organisationId_idx" ON "committee_approval_requests"("organisationId");

-- CreateIndex
CREATE INDEX "committee_approval_requests_propertyId_idx" ON "committee_approval_requests"("propertyId");

-- CreateIndex
CREATE INDEX "committee_approval_requests_maintenanceRequestId_idx" ON "committee_approval_requests"("maintenanceRequestId");

-- CreateIndex
CREATE INDEX "committee_approval_eligible_approvers_requestId_idx" ON "committee_approval_eligible_approvers"("requestId");

-- CreateIndex
CREATE UNIQUE INDEX "committee_approval_eligible_approvers_requestId_propertyMem_key" ON "committee_approval_eligible_approvers"("requestId", "propertyMembershipId");

-- CreateIndex
CREATE INDEX "committee_decisions_requestId_idx" ON "committee_decisions"("requestId");

-- CreateIndex
CREATE INDEX "committee_decisions_requestId_approvedQuoteId_idx" ON "committee_decisions"("requestId", "approvedQuoteId");

-- CreateIndex
CREATE UNIQUE INDEX "committee_decisions_requestId_propertyMembershipId_key" ON "committee_decisions"("requestId", "propertyMembershipId");

-- CreateIndex
CREATE INDEX "committee_approval_comments_requestId_idx" ON "committee_approval_comments"("requestId");

-- CreateIndex
CREATE UNIQUE INDEX "committee_approval_tokens_tokenHash_key" ON "committee_approval_tokens"("tokenHash");

-- CreateIndex
CREATE INDEX "committee_approval_tokens_organisationId_idx" ON "committee_approval_tokens"("organisationId");

-- CreateIndex
CREATE UNIQUE INDEX "committee_approval_tokens_requestId_propertyMembershipId_key" ON "committee_approval_tokens"("requestId", "propertyMembershipId");

-- AddForeignKey
ALTER TABLE "property_approval_policies" ADD CONSTRAINT "property_approval_policies_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "property_approval_policies" ADD CONSTRAINT "property_approval_policies_propertyId_fkey" FOREIGN KEY ("propertyId") REFERENCES "properties"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "property_approval_policies" ADD CONSTRAINT "property_approval_policies_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "property_approval_policies" ADD CONSTRAINT "property_approval_policies_updatedByUserId_fkey" FOREIGN KEY ("updatedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "property_approval_policy_rules" ADD CONSTRAINT "property_approval_policy_rules_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "property_approval_policy_rules" ADD CONSTRAINT "property_approval_policy_rules_propertyId_fkey" FOREIGN KEY ("propertyId") REFERENCES "properties"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "property_approval_policy_rules" ADD CONSTRAINT "property_approval_policy_rules_policyId_fkey" FOREIGN KEY ("policyId") REFERENCES "property_approval_policies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "committee_approval_policies" ADD CONSTRAINT "committee_approval_policies_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "committee_approval_policies" ADD CONSTRAINT "committee_approval_policies_propertyId_fkey" FOREIGN KEY ("propertyId") REFERENCES "properties"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "committee_approval_policies" ADD CONSTRAINT "committee_approval_policies_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "committee_approval_policies" ADD CONSTRAINT "committee_approval_policies_updatedByUserId_fkey" FOREIGN KEY ("updatedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "committee_submission_packs" ADD CONSTRAINT "committee_submission_packs_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "committee_submission_packs" ADD CONSTRAINT "committee_submission_packs_propertyId_fkey" FOREIGN KEY ("propertyId") REFERENCES "properties"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "committee_submission_packs" ADD CONSTRAINT "committee_submission_packs_maintenanceRequestId_fkey" FOREIGN KEY ("maintenanceRequestId") REFERENCES "maintenance_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "committee_submission_packs" ADD CONSTRAINT "committee_submission_packs_preparedByUserId_fkey" FOREIGN KEY ("preparedByUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "committee_submission_packs" ADD CONSTRAINT "committee_submission_packs_supersededByPackId_fkey" FOREIGN KEY ("supersededByPackId") REFERENCES "committee_submission_packs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "committee_approval_requests" ADD CONSTRAINT "committee_approval_requests_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "committee_approval_requests" ADD CONSTRAINT "committee_approval_requests_propertyId_fkey" FOREIGN KEY ("propertyId") REFERENCES "properties"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "committee_approval_requests" ADD CONSTRAINT "committee_approval_requests_maintenanceRequestId_fkey" FOREIGN KEY ("maintenanceRequestId") REFERENCES "maintenance_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "committee_approval_requests" ADD CONSTRAINT "committee_approval_requests_submissionPackId_fkey" FOREIGN KEY ("submissionPackId") REFERENCES "committee_submission_packs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "committee_approval_requests" ADD CONSTRAINT "committee_approval_requests_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "committee_approval_requests" ADD CONSTRAINT "committee_approval_requests_supersededByRequestId_fkey" FOREIGN KEY ("supersededByRequestId") REFERENCES "committee_approval_requests"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "committee_approval_eligible_approvers" ADD CONSTRAINT "committee_approval_eligible_approvers_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "committee_approval_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "committee_approval_eligible_approvers" ADD CONSTRAINT "committee_approval_eligible_approvers_propertyMembershipId_fkey" FOREIGN KEY ("propertyMembershipId") REFERENCES "property_memberships"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "committee_decisions" ADD CONSTRAINT "committee_decisions_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "committee_approval_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "committee_decisions" ADD CONSTRAINT "committee_decisions_propertyMembershipId_fkey" FOREIGN KEY ("propertyMembershipId") REFERENCES "property_memberships"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "committee_decisions" ADD CONSTRAINT "committee_decisions_approvedQuoteId_fkey" FOREIGN KEY ("approvedQuoteId") REFERENCES "contractor_quotes"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "committee_approval_comments" ADD CONSTRAINT "committee_approval_comments_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "committee_approval_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "committee_approval_comments" ADD CONSTRAINT "committee_approval_comments_propertyMembershipId_fkey" FOREIGN KEY ("propertyMembershipId") REFERENCES "property_memberships"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "committee_approval_comments" ADD CONSTRAINT "committee_approval_comments_authorUserId_fkey" FOREIGN KEY ("authorUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "committee_approval_tokens" ADD CONSTRAINT "committee_approval_tokens_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "committee_approval_tokens" ADD CONSTRAINT "committee_approval_tokens_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "committee_approval_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "committee_approval_tokens" ADD CONSTRAINT "committee_approval_tokens_propertyMembershipId_fkey" FOREIGN KEY ("propertyMembershipId") REFERENCES "property_memberships"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "committee_approval_tokens" ADD CONSTRAINT "committee_approval_tokens_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
