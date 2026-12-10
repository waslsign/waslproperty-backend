import type { PrismaClient } from '@prisma/client';
import { NotFoundError } from '../../errors/AppError.js';
import { FinancialsService } from '../financials/financials.service.js';
import { OnboardingExtractionReviewService } from './onboarding-extraction-review.service.js';

/**
 * Phase 7 — SP98390 acceptance reporting. Composes existing checks rather
 * than building a new engine (per the onboarding backlog's Phase 7 entry):
 * financial-setup readiness (FinancialsService.getReconciliation) and
 * cross-document field conflicts (OnboardingExtractionReviewService.
 * getReconciliation) are both reused verbatim. The only genuinely new
 * checks here are narrow ones nothing existing covers — ownership
 * provisionality and which of the 14 expected document categories this
 * session actually has at least one document in. Two of Phase 0's §14
 * acceptance criteria (rescinded-motion legal status, accrued-interest
 * exclusion from recognised assets) are reported as human-verified
 * checklist items, never asserted automatically — the source data for
 * "which motion was rescinded" isn't itself a structured fact today, and
 * faking an automated check for it would be worse than being explicit that
 * it still needs a human.
 */

const ALL_DOCUMENT_CATEGORIES = [
  'REGISTERED_STRATA_PLAN',
  'LOT_ENTITLEMENT_SCHEDULE',
  'STRATA_ROLL_OR_LOT_ROLL',
  'NON_FINANCIAL_INTAKE_FORM',
  'FINANCIAL_INTAKE_FORM',
  'BALANCE_SHEET',
  'INCOME_AND_EXPENDITURE_STATEMENT',
  'FUND_BALANCE_STATEMENT',
  'CASH_MANAGEMENT_REPORT',
  'APPROVED_BUDGET_OR_LEVY_SCHEDULE',
  'LEVY_AND_ARREARS_REPORT',
  'CREDITORS_AND_AGED_PAYABLES',
  'BANK_STATEMENT_OR_RECONCILIATION',
  'TRIAL_BALANCE_OR_GENERAL_LEDGER',
] as const;

export interface OnboardingAcceptanceReport {
  sessionId: string;
  sessionStatus: string;
  documentCoverage: {
    categoriesPresent: string[];
    categoriesMissing: string[];
  };
  extractionDiscrepancies: Awaited<ReturnType<OnboardingExtractionReviewService['getReconciliation']>> | null;
  financialReconciliation: Awaited<ReturnType<FinancialsService['getReconciliation']>> | null;
  ownership: {
    jointLotsWithUnverifiedSplit: string[];
  };
  humanVerificationChecklist: { item: string; note: string }[];
}

export class OnboardingAcceptanceReportService {
  private readonly extractionReview: OnboardingExtractionReviewService;
  private readonly financials: FinancialsService;

  constructor(private readonly prisma: PrismaClient) {
    this.extractionReview = new OnboardingExtractionReviewService(prisma);
    this.financials = new FinancialsService(prisma);
  }

  async build(organisationId: string, sessionId: string): Promise<OnboardingAcceptanceReport> {
    const session = await this.prisma.onboardingSession.findFirst({ where: { id: sessionId, organisationId } });
    if (!session) throw new NotFoundError('Onboarding session not found');

    const documents = await this.prisma.onboardingDocument.findMany({
      where: { onboardingSessionId: sessionId },
      select: { category: true },
    });
    const categoriesPresent = [...new Set(documents.map((d) => d.category).filter((c) => c !== 'UNCLASSIFIED'))];
    const categoriesMissing = ALL_DOCUMENT_CATEGORIES.filter((c) => !categoriesPresent.includes(c));

    const extractionDiscrepancies = await this.extractionReview.getReconciliation(organisationId, sessionId);

    let financialReconciliation: OnboardingAcceptanceReport['financialReconciliation'] = null;
    let jointLotsWithUnverifiedSplit: string[] = [];
    if (session.propertyId) {
      financialReconciliation = await this.financials.getReconciliation(organisationId, session.propertyId);

      const memberships = await this.prisma.propertyMembership.findMany({
        where: { organisationId, propertyId: session.propertyId, role: 'OWNER', status: 'ACTIVE', spaceId: { not: null } },
        select: { spaceId: true, ownershipSharePercent: true },
      });
      const bySpace = new Map<string, typeof memberships>();
      for (const m of memberships) {
        const list = bySpace.get(m.spaceId as string) ?? [];
        list.push(m);
        bySpace.set(m.spaceId as string, list);
      }
      jointLotsWithUnverifiedSplit = [...bySpace.entries()]
        .filter(([, owners]) => owners.length > 1 && owners.some((o) => o.ownershipSharePercent === null))
        .map(([spaceId]) => spaceId);
    }

    return {
      sessionId: session.id,
      sessionStatus: session.status,
      documentCoverage: { categoriesPresent, categoriesMissing },
      extractionDiscrepancies,
      financialReconciliation,
      ownership: { jointLotsWithUnverifiedSplit },
      humanVerificationChecklist: [
        {
          item: 'Rescinded special-levy motions reflected with their correct legal status',
          note: 'Not automatable from extracted data alone — confirm manually against the governance-history document.',
        },
        {
          item: 'Accrued arrears interest excluded from recognised balance-sheet assets',
          note: 'LotOpeningPosition.amountOwing never carries interest by construction — confirm no separate interest figure was folded in during manual entry.',
        },
      ],
    };
  }
}
