import type { ContractorQuote, MaintenanceCategory, PrismaClient } from '@prisma/client';
import { NotFoundError } from '../../errors/AppError.js';
import { ContractorEligibilityService } from '../contractors/compliance/eligibility.service.js';
import { MaintenanceService } from '../maintenance/maintenance.service.js';
import { QuoteRoundsService } from './quote-rounds.service.js';
import type { AiResource } from '../ai/ai.types.js';

/**
 * M5 — the structured-facts assembly shared by the `get_quote_comparison_
 * facts` conversational AI tool (ai/tools/tools.ts) and the structured
 * comparison service (quote-comparison-ai.service.ts), covering both the
 * RFQ-round and Direct Work procurement paths. Extracted out of tools.ts
 * (where it originally lived as a one-off, RFQ-round-only handler) so both
 * consumers read the exact same facts rather than two independently-
 * maintained assemblies that could silently drift apart.
 *
 * Deliberately never includes an extraction's AI-interpreted field VALUES
 * — those are not yet confirmed facts (see ContractorQuoteExtractedField's
 * own acceptedAt gate). A caller that needs human-ACCEPTED extracted
 * values for its own purpose (quote-comparison-ai.service.ts's AI input)
 * layers that in separately, on top of this shared base.
 */

export interface QuoteDocumentSummary {
  attachmentId: string;
  fileName: string;
  extractionId: string | null;
  extractionStatus: string | null;
}

export interface QuoteComparisonFactRow {
  contractorId: string;
  contractorName: string;
  quoteId: string;
  /** M5 §4 — the QuoteRoundInvitation this quote's existing M4 contractor
   * communication thread (clarification messages) is scoped to. Null for
   * a Direct Work quote, which has no invitation and therefore no
   * existing thread at all — a manager converting an AI-suggested
   * clarification question into a sent message can only do so for an
   * RFQ-round quote today; this is a documented M5/M8 limitation, not an
   * oversight (see the M5 completion report). */
  invitationId: string | null;
  status: string;
  source: string;
  amount: string | null;
  currencyCode: string;
  proposedStartAt: Date | null;
  estimatedDuration: string | null;
  inclusions: string | null;
  exclusions: string | null;
  warrantyInfo: string | null;
  submittedAt: Date | null;
  validUntil: Date | null;
  amountExclGst: string | null;
  gstAmount: string | null;
  eligible: boolean;
  blockingIssueReasons: string[];
  warningIssueReasons: string[];
  documents: QuoteDocumentSummary[];
}

export interface BudgetImpact {
  plannedAmount: string;
  actual: string;
  outstandingCommitments: string;
  available: string;
}

export type QuoteComparisonFacts =
  | {
      hasQuoteRound: false;
      procurementPath: 'DIRECT_WORK';
      quotes: QuoteComparisonFactRow[];
      budgetImpact: BudgetImpact | null;
      analysisNote?: string;
    }
  | {
      hasQuoteRound: true;
      procurementPath: 'REQUEST_QUOTES';
      roundStatus: string;
      scopeDescription: string;
      currencyCode: string;
      dueAt: Date | null;
      quotes: QuoteComparisonFactRow[];
      attachmentCount: number;
      budgetImpact: BudgetImpact | null;
      analysisNote: string;
    };

const ANALYSIS_NOTE =
  'Document content was not analysed — only structured quote fields, text fields, and each document’s extraction status are included. An extraction’s AI-interpreted field values are not included here until a human has confirmed them.';

async function getQuoteDocumentSummaries(prisma: PrismaClient, quoteIds: string[]) {
  const attachments = await prisma.contractorQuoteAttachment.findMany({
    where: { contractorQuoteId: { in: quoteIds }, status: 'ACTIVE' },
    select: {
      id: true,
      contractorQuoteId: true,
      fileName: true,
      extraction: { select: { id: true, status: true } },
    },
  });
  const byQuoteId = new Map<string, QuoteDocumentSummary[]>();
  for (const a of attachments) {
    const list = byQuoteId.get(a.contractorQuoteId) ?? [];
    list.push({
      attachmentId: a.id,
      fileName: a.fileName,
      extractionId: a.extraction?.id ?? null,
      extractionStatus: a.extraction?.status ?? null,
    });
    byQuoteId.set(a.contractorQuoteId, list);
  }
  return byQuoteId;
}

/**
 * M5 final-acceptance §6 — `POST /quotes/:id/revise` is reachable for an
 * RFQ-round quote exactly as for a Direct Work one (quotes.routes.ts has
 * no quoteRoundId restriction), but `QuoteRoundInvitation.quoteId` is a
 * fixed 1:1 FK set once at invitation creation (see its own doc comment)
 * and is never repointed by `reviseQuote` — only `WorkOrder.
 * selectedQuoteId` is. Left unresolved, `invitation.quote` would forever
 * show the superseded original after any revision, and the actual
 * current quote would never appear in a comparison at all. Walk the
 * revision chain (`ContractorQuote.previousQuoteId`, set up by
 * `reviseQuote` itself) forward to the current, non-superseded quote
 * before building facts.
 */
async function resolveCurrentQuote(
  prisma: PrismaClient,
  quote: ContractorQuote,
): Promise<ContractorQuote> {
  let current = quote;
  while (current.status === 'SUPERSEDED') {
    const next = await prisma.contractorQuote.findUnique({ where: { previousQuoteId: current.id } });
    if (!next) break;
    current = next;
  }
  return current;
}

/** M2 budget-impact readout — null when the request has no approved
 * budget line at all (never defaults to zero, matching
 * BudgetAvailabilityService's own "noApprovedBudget" shape). */
export async function getBudgetImpact(
  prisma: PrismaClient,
  organisationId: string,
  maintenanceRequestId: string,
): Promise<BudgetImpact | null> {
  const maintenanceService = new MaintenanceService(prisma);
  const availability = await maintenanceService.getBudgetAvailability(organisationId, maintenanceRequestId);
  if (!availability || 'noApprovedBudget' in availability) return null;
  return {
    plannedAmount: availability.plannedAmount.toString(),
    actual: availability.actual.toString(),
    outstandingCommitments: availability.outstandingCommitments.toString(),
    available: availability.available.toString(),
  };
}

export async function buildQuoteComparisonFacts(
  prisma: PrismaClient,
  organisationId: string,
  maintenanceRequestId: string,
): Promise<{ resources: AiResource[]; data: QuoteComparisonFacts }> {
  const service = new QuoteRoundsService(prisma);
  const round = await service.findByMaintenanceRequestId(organisationId, maintenanceRequestId);
  const budgetImpact = await getBudgetImpact(prisma, organisationId, maintenanceRequestId);

  if (!round) {
    const maintenanceRequest = await prisma.maintenanceRequest.findFirst({
      where: { id: maintenanceRequestId, organisationId },
      select: { category: true },
    });
    if (!maintenanceRequest) throw new NotFoundError('Maintenance request not found');

    // M5 final-acceptance §6 — a Direct Work quote that has been revised
    // (QuotesService.reviseQuote) is replaced by a brand-new
    // ContractorQuote row; the old one is marked SUPERSEDED and kept only
    // as an immutable historical record (its own doc comment). A
    // "current" comparison must only ever compare what a manager is
    // actually choosing between today — including a superseded row
    // alongside its own replacement would show the same contractor twice,
    // one of them with stale commercial terms, which is never a genuine
    // second option. There is no historical-comparison caller today (see
    // this function's own doc comment); if one is added later, it should
    // pass an explicit flag here rather than this function silently
    // deciding to fetch superseded rows on its own.
    const directQuotes = await prisma.contractorQuote.findMany({
      where: {
        organisationId,
        quoteRoundId: null,
        workOrder: { maintenanceRequestId },
        status: { not: 'SUPERSEDED' },
      },
      include: { contractor: true },
      orderBy: { createdAt: 'asc' },
    });

    if (directQuotes.length === 0) {
      return {
        resources: [],
        data: { hasQuoteRound: false, procurementPath: 'DIRECT_WORK', quotes: [], budgetImpact },
      };
    }

    const eligibility = new ContractorEligibilityService(prisma);
    const documentsByQuoteId = await getQuoteDocumentSummaries(prisma, directQuotes.map((q) => q.id));
    const resources: AiResource[] = [];
    const quotes = await Promise.all(
      directQuotes.map(async (quote): Promise<QuoteComparisonFactRow> => {
        const quoteEligibility = await eligibility.evaluate(
          organisationId,
          quote.contractorId,
          maintenanceRequest.category as MaintenanceCategory,
        );
        resources.push({
          type: 'CONTRACTOR_QUOTE',
          id: quote.id,
          publicReference: null,
          reference: `Quote from ${quote.contractor.companyName ?? quote.contractor.name}`,
          label: quote.contractor.companyName ?? quote.contractor.name,
        });
        resources.push({
          type: 'CONTRACTOR',
          id: quote.contractor.id,
          publicReference: null,
          reference: quote.contractor.companyName ?? quote.contractor.name,
          label: quote.contractor.companyName ?? quote.contractor.name,
        });
        return {
          contractorId: quote.contractor.id,
          contractorName: quote.contractor.companyName ?? quote.contractor.name,
          quoteId: quote.id,
          invitationId: null,
          status: quote.status,
          source: quote.source,
          amount: quote.amount ? quote.amount.toString() : null,
          currencyCode: quote.currencyCode,
          proposedStartAt: quote.proposedStartAt,
          estimatedDuration: quote.estimatedDuration,
          inclusions: quote.inclusions,
          exclusions: quote.exclusions,
          warrantyInfo: quote.warrantyInfo,
          submittedAt: quote.submittedAt,
          validUntil: quote.validUntil,
          amountExclGst: quote.amountExclGst ? quote.amountExclGst.toString() : null,
          gstAmount: quote.gstAmount ? quote.gstAmount.toString() : null,
          eligible: quoteEligibility.eligible,
          blockingIssueReasons: quoteEligibility.blockingIssues.map((i) => i.reason),
          warningIssueReasons: quoteEligibility.warnings.map((i) => i.reason),
          documents: documentsByQuoteId.get(quote.id) ?? [],
        };
      }),
    );

    return {
      resources,
      data: { hasQuoteRound: false, procurementPath: 'DIRECT_WORK', quotes, budgetImpact, analysisNote: ANALYSIS_NOTE },
    };
  }

  const resources: AiResource[] = [
    {
      type: 'QUOTE_ROUND',
      id: round.id,
      publicReference: round.publicReference,
      reference: `Quote Round — ${round.title}`,
      label: round.title,
    },
  ];

  const invitationsWithCurrentQuote = await Promise.all(
    round.invitations.map(async (inv) => ({ inv, quote: await resolveCurrentQuote(prisma, inv.quote) })),
  );
  const documentsByQuoteId = await getQuoteDocumentSummaries(
    prisma,
    invitationsWithCurrentQuote.map(({ quote }) => quote.id),
  );

  const quotes: QuoteComparisonFactRow[] = invitationsWithCurrentQuote.map(({ inv, quote }) => {
    resources.push({
      type: 'CONTRACTOR_QUOTE',
      id: quote.id,
      publicReference: null,
      reference: `Quote from ${inv.contractor.companyName ?? inv.contractor.name}`,
      label: inv.contractor.companyName ?? inv.contractor.name,
    });
    resources.push({
      type: 'CONTRACTOR',
      id: inv.contractor.id,
      publicReference: null,
      reference: inv.contractor.companyName ?? inv.contractor.name,
      label: inv.contractor.companyName ?? inv.contractor.name,
    });
    return {
      contractorId: inv.contractor.id,
      contractorName: inv.contractor.companyName ?? inv.contractor.name,
      quoteId: quote.id,
      invitationId: inv.id,
      status: quote.status,
      source: quote.source,
      amount: quote.amount ? quote.amount.toString() : null,
      currencyCode: quote.currencyCode,
      proposedStartAt: quote.proposedStartAt,
      estimatedDuration: quote.estimatedDuration,
      inclusions: quote.inclusions,
      exclusions: quote.exclusions,
      warrantyInfo: quote.warrantyInfo,
      submittedAt: quote.submittedAt,
      validUntil: quote.validUntil,
      amountExclGst: quote.amountExclGst ? quote.amountExclGst.toString() : null,
      gstAmount: quote.gstAmount ? quote.gstAmount.toString() : null,
      eligible: inv.eligibility.eligible,
      blockingIssueReasons: inv.eligibility.blockingIssues.map((i) => i.reason),
      warningIssueReasons: inv.eligibility.warnings.map((i) => i.reason),
      documents: documentsByQuoteId.get(quote.id) ?? [],
    };
  });

  return {
    resources,
    data: {
      hasQuoteRound: true,
      procurementPath: 'REQUEST_QUOTES',
      roundStatus: round.status,
      scopeDescription: round.scopeDescription,
      currencyCode: round.currencyCode,
      dueAt: round.dueAt,
      quotes,
      attachmentCount: round.attachments.length,
      budgetImpact,
      analysisNote: ANALYSIS_NOTE,
    },
  };
}
