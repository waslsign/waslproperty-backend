import type { PrismaClient } from '@prisma/client';
import { CommitteeApprovalRequestService } from '../committee/committee-approval-request.service.js';

/**
 * Shared by QuoteRoundsService (M4 follow-up — attachment replace/remove)
 * and quote-extraction.service.ts (M5 — promoting an extracted/corrected
 * field onto the live quote): a material change on a quote must re-raise
 * the M3 committee-approval invalidation mechanism exactly like
 * QuotesService.reviseQuote does for a commercial-term change — but only
 * when this quote is the one actually governing a currently PENDING,
 * quote-subject (never variation-subject) request for its maintenance
 * request. Extracted into its own module (rather than staying a private
 * method on QuoteRoundsService) so a second caller outside that service
 * never has to duplicate this exact lookup/guard.
 */
export async function invalidatePendingApprovalIfGoverning(
  prisma: PrismaClient,
  organisationId: string,
  actorUserId: string,
  quote: { id: string; workOrder: { maintenanceRequestId: string | null } | null },
): Promise<void> {
  const maintenanceRequestId = quote.workOrder?.maintenanceRequestId;
  if (!maintenanceRequestId) return;

  const pendingRequest = await prisma.committeeApprovalRequest.findFirst({
    where: {
      maintenanceRequestId,
      status: 'PENDING',
      submissionPack: { variationId: null, selectedQuoteId: quote.id },
    },
    include: { submissionPack: { select: { scopeDescription: true, managerNotes: true } } },
  });
  if (!pendingRequest) return;

  // Constructed on demand, not injected — see QuotesService.reviseQuote's
  // identical comment for why (avoids an infinite construction cycle
  // through CommitteeDecisionService, which itself constructs a
  // QuotesService).
  const committeeApprovalRequests = new CommitteeApprovalRequestService(prisma);
  await committeeApprovalRequests.createRequest(organisationId, actorUserId, maintenanceRequestId, {
    scopeDescription: pendingRequest.submissionPack.scopeDescription,
    managerNotes: pendingRequest.submissionPack.managerNotes,
  });
}
