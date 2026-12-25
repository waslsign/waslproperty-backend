-- CreateEnum
CREATE TYPE "BudgetControlMode" AS ENUM ('WARN', 'RESTRICT');

-- CreateEnum
CREATE TYPE "PurchaseCommitmentStatus" AS ENUM ('OPEN', 'CLOSED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "PurchaseCommitmentEventType" AS ENUM ('CREATED', 'ADJUSTED', 'CONSUMED', 'RELEASED', 'CANCELLED', 'OVERRIDE_APPLIED');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "ActivityEventType" ADD VALUE 'MAINTENANCE_REQUEST_FINANCIAL_ALLOCATION_UPDATED';
ALTER TYPE "ActivityEventType" ADD VALUE 'PURCHASE_COMMITMENT_CREATED';
ALTER TYPE "ActivityEventType" ADD VALUE 'PURCHASE_COMMITMENT_ADJUSTED';
ALTER TYPE "ActivityEventType" ADD VALUE 'PURCHASE_COMMITMENT_CONSUMED';
ALTER TYPE "ActivityEventType" ADD VALUE 'PURCHASE_COMMITMENT_RELEASED';
ALTER TYPE "ActivityEventType" ADD VALUE 'PURCHASE_COMMITMENT_CANCELLED';

-- AlterTable
ALTER TABLE "financial_configurations" ADD COLUMN     "budgetControlMode" "BudgetControlMode" NOT NULL DEFAULT 'RESTRICT';

-- AlterTable
ALTER TABLE "maintenance_requests" ADD COLUMN     "estimatedExpenditure" DECIMAL(14,2),
ADD COLUMN     "expenseAccountId" TEXT,
ADD COLUMN     "financialBudgetLineId" TEXT,
ADD COLUMN     "financialFundId" TEXT;

-- CreateTable
CREATE TABLE "purchase_commitments" (
    "id" TEXT NOT NULL,
    "publicReference" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "propertyId" TEXT NOT NULL,
    "financialConfigurationId" TEXT NOT NULL,
    "financialFundId" TEXT NOT NULL,
    "financialBudgetLineId" TEXT,
    "workOrderId" TEXT NOT NULL,
    "originalCommittedAmount" DECIMAL(14,2) NOT NULL,
    "committedAmount" DECIMAL(14,2) NOT NULL,
    "consumedAmount" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "releasedAmount" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "status" "PurchaseCommitmentStatus" NOT NULL DEFAULT 'OPEN',
    "currencyCode" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "purchase_commitments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "purchase_commitment_events" (
    "id" TEXT NOT NULL,
    "purchaseCommitmentId" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "propertyId" TEXT NOT NULL,
    "eventType" "PurchaseCommitmentEventType" NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "reason" TEXT,
    "performedByUserId" TEXT,
    "sourceType" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "sourceEventVersion" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "purchase_commitment_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "purchase_commitments_publicReference_key" ON "purchase_commitments"("publicReference");

-- CreateIndex
CREATE UNIQUE INDEX "purchase_commitments_workOrderId_key" ON "purchase_commitments"("workOrderId");

-- CreateIndex
CREATE INDEX "purchase_commitments_organisationId_idx" ON "purchase_commitments"("organisationId");

-- CreateIndex
CREATE INDEX "purchase_commitments_propertyId_idx" ON "purchase_commitments"("propertyId");

-- CreateIndex
CREATE INDEX "purchase_commitments_financialFundId_idx" ON "purchase_commitments"("financialFundId");

-- CreateIndex
CREATE INDEX "purchase_commitments_financialBudgetLineId_idx" ON "purchase_commitments"("financialBudgetLineId");

-- CreateIndex
CREATE INDEX "purchase_commitment_events_purchaseCommitmentId_idx" ON "purchase_commitment_events"("purchaseCommitmentId");

-- CreateIndex
CREATE INDEX "purchase_commitment_events_organisationId_idx" ON "purchase_commitment_events"("organisationId");

-- CreateIndex
CREATE INDEX "purchase_commitment_events_propertyId_idx" ON "purchase_commitment_events"("propertyId");

-- CreateIndex
CREATE UNIQUE INDEX "purchase_commitment_events_purchaseCommitmentId_sourceType__key" ON "purchase_commitment_events"("purchaseCommitmentId", "sourceType", "sourceId", "sourceEventVersion");

-- AddForeignKey
ALTER TABLE "maintenance_requests" ADD CONSTRAINT "maintenance_requests_financialFundId_fkey" FOREIGN KEY ("financialFundId") REFERENCES "financial_funds"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "maintenance_requests" ADD CONSTRAINT "maintenance_requests_expenseAccountId_fkey" FOREIGN KEY ("expenseAccountId") REFERENCES "accounting_accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "maintenance_requests" ADD CONSTRAINT "maintenance_requests_financialBudgetLineId_fkey" FOREIGN KEY ("financialBudgetLineId") REFERENCES "financial_budget_lines"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "purchase_commitments" ADD CONSTRAINT "purchase_commitments_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "purchase_commitments" ADD CONSTRAINT "purchase_commitments_propertyId_fkey" FOREIGN KEY ("propertyId") REFERENCES "properties"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "purchase_commitments" ADD CONSTRAINT "purchase_commitments_financialConfigurationId_fkey" FOREIGN KEY ("financialConfigurationId") REFERENCES "financial_configurations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "purchase_commitments" ADD CONSTRAINT "purchase_commitments_financialFundId_fkey" FOREIGN KEY ("financialFundId") REFERENCES "financial_funds"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "purchase_commitments" ADD CONSTRAINT "purchase_commitments_financialBudgetLineId_fkey" FOREIGN KEY ("financialBudgetLineId") REFERENCES "financial_budget_lines"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "purchase_commitments" ADD CONSTRAINT "purchase_commitments_workOrderId_fkey" FOREIGN KEY ("workOrderId") REFERENCES "work_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "purchase_commitment_events" ADD CONSTRAINT "purchase_commitment_events_purchaseCommitmentId_fkey" FOREIGN KEY ("purchaseCommitmentId") REFERENCES "purchase_commitments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "purchase_commitment_events" ADD CONSTRAINT "purchase_commitment_events_performedByUserId_fkey" FOREIGN KEY ("performedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
