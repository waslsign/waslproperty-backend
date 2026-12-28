-- M6 final remediation: governance (design doc §20.1, §20.2, §20.7).
-- CreateEnum
CREATE TYPE "PurchaseCommitmentOrigin" AS ENUM ('MANUAL', 'WORK_ORDER_ISSUANCE');

-- AlterTable
ALTER TABLE "maintenance_requests" ADD COLUMN     "siteAccessInstructions" TEXT,
ADD COLUMN     "siteContactName" TEXT;

-- AlterTable
ALTER TABLE "properties" ADD COLUMN     "defaultSiteAccessInstructions" TEXT,
ADD COLUMN     "defaultSiteContactName" TEXT;

-- AlterTable
-- M6 final remediation (design doc §20.2): every pre-existing commitment is
-- backfilled MANUAL via the column default. That is the only provable
-- origin: pre-remediation issuance wrote no origin marker, so no row is
-- relabelled WORK_ORDER_ISSUANCE by inference. History is not rewritten.
ALTER TABLE "purchase_commitments" ADD COLUMN     "origin" "PurchaseCommitmentOrigin" NOT NULL DEFAULT 'MANUAL';

-- CreateTable
CREATE TABLE "work_order_cancellation_assessments" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "propertyId" TEXT NOT NULL,
    "workOrderId" TEXT NOT NULL,
    "purchaseCommitmentId" TEXT NOT NULL,
    "currencyCode" TEXT NOT NULL,
    "outstandingBeforeAmount" DECIMAL(14,2) NOT NULL,
    "workPerformedAmount" DECIMAL(14,2) NOT NULL,
    "workPerformedNotes" TEXT,
    "cancellationChargesAmount" DECIMAL(14,2) NOT NULL,
    "cancellationChargesNotes" TEXT,
    "materialsAmount" DECIMAL(14,2) NOT NULL,
    "materialsNotes" TEXT,
    "otherObligationsAmount" DECIMAL(14,2) NOT NULL,
    "otherObligationsDescription" TEXT,
    "assessmentNotes" TEXT,
    "retainedAmount" DECIMAL(14,2) NOT NULL,
    "releasedAmount" DECIMAL(14,2) NOT NULL,
    "retainedForInvoiceMatching" BOOLEAN NOT NULL,
    "assessedByUserId" TEXT NOT NULL,
    "assessedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "work_order_cancellation_assessments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "work_order_cancellation_assessments_workOrderId_key" ON "work_order_cancellation_assessments"("workOrderId");

-- CreateIndex
CREATE INDEX "work_order_cancellation_assessments_organisationId_idx" ON "work_order_cancellation_assessments"("organisationId");

-- CreateIndex
CREATE INDEX "work_order_cancellation_assessments_propertyId_idx" ON "work_order_cancellation_assessments"("propertyId");

-- CreateIndex
CREATE INDEX "work_order_cancellation_assessments_purchaseCommitmentId_idx" ON "work_order_cancellation_assessments"("purchaseCommitmentId");

-- AddForeignKey
ALTER TABLE "work_order_cancellation_assessments" ADD CONSTRAINT "work_order_cancellation_assessments_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_cancellation_assessments" ADD CONSTRAINT "work_order_cancellation_assessments_workOrderId_fkey" FOREIGN KEY ("workOrderId") REFERENCES "work_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_cancellation_assessments" ADD CONSTRAINT "work_order_cancellation_assessments_purchaseCommitmentId_fkey" FOREIGN KEY ("purchaseCommitmentId") REFERENCES "purchase_commitments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_cancellation_assessments" ADD CONSTRAINT "work_order_cancellation_assessments_assessedByUserId_fkey" FOREIGN KEY ("assessedByUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
