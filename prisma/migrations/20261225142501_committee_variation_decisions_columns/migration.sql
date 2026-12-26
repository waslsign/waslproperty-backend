-- AlterTable
ALTER TABLE "committee_decisions" ADD COLUMN     "approvedVariationId" TEXT;

-- AlterTable
ALTER TABLE "committee_submission_packs" ADD COLUMN     "variationId" TEXT,
ADD COLUMN     "variationSnapshot" JSONB;

-- CreateIndex
CREATE INDEX "committee_decisions_requestId_approvedVariationId_idx" ON "committee_decisions"("requestId", "approvedVariationId");

-- CreateIndex
CREATE INDEX "committee_submission_packs_variationId_idx" ON "committee_submission_packs"("variationId");

-- AddForeignKey
ALTER TABLE "committee_submission_packs" ADD CONSTRAINT "committee_submission_packs_variationId_fkey" FOREIGN KEY ("variationId") REFERENCES "work_order_variations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "committee_decisions" ADD CONSTRAINT "committee_decisions_approvedVariationId_fkey" FOREIGN KEY ("approvedVariationId") REFERENCES "work_order_variations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- CheckConstraint: a decision's target must match its own decisionType,
-- and a decision can never name both a quote and a variation — enforced
-- at the DB (mirroring sessions_type_organisation_consistency's own
-- precedent), not just in committee-decision.service.ts, so a future code
-- path can never insert a row that claims to approve a quotation and a
-- variation at once, or whose target disagrees with its decisionType.
ALTER TABLE "committee_decisions" ADD CONSTRAINT "committee_decisions_target_consistency" CHECK (
    ("decisionType" = 'APPROVE_QUOTE' AND "approvedQuoteId" IS NOT NULL AND "approvedVariationId" IS NULL)
    OR
    ("decisionType" = 'APPROVE_VARIATION' AND "approvedVariationId" IS NOT NULL AND "approvedQuoteId" IS NULL)
    OR
    ("decisionType" IN ('REJECT_ALL_QUOTES', 'REJECT_JOB', 'REJECT_VARIATION', 'ABSTAIN') AND "approvedQuoteId" IS NULL AND "approvedVariationId" IS NULL)
);
