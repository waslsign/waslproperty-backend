-- CreateEnum
CREATE TYPE "MigratedPeriodSummaryLineType" AS ENUM ('LEVY_INCOME', 'EXPENSE');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "ActivityEventType" ADD VALUE 'MIGRATED_PERIOD_SUMMARY_RECORDED';
ALTER TYPE "ActivityEventType" ADD VALUE 'FINANCIAL_MIGRATED_PERIOD_SUMMARY_POSTED';
ALTER TYPE "ActivityEventType" ADD VALUE 'SUPPLIER_MIGRATED_INVOICES_BULK_RECORDED';

-- CreateTable
CREATE TABLE "migrated_period_summary_lines" (
    "id" TEXT NOT NULL,
    "publicReference" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "propertyId" TEXT NOT NULL,
    "financialConfigurationId" TEXT NOT NULL,
    "financialFundId" TEXT NOT NULL,
    "lineType" "MigratedPeriodSummaryLineType" NOT NULL,
    "expenseAccountId" TEXT,
    "amount" DECIMAL(12,2) NOT NULL,
    "referenceNote" TEXT,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "migrated_period_summary_lines_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "migrated_period_summary_lines_publicReference_key" ON "migrated_period_summary_lines"("publicReference");

-- CreateIndex
CREATE INDEX "migrated_period_summary_lines_financialConfigurationId_idx" ON "migrated_period_summary_lines"("financialConfigurationId");

-- CreateIndex
CREATE INDEX "migrated_period_summary_lines_propertyId_idx" ON "migrated_period_summary_lines"("propertyId");

-- AddForeignKey
ALTER TABLE "migrated_period_summary_lines" ADD CONSTRAINT "migrated_period_summary_lines_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "migrated_period_summary_lines" ADD CONSTRAINT "migrated_period_summary_lines_propertyId_fkey" FOREIGN KEY ("propertyId") REFERENCES "properties"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "migrated_period_summary_lines" ADD CONSTRAINT "migrated_period_summary_lines_financialConfigurationId_fkey" FOREIGN KEY ("financialConfigurationId") REFERENCES "financial_configurations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "migrated_period_summary_lines" ADD CONSTRAINT "migrated_period_summary_lines_financialFundId_fkey" FOREIGN KEY ("financialFundId") REFERENCES "financial_funds"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "migrated_period_summary_lines" ADD CONSTRAINT "migrated_period_summary_lines_expenseAccountId_fkey" FOREIGN KEY ("expenseAccountId") REFERENCES "accounting_accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "migrated_period_summary_lines" ADD CONSTRAINT "migrated_period_summary_lines_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
