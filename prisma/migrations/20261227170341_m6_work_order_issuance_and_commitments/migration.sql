-- CreateEnum
CREATE TYPE "DeliveryAttemptStatus" AS ENUM ('SENT', 'FAILED');

-- AlterEnum
ALTER TYPE "WorkOrderStatus" ADD VALUE 'ISSUED';

-- AlterTable
ALTER TABLE "financial_configurations" ADD COLUMN     "defaultWorkOrderConditions" TEXT;

-- AlterTable
ALTER TABLE "work_orders" ADD COLUMN     "acknowledgedAt" TIMESTAMP(3),
ADD COLUMN     "acknowledgedByUserId" TEXT,
ADD COLUMN     "acknowledgedMethod" TEXT,
ADD COLUMN     "cancellationReason" TEXT,
ADD COLUMN     "cancelledAt" TIMESTAMP(3),
ADD COLUMN     "cancelledByUserId" TEXT,
ADD COLUMN     "issuedAt" TIMESTAMP(3),
ADD COLUMN     "issuedByUserId" TEXT,
ADD COLUMN     "issuedDocumentVersion" INTEGER,
ADD COLUMN     "siteAccessInstructions" TEXT,
ADD COLUMN     "siteContactName" TEXT;

-- CreateTable
CREATE TABLE "work_order_issuance_documents" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "workOrderId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "storageKey" TEXT NOT NULL,
    "snapshot" JSONB NOT NULL,
    "generatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "generatedByUserId" TEXT NOT NULL,

    CONSTRAINT "work_order_issuance_documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "work_order_issuance_delivery_attempts" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "workOrderIssuanceDocumentId" TEXT NOT NULL,
    "recipientContractorId" TEXT NOT NULL,
    "recipientEmail" TEXT NOT NULL,
    "attemptedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "status" "DeliveryAttemptStatus" NOT NULL,
    "failureReason" TEXT,
    "performedByUserId" TEXT,

    CONSTRAINT "work_order_issuance_delivery_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "work_order_issuance_documents_organisationId_idx" ON "work_order_issuance_documents"("organisationId");

-- CreateIndex
CREATE UNIQUE INDEX "work_order_issuance_documents_workOrderId_version_key" ON "work_order_issuance_documents"("workOrderId", "version");

-- CreateIndex
CREATE INDEX "work_order_issuance_delivery_attempts_organisationId_idx" ON "work_order_issuance_delivery_attempts"("organisationId");

-- CreateIndex
CREATE INDEX "work_order_issuance_delivery_attempts_workOrderIssuanceDocu_idx" ON "work_order_issuance_delivery_attempts"("workOrderIssuanceDocumentId");

-- AddForeignKey
ALTER TABLE "work_orders" ADD CONSTRAINT "work_orders_issuedByUserId_fkey" FOREIGN KEY ("issuedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_orders" ADD CONSTRAINT "work_orders_acknowledgedByUserId_fkey" FOREIGN KEY ("acknowledgedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_orders" ADD CONSTRAINT "work_orders_cancelledByUserId_fkey" FOREIGN KEY ("cancelledByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_issuance_documents" ADD CONSTRAINT "work_order_issuance_documents_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_issuance_documents" ADD CONSTRAINT "work_order_issuance_documents_workOrderId_fkey" FOREIGN KEY ("workOrderId") REFERENCES "work_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_issuance_documents" ADD CONSTRAINT "work_order_issuance_documents_generatedByUserId_fkey" FOREIGN KEY ("generatedByUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_issuance_delivery_attempts" ADD CONSTRAINT "work_order_issuance_delivery_attempts_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_issuance_delivery_attempts" ADD CONSTRAINT "work_order_issuance_delivery_attempts_workOrderIssuanceDoc_fkey" FOREIGN KEY ("workOrderIssuanceDocumentId") REFERENCES "work_order_issuance_documents"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_issuance_delivery_attempts" ADD CONSTRAINT "work_order_issuance_delivery_attempts_recipientContractorI_fkey" FOREIGN KEY ("recipientContractorId") REFERENCES "contractors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "work_order_issuance_delivery_attempts" ADD CONSTRAINT "work_order_issuance_delivery_attempts_performedByUserId_fkey" FOREIGN KEY ("performedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
