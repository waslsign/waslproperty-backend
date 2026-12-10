import type { Prisma } from '@prisma/client';
import { recordActivity } from '../activity/activity.js';

/**
 * Phase 5 — Reconciliation & Financial Approval Checkpoint. Shared by
 * every financial-data mutator (FinancialsService, and every Accounts
 * Payable service) so that "a correction to previously-approved financial
 * data reopens the session" holds no matter which screen made the edit —
 * the standalone Financials/AP admin routes have no idea an
 * OnboardingSession exists, so this is the one narrow function each of
 * them calls, mirroring how `withPublicReference`/`recordActivity` are
 * already shared utilities imported across module boundaries, rather than
 * inverting the dependency (onboarding "listening" for financial writes —
 * this codebase has no event-bus precedent for that).
 *
 * A no-op once a property has actually gone live (Phase 6 activation
 * flips OnboardingSession past these two statuses for good), so every
 * ordinary post-activation operational write pays only the cost of one
 * indexed lookup that finds nothing — never a reason to skip adding this
 * call anywhere it's otherwise appropriate.
 */
export async function invalidateFinancialApprovalForProperty(
  tx: Prisma.TransactionClient,
  propertyId: string,
): Promise<void> {
  // Only a session that was actually approved (READY_TO_ACTIVATE) has
  // anything to invalidate — one still sitting at AWAITING_FINANCIAL_APPROVAL
  // was never approved in the first place, so a correction made while it's
  // there is a true no-op, never a spurious invalidatedAt stamp.
  const session = await tx.onboardingSession.findFirst({
    where: { propertyId, status: 'READY_TO_ACTIVATE' },
  });
  if (!session) return;

  await tx.onboardingSession.update({
    where: { id: session.id },
    data: {
      status: 'AWAITING_FINANCIAL_APPROVAL',
      financialApprovalApprovedByUserId: null,
      financialApprovalApprovedAt: null,
      financialApprovalInvalidatedAt: new Date(),
    },
  });

  await recordActivity(tx, {
    organisationId: session.organisationId,
    propertyId,
    eventType: 'ONBOARDING_FINANCIAL_APPROVAL_INVALIDATED',
    entityType: 'OnboardingSession',
    entityId: session.id,
    title: 'Financial approval invalidated — a correction was made to previously-approved financial data',
  });
}
