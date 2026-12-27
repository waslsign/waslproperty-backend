-- CreateEnum
CREATE TYPE "QuoteClarificationSenderType" AS ENUM ('MANAGER', 'CONTRACTOR');

-- AlterEnum
ALTER TYPE "ContractorQuoteStatus" ADD VALUE 'SUPERSEDED';

-- AlterEnum
ALTER TYPE "MaintenanceRequestStatus" ADD VALUE 'REJECTED';

-- AlterTable
ALTER TABLE "contractor_quotes" ADD COLUMN     "amountExclGst" DECIMAL(10,2),
ADD COLUMN     "gstAmount" DECIMAL(10,2),
ADD COLUMN     "managerNotes" TEXT,
ADD COLUMN     "previousQuoteId" TEXT,
ADD COLUMN     "quotationDate" TIMESTAMP(3),
ADD COLUMN     "quotationReference" TEXT,
ADD COLUMN     "supersededAt" TIMESTAMP(3),
ADD COLUMN     "validUntil" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "contractors" ADD COLUMN     "serviceArea" TEXT;

-- AlterTable
ALTER TABLE "maintenance_requests" ADD COLUMN     "rejectedAt" TIMESTAMP(3),
ADD COLUMN     "rejectedByUserId" TEXT,
ADD COLUMN     "rejectionReason" TEXT;

-- AlterTable
ALTER TABLE "quote_round_invitations" ADD COLUMN     "lastReminderSentAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "quote_rounds" ADD COLUMN     "cancelledReason" TEXT,
ADD COLUMN     "comparisonNotes" TEXT,
ADD COLUMN     "comparisonNotesUpdatedAt" TIMESTAMP(3),
ADD COLUMN     "comparisonNotesUpdatedByUserId" TEXT,
ADD COLUMN     "followUpOfRoundId" TEXT;

-- CreateTable
CREATE TABLE "quote_clarification_messages" (
    "id" TEXT NOT NULL,
    "organisationId" TEXT NOT NULL,
    "quoteRoundInvitationId" TEXT NOT NULL,
    "senderType" "QuoteClarificationSenderType" NOT NULL,
    "senderUserId" TEXT,
    "body" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "quote_clarification_messages_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "quote_clarification_messages_organisationId_idx" ON "quote_clarification_messages"("organisationId");

-- CreateIndex
CREATE INDEX "quote_clarification_messages_quoteRoundInvitationId_idx" ON "quote_clarification_messages"("quoteRoundInvitationId");

-- CreateIndex
CREATE UNIQUE INDEX "contractor_quotes_previousQuoteId_key" ON "contractor_quotes"("previousQuoteId");

-- CreateIndex
CREATE UNIQUE INDEX "quote_rounds_followUpOfRoundId_key" ON "quote_rounds"("followUpOfRoundId");

-- AddForeignKey
ALTER TABLE "maintenance_requests" ADD CONSTRAINT "maintenance_requests_rejectedByUserId_fkey" FOREIGN KEY ("rejectedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contractor_quotes" ADD CONSTRAINT "contractor_quotes_previousQuoteId_fkey" FOREIGN KEY ("previousQuoteId") REFERENCES "contractor_quotes"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quote_rounds" ADD CONSTRAINT "quote_rounds_comparisonNotesUpdatedByUserId_fkey" FOREIGN KEY ("comparisonNotesUpdatedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quote_rounds" ADD CONSTRAINT "quote_rounds_followUpOfRoundId_fkey" FOREIGN KEY ("followUpOfRoundId") REFERENCES "quote_rounds"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quote_clarification_messages" ADD CONSTRAINT "quote_clarification_messages_organisationId_fkey" FOREIGN KEY ("organisationId") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quote_clarification_messages" ADD CONSTRAINT "quote_clarification_messages_quoteRoundInvitationId_fkey" FOREIGN KEY ("quoteRoundInvitationId") REFERENCES "quote_round_invitations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quote_clarification_messages" ADD CONSTRAINT "quote_clarification_messages_senderUserId_fkey" FOREIGN KEY ("senderUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

