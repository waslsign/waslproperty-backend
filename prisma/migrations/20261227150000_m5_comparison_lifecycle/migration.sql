-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "QuoteComparisonSummaryStatus" ADD VALUE 'REVIEWED';
ALTER TYPE "QuoteComparisonSummaryStatus" ADD VALUE 'STALE';

-- AlterTable
ALTER TABLE "committee_submission_packs" ADD COLUMN     "comparisonSummarySnapshot" JSONB;

-- AlterTable
ALTER TABLE "quote_comparison_summaries" ADD COLUMN     "deterministicFindings" JSONB NOT NULL,
ADD COLUMN     "reviewedAt" TIMESTAMP(3),
ADD COLUMN     "reviewedByUserId" TEXT,
ADD COLUMN     "sourceExtractionSnapshot" JSONB NOT NULL,
ADD COLUMN     "sourceQuoteSnapshot" JSONB NOT NULL,
ADD COLUMN     "staleAt" TIMESTAMP(3),
ADD COLUMN     "supersededByComparisonId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "quote_comparison_summaries_supersededByComparisonId_key" ON "quote_comparison_summaries"("supersededByComparisonId");

-- AddForeignKey
ALTER TABLE "quote_comparison_summaries" ADD CONSTRAINT "quote_comparison_summaries_reviewedByUserId_fkey" FOREIGN KEY ("reviewedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quote_comparison_summaries" ADD CONSTRAINT "quote_comparison_summaries_supersededByComparisonId_fkey" FOREIGN KEY ("supersededByComparisonId") REFERENCES "quote_comparison_summaries"("id") ON DELETE SET NULL ON UPDATE CASCADE;

