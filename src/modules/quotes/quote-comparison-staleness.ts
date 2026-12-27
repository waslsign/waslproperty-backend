import type { Prisma, PrismaClient } from '@prisma/client';

/**
 * M5 §2 — "material changes to underlying quotations or governing
 * documents must mark affected comparisons as stale." Deliberately a
 * blunt, unconditional invalidation (same shape as
 * quote-approval-invalidation.ts's own trigger) rather than a fine-grained
 * diff: any quote revision, attachment replace/remove, new extraction
 * result, or field correction/acceptance on this maintenance request
 * presumptively invalidates whatever comparison currently exists for it.
 * A FINALISED comparison (already frozen into a committee submission
 * pack's own snapshot) is left alone — it is historical record of what a
 * committee actually reviewed, never silently rewritten after the fact;
 * the pack's own evidence is unaffected either way since it reads its own
 * frozen comparisonSummarySnapshot, never this live row.
 *
 * Its own leaf module (no dependency on quote-rounds.service.ts, quotes.
 * service.ts, quote-extraction.service.ts, or quote-comparison-ai.
 * service.ts) so every one of those can call it without a circular import.
 */
export async function markComparisonsStaleForMaintenanceRequest(
  prisma: PrismaClient | Prisma.TransactionClient,
  maintenanceRequestId: string,
): Promise<void> {
  await prisma.quoteComparisonSummary.updateMany({
    where: {
      maintenanceRequestId,
      status: { in: ['DRAFT', 'REVIEWED'] },
    },
    data: { status: 'STALE', staleAt: new Date() },
  });
}

/** Resolves the maintenance request a quote's work order belongs to, for
 * call sites (extraction correction/acceptance, attachment changes) that
 * only have a quoteId/attachmentId on hand. Returns null for a quote with
 * no work order yet (an RFQ-round invitation before award) — nothing to
 * mark stale in that case, since no comparison can exist without a
 * maintenance request. */
export async function resolveMaintenanceRequestIdForQuote(
  prisma: PrismaClient | Prisma.TransactionClient,
  quoteId: string,
): Promise<string | null> {
  const quote = await prisma.contractorQuote.findFirst({
    where: { id: quoteId },
    select: { workOrder: { select: { maintenanceRequestId: true } } },
  });
  return quote?.workOrder?.maintenanceRequestId ?? null;
}
