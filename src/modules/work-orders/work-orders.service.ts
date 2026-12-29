import { Prisma, type PrismaClient, type WorkOrderStatus } from '@prisma/client';
import { recordActivity } from '../activity/activity.js';
import { ConflictError, ForbiddenError, GovernanceErrorCode, NotFoundError, ValidationError } from '../../errors/AppError.js';
import type { PaginatedResult } from '../../lib/pagination.js';
import { withPublicReference } from '../../lib/public-reference.js';
import { deleteObjectBestEffort, presignGet } from '../../lib/s3.js';
import type { WorkOrderIssuanceDocumentInput } from '../../lib/workOrderIssuanceDocument.js';
import { env } from '../../config/env.js';
import {
  generateWorkOrderDocumentAccessToken,
  hashWorkOrderDocumentAccessToken,
  workOrderDocumentAccessTokenExpiresAt,
  WORK_ORDER_DOCUMENT_TOKEN_TTL_DAYS,
} from '../../lib/tokens.js';
import { enqueueJob, type JobHandlerEntry } from '../onboarding/processing/job-runner.js';
import { notifyOrgStaff } from '../notifications/notifications.js';
import { normaliseIssuanceSnapshot, renderAndStoreIssuanceDocument } from './issuance-document-storage.js';
import { emailService, isEmailSendSuppressed } from '../../lib/email.js';
import { logger } from '../../lib/logger.js';
import { isDevLinkCaptureEnabled } from '../../lib/devSafety.js';
import { ContractorsService } from '../contractors/contractors.service.js';
import { ContractorEligibilityService } from '../contractors/compliance/eligibility.service.js';
import { AuthorizationService } from '../authorization/authorization.service.js';
import type { AuthContext } from '../../middlewares/auth.middleware.js';
import { notifyUser } from '../notifications/notifications.js';
import { canReleaseWorkOrder, deriveWorkflowResult } from '../quotes/workflow-result.js';
import { ApprovalPolicyService } from '../approval-policy/approval-policy.service.js';
import { BudgetAvailabilityService } from '../financials/budget-availability.service.js';
import { PurchaseCommitmentService, type OverBudgetHook } from '../financials/purchase-commitment.service.js';
import { basisAuthorisedTotal, WorkOrderVariationsService } from './work-order-variations.service.js';
import { assessIssuanceFinancialAllocation, type IssuanceFinancialAllocation } from './issuance-financial-allocation.js';
import { revokeWorkOrderSubmissionTokens } from './work-order-submission-links.service.js';
import { assertRequestOpenForWork } from '../maintenance/request-workability.js';
import type {
  AcknowledgeWorkOrderInput,
  AssignContractorInput,
  CancelWorkOrderInput,
  ObligationAssessmentInput,
  CreateWorkOrderInput,
  IssueWorkOrderInput,
  UpdateCostInput,
  UpdateWorkOrderStatusInput,
  WorkOrderQuery,
} from './work-orders.schemas.js';

const workOrderInclude = {
  property: { select: { id: true, publicReference: true, name: true, code: true } },
  space: { select: { id: true, publicReference: true, name: true, code: true } },
  // M2 — financialFundId/financialBudgetLineId/estimatedExpenditure carry
  // forward from the originating MaintenanceRequest's own allocation
  // (client's M2 §2 decision: allocation lives at job level, a Work Order
  // reads it rather than duplicating columns). Stripped for a viewer
  // without financials.view by stripFinancialAllocation below — the same
  // independence maintenance.service.ts already applies to the request
  // itself.
  maintenanceRequest: {
    select: {
      id: true,
      publicReference: true,
      title: true,
      category: true,
      financialFundId: true,
      financialBudgetLineId: true,
      estimatedExpenditure: true,
    },
  },
  contractor: { select: { id: true, name: true, companyName: true, status: true, email: true } },
  createdBy: { select: { id: true, firstName: true, lastName: true } },
  quotes: {
    orderBy: { createdAt: 'desc' },
    include: { contractor: { select: { id: true, name: true, companyName: true, email: true } } },
  },
  // Set only for a Work Order authorised via the M11 RFQ award flow — see
  // WorkOrder.selectedQuoteId's own doc comment. Null for legacy/Direct
  // Work, where the frontend falls back to `quotes[0]` exactly as before.
  selectedQuote: {
    include: { contractor: { select: { id: true, name: true, companyName: true, email: true } } },
  },
  quoteRound: { select: { id: true, publicReference: true, title: true, dueAt: true } },
} satisfies Prisma.WorkOrderInclude;

/** Same shape as MaintenanceService's transition table — see that file's comment. */
/**
 * M6 — ISSUED sits between READY (approval complete, ready for formal
 * issuance) and SCHEDULED (work execution) — see the M6 architecture
 * design doc §3 for why issuance is its own status rather than reusing
 * READY. READY->SCHEDULED is still listed directly, alongside
 * READY->ISSUED: a work order with no contractor assigned at all (a
 * genuinely free/in-house job — see this table's pre-M6 shape, unchanged
 * for that case) has no one to formally issue anything to, so it keeps
 * moving straight to SCHEDULED exactly as before M6. A work order that
 * DOES have a contractor must go through issuance first — see
 * updateStatus's own additional guard just below this table, which is
 * what actually enforces that distinction (this table alone can't,
 * since it has no access to the work order's own data). The READY->ISSUED
 * edge itself is reachable ONLY through issueWorkOrder's own dedicated
 * authorisation/commitment path, never through this table/the plain
 * status endpoint — see updateStatus's ISSUED guard below.
 */
/** M7 (design §13.4) — statuses from which the authorised amount is frozen. */
const POST_ISSUANCE_STATUSES = new Set<WorkOrderStatus>(['ISSUED', 'SCHEDULED', 'IN_PROGRESS', 'COMPLETED']);

const VALID_TRANSITIONS: Record<WorkOrderStatus, WorkOrderStatus[]> = {
  DRAFT: ['READY', 'CANCELLED'],
  READY: ['ISSUED', 'SCHEDULED', 'CANCELLED'],
  // M7 (design §3.1) — ISSUED/SCHEDULED → COMPLETED exist because a
  // contractor can finish without anyone pressing "In progress"; every
  // → COMPLETED edge is reachable ONLY through completion acceptance
  // (WorkOrderCompletionService.accept), never the generic PATCH /status.
  ISSUED: ['SCHEDULED', 'COMPLETED', 'CANCELLED'],
  SCHEDULED: ['IN_PROGRESS', 'COMPLETED', 'CANCELLED'],
  IN_PROGRESS: ['COMPLETED', 'CANCELLED'],
  COMPLETED: [],
  CANCELLED: [],
};

/**
 * The only work-order information a resident is ever allowed to see —
 * plain operational progress, never a status name, cost, or contractor.
 * CANCELLED deliberately maps to null: a resident sees the underlying
 * maintenance request's own status in that case, not an internal decision.
 */
export const residentWorkOrderStatusLabel: Record<WorkOrderStatus, string | null> = {
  DRAFT: 'Being reviewed',
  READY: 'Work being arranged',
  ISSUED: 'Work being arranged',
  SCHEDULED: 'Scheduled',
  IN_PROGRESS: 'In progress',
  COMPLETED: 'Completed',
  CANCELLED: null,
};

/** M2 — a WorkOrder's nested maintenanceRequest.financial* fields are never
 * visible to a caller without financials.view on this property, independent
 * of whatever grants them work_orders.view (client's M2 §8). */
function stripFinancialAllocation<
  T extends { maintenanceRequest: { financialFundId: string | null; financialBudgetLineId: string | null; estimatedExpenditure: unknown } | null },
>(workOrder: T): T {
  if (!workOrder.maintenanceRequest) return workOrder;
  return {
    ...workOrder,
    maintenanceRequest: {
      ...workOrder.maintenanceRequest,
      financialFundId: null,
      financialBudgetLineId: null,
      estimatedExpenditure: null,
    },
  };
}

/**
 * M7 (design §18.3) — operational notes (cancellation reason, the
 * acknowledgement method) are internal; stripped for a caller without
 * work_orders.manage on the property (committee members, lot owners and
 * other work_orders.view-only holders). Same helper pattern as
 * stripFinancialAllocation. The M7 completion notes (submission notes and
 * reviewNotes, acceptance notes, requirement-exception reasons, evidence
 * rejectionReason) are not part of the work order payload; they are
 * stripped by the same rule in WorkOrderCompletionService.getCompletion
 * (submissionView / attachmentView, includeOperationalNotes).
 */
export function stripOperationalNotes<T extends { cancellationReason: string | null; acknowledgedMethod: string | null }>(
  workOrder: T,
): T {
  return { ...workOrder, cancellationReason: null, acknowledgedMethod: null };
}

/** Document content a caller may supply — everything in the issuance body
 * except the confirmation flag and the override reason (which feeds the
 * commitment, not the document). */
type IssuanceDocumentContentInput = Partial<Omit<IssueWorkOrderInput, 'siteDetailsConfirmed' | 'overrideReason'>>;

/** M6 final remediation (design doc §20.1) — where a suggested site detail
 * came from. MAINTENANCE_REQUEST = the request's own staff-entered,
 * purpose-built site fields (never the resident reporter's personal
 * contact details); PROPERTY_DEFAULT = Property.defaultSite*; NONE = empty. */
export type SiteDetailSource = 'MAINTENANCE_REQUEST' | 'PROPERTY_DEFAULT' | 'NONE';
export interface SiteDetailSuggestion {
  value: string | null;
  source: SiteDetailSource;
}

function suggestSiteDetail(requestValue: string | null | undefined, propertyDefault: string | null | undefined): SiteDetailSuggestion {
  if (requestValue) return { value: requestValue, source: 'MAINTENANCE_REQUEST' };
  if (propertyDefault) return { value: propertyDefault, source: 'PROPERTY_DEFAULT' };
  return { value: null, source: 'NONE' };
}

/** The public shape of the preview's financialAllocation block. */
function allocationView(allocation: IssuanceFinancialAllocation) {
  return {
    financiallyManaged: allocation.financiallyManaged,
    applicable: allocation.applicable,
    reason: allocation.reason,
    complete: allocation.complete,
    missing: allocation.missing,
    budgetLineRequired: allocation.budgetLineRequired,
    // M7 (ADR-035 §4, design §13.4)
    gstRegistrationStatus: allocation.gstRegistrationStatus,
    valuationBasis: allocation.valuationBasis,
    warnings: allocation.warnings,
  };
}

/** M7 (design §23.2) — the frozen committee pack fields the over-budget
 * relevance rule reads. */
interface CommitteePackRelevanceInput {
  quotesSnapshot: Prisma.JsonValue;
  financialAllocationSnapshot: Prisma.JsonValue;
  budgetAvailabilitySnapshot: Prisma.JsonValue;
}

/**
 * M7 (design §23.2) — an APPROVED committee request counts as approval of
 * the CURRENT over-budget position only when the committee approved these
 * exact quote terms, on the same budget line, against a real budget
 * availability, and knowingly accepted a shortfall at least as large as
 * the current one. Returns the two shortfalls for the refusal details.
 */
export function assessCommitteeOverBudgetRelevance(
  pack: CommitteePackRelevanceInput,
  params: {
    governingQuoteId: string;
    governingQuoteAmount: Prisma.Decimal | null;
    /** The governing quote's amount on the commitment's valuation basis. */
    packQuoteBasis: Prisma.Decimal | null;
    commitmentBudgetLineId: string | null;
    authorisedBasisTotal: Prisma.Decimal;
    availableNow: Prisma.Decimal;
  },
): { relevant: boolean; packShortfall: Prisma.Decimal | null; currentShortfall: Prisma.Decimal } {
  const currentShortfall = params.authorisedBasisTotal.minus(params.availableNow);
  const quotes = Array.isArray(pack.quotesSnapshot) ? (pack.quotesSnapshot as Array<Record<string, unknown>>) : [];
  const snapshotQuote = quotes.find((q) => q && q.quoteId === params.governingQuoteId);
  const snapshotAmount = typeof snapshotQuote?.amount === 'string' ? snapshotQuote.amount : null;
  const sameTerms =
    snapshotAmount != null &&
    params.governingQuoteAmount != null &&
    new Prisma.Decimal(snapshotAmount).equals(params.governingQuoteAmount);
  const allocation = (pack.financialAllocationSnapshot ?? {}) as Record<string, unknown>;
  const sameLine =
    params.commitmentBudgetLineId != null && allocation.financialBudgetLineId === params.commitmentBudgetLineId;
  const availability = (pack.budgetAvailabilitySnapshot ?? {}) as Record<string, unknown>;
  const realAvailability =
    !('noApprovedBudget' in availability) &&
    !('noBudgetLineAllocated' in availability) &&
    typeof availability.available === 'string';
  if (!sameTerms || !sameLine || !realAvailability || params.packQuoteBasis == null) {
    return { relevant: false, packShortfall: null, currentShortfall };
  }
  const rawPackShortfall = params.packQuoteBasis.minus(new Prisma.Decimal(availability.available as string));
  const packShortfall = rawPackShortfall.greaterThan(0) ? rawPackShortfall : new Prisma.Decimal(0);
  return { relevant: currentShortfall.lessThanOrEqualTo(packShortfall), packShortfall, currentShortfall };
}

function money(value: Prisma.Decimal): string {
  return value.toFixed(2);
}

function formatStatusLabel(status: string): string {
  return status
    .toLowerCase()
    .split('_')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

/** §20.4 — attempts per generation job before the version is marked FAILED. */
export const WORK_ORDER_DOCUMENT_GENERATION_MAX_ATTEMPTS = 3;

/** §20.8 — the externally meaningful state of a contractor access link. */
function accessTokenStateView(token: {
  id: string;
  expiresAt: Date;
  revokedAt: Date | null;
  revokedReason: string | null;
  lastAccessedAt: Date | null;
  accessCount: number;
}) {
  const state = token.revokedAt ? 'REVOKED' : token.expiresAt.getTime() < Date.now() ? 'EXPIRED' : 'ACTIVE';
  return {
    id: token.id,
    state: state as 'ACTIVE' | 'REVOKED' | 'EXPIRED',
    expiresAt: token.expiresAt,
    revokedAt: token.revokedAt,
    revokedReason: token.revokedReason,
    lastAccessedAt: token.lastAccessedAt,
    accessCount: token.accessCount,
  };
}

/** §20.8 — revokes every still-active contractor access link of a work
 * order (or one, by id). Used inside cancelWorkOrder's and
 * assignContractor's transactions and by the staff revoke endpoint. */
export async function revokeWorkOrderDocumentAccessTokens(
  tx: Prisma.TransactionClient,
  workOrderId: string,
  reason: 'CANCELLED' | 'CONTRACTOR_CHANGED' | 'STAFF_REVOKED',
  revokedByUserId: string | null,
  tokenId?: string,
): Promise<number> {
  const result = await tx.workOrderDocumentAccessToken.updateMany({
    where: { workOrderId, revokedAt: null, ...(tokenId ? { id: tokenId } : {}) },
    data: { revokedAt: new Date(), revokedReason: reason, revokedByUserId },
  });
  return result.count;
}

/** §20.4 — registered with the existing ProcessingJob runner
 * (onboarding-job-scheduler.ts), exactly like the quote-extraction handler. */
export function createWorkOrderDocumentGenerationJobHandler(prisma: PrismaClient): JobHandlerEntry {
  const service = new WorkOrdersService(prisma);
  const documentIdOf = (payload: Prisma.JsonValue) => (payload as { documentId?: string } | null)?.documentId ?? '';
  return {
    run: async (payload) => (await service.runDocumentGeneration(documentIdOf(payload))) as unknown as Prisma.InputJsonValue,
    onFinalFailure: async (payload, lastError) => service.onDocumentGenerationFinalFailure(documentIdOf(payload), lastError),
  };
}

export class WorkOrdersService {
  private readonly contractorsService: ContractorsService;
  private readonly authz: AuthorizationService;
  private readonly eligibility: ContractorEligibilityService;
  private readonly approvalPolicy: ApprovalPolicyService;
  private readonly budgetAvailability: BudgetAvailabilityService;
  private readonly purchaseCommitments: PurchaseCommitmentService;
  private readonly variations: WorkOrderVariationsService;

  constructor(private readonly prisma: PrismaClient) {
    this.contractorsService = new ContractorsService(prisma);
    this.authz = new AuthorizationService(prisma);
    this.eligibility = new ContractorEligibilityService(prisma);
    this.approvalPolicy = new ApprovalPolicyService(prisma);
    this.budgetAvailability = new BudgetAvailabilityService(prisma);
    this.purchaseCommitments = new PurchaseCommitmentService(prisma);
    this.variations = new WorkOrderVariationsService(prisma);
  }

  private async getOwned(organisationId: string, workOrderId: string) {
    const workOrder = await this.prisma.workOrder.findFirst({
      where: { id: workOrderId, organisationId },
      include: workOrderInclude,
    });
    if (!workOrder) {
      throw new NotFoundError('Work order not found');
    }
    return workOrder;
  }

  /**
   * The quote that currently governs whether this work order may leave
   * DRAFT — the most recent quote that hasn't been rejected/expired. A work
   * order with no such quote (or one still on NONE) has nothing to wait for.
   */
  private governingQuote(
    workOrder: Prisma.WorkOrderGetPayload<{ include: typeof workOrderInclude }>,
  ) {
    return workOrder.quotes.find((q) => q.status !== 'REJECTED' && q.status !== 'EXPIRED') ?? null;
  }

  /**
   * The full Approval & Acceptance completion gate — originally
   * updateStatus's own READY-transition check, extracted (design doc §4)
   * so issueWorkOrder can re-run the IDENTICAL check independently at
   * issuance time rather than trusting that status === READY still means
   * what it meant when it was set. This matters because nothing currently
   * reverts a work order's status when its governing quote is revised
   * after reaching READY (reviseQuote only supersedes/relinks the quote —
   * see its own doc comment), so a READY work order can end up with a
   * governing quote whose workflow is no longer complete (a fresh
   * revision always starts workflowMode/approvalStatus/signatureStatus
   * from scratch). Returns the governing quote on success, since every
   * caller needs it again immediately afterwards.
   */
  private async assertApprovalAndAcceptanceComplete(
    workOrder: Prisma.WorkOrderGetPayload<{ include: typeof workOrderInclude }>,
  ) {
    const governingQuote = this.governingQuote(workOrder);
    // M3 — cost has been entered (so there IS a commercial commitment)
    // but no quote exists to govern it: either a contractor was never
    // assigned (maybeCreateDirectWorkQuote only fires once both cost and
    // contractor are known — see that method's own doc comment), or
    // every quote this work order ever had has since been
    // REJECTED/EXPIRED. Without this check, a priced-but-unassigned
    // Direct Work order would still read as "nothing to wait for"
    // (deriveWorkflowResult's NOT_REQUIRED case) and release with zero
    // approval gate — the exact bypass this milestone closes. A
    // genuinely free (no cost at all) Direct Work order is unaffected
    // and keeps releasing immediately, unchanged from before M3.
    if (!governingQuote && workOrder.estimatedCost !== null && Number(workOrder.estimatedCost) > 0) {
      throw new ConflictError(
        'Cannot release this work order: a cost has been entered but no contractor is assigned yet',
      );
    }
    // A governing quote with no workflowMode yet means a decision is
    // still outstanding, never "nothing to wait for" — that's distinct
    // from there being no governing quote at all (deriveWorkflowResult's
    // NOT_REQUIRED case, which stays a legitimate way to release a work
    // order that never needed a quote). Without this check, an
    // unconfigured or currency-mismatched Approval & Acceptance policy
    // would silently be indistinguishable from "no approval required" —
    // exactly the accidental bypass the M12 Approval Policy milestone
    // exists to prevent.
    if (governingQuote && !governingQuote.workflowMode) {
      throw new ConflictError(
        'Cannot release this work order: choose an Approval & Acceptance workflow for its quote first',
      );
    }
    const result = deriveWorkflowResult(
      governingQuote?.workflowMode ?? null,
      governingQuote?.approvalStatus ?? null,
      governingQuote?.signatureStatus ?? null,
    );
    if (!canReleaseWorkOrder(result)) {
      throw new ConflictError(
        `Cannot release this work order: its quote's workflow is ${result.toLowerCase().replace('_', ' ')}`,
      );
    }

    // M3 — a dedicated committee gate, independent of the workflowMode
    // check above: an over-budget-triggered committee requirement can
    // apply even when workflowMode itself is NONE/already satisfied (see
    // ApprovalPolicyService.resolveWithPolicyContext's
    // overBudgetTriggeredCommittee, which is an unconditional OR on top
    // of the amount-band outcome). At most one non-SUPERSEDED committee
    // request ever exists PER SUBJECT LINEAGE (the original quote, or
    // each work order variation) — a new submission only ever supersedes
    // the prior PENDING one within its own lineage (see
    // CommitteeApprovalRequestService.createRequest/
    // createVariationRequest's identical, separately-scoped supersede
    // logic). Once M3 chokepoint #3 (variations) is wired, more than one
    // non-SUPERSEDED request can genuinely coexist for one
    // maintenanceRequestId — e.g. an already-APPROVED original quote
    // request alongside a still-PENDING variation request — so every one
    // of them is checked here, not just whichever the query happens to
    // return first.
    if (workOrder.maintenanceRequest) {
      const committeeRequests = await this.prisma.committeeApprovalRequest.findMany({
        where: { maintenanceRequestId: workOrder.maintenanceRequest.id, status: { not: 'SUPERSEDED' } },
        include: { submissionPack: { select: { selectedQuoteId: true, variationId: true } } },
      });
      for (const committeeRequest of committeeRequests) {
        const isExpired =
          committeeRequest.status === 'PENDING' &&
          committeeRequest.expiresAt !== null &&
          committeeRequest.expiresAt.getTime() < Date.now();
        if (committeeRequest.status === 'PENDING' || isExpired) {
          throw new ConflictError(
            `Cannot release this work order: committee approval is ${isExpired ? 'expired' : 'pending'}`,
          );
        }
        if (committeeRequest.status === 'REJECTED') {
          throw new ConflictError('Cannot release this work order: the committee rejected this request');
        }
      }

      // M5 — security fix: the loop above only ever blocks on a request
      // that actually EXISTS. If the governing quote's own frozen
      // approvalPolicySnapshot says committee approval is required but no
      // CommitteeApprovalRequest row was ever created for it at all (e.g.
      // a workflow mode that never routes through committee submission),
      // the loop is a silent no-op and release would otherwise proceed
      // with no committee gate ever having been enforced. Scoped to
      // `submissionPack.variationId === null` (the quote-subject lineage,
      // never a variation's) and to THIS governing quote specifically —
      // an APPROVED request belonging to a quote this one has since
      // superseded via reviseQuote() must never count (that stale
      // decision was for different commercial terms; see reviseQuote's
      // own supersession of any PENDING request, which this complements
      // for the case where the prior request had already resolved
      // APPROVED before the revision).
      const snapshot = governingQuote?.approvalPolicySnapshot as
        | { committeeApprovalRequired?: boolean }
        | null
        | undefined;
      if (governingQuote && snapshot?.committeeApprovalRequired) {
        const approvedForCurrentQuote = committeeRequests.some(
          (r) =>
            r.status === 'APPROVED' &&
            r.submissionPack.variationId === null &&
            r.submissionPack.selectedQuoteId === governingQuote.id,
        );
        if (!approvedForCurrentQuote) {
          throw new ConflictError(
            'Cannot release this work order: committee approval is required for this quote but has not been granted',
          );
        }
      }
    }

    return governingQuote;
  }

  /**
   * Direct Work (no RFQ) never calls QuotesService.create() unless a
   * manager separately records a quote — CreateWorkOrderInput has no
   * amount/contractorId at all; cost and contractor each arrive later via
   * their own independent call (updateCost / assignContractor). Without
   * this, governingQuote() stays null forever for such an order, so the
   * *existing* READY gate (deriveWorkflowResult/canReleaseWorkOrder) never
   * sees anything to evaluate and lets it through with zero approval gate
   * — the exact bypass the M3 architecture design doc §1.2.3/§3.2
   * identifies.
   *
   * ContractorQuote.contractorId is required (non-nullable), so the
   * synthetic quote can only be created once both cost and contractor are
   * known — called from both updateCost and assignContractor, whichever
   * of the two completes the pair second. From then on, governingQuote()
   * is never null for a Direct Work order that actually has a cost and a
   * contractor, so the existing gate automatically covers it with no new
   * parallel gate. The remaining case — cost set but a contractor never
   * assigned, so no synthetic quote exists yet — is covered by
   * updateStatus's own additional check below, not here.
   */
  private async maybeCreateDirectWorkQuote(tx: Prisma.TransactionClient, organisationId: string, workOrderId: string) {
    const workOrder = await tx.workOrder.findUniqueOrThrow({ where: { id: workOrderId } });
    if (!workOrder.contractorId || workOrder.estimatedCost === null || Number(workOrder.estimatedCost) <= 0) {
      return;
    }
    const existingQuote = await tx.contractorQuote.findFirst({
      where: { workOrderId, status: { notIn: ['REJECTED', 'EXPIRED'] } },
    });
    if (existingQuote) return;

    // Resolved at the moment the commercial commitment becomes real —
    // exactly the same resolution point QuotesService.create() already
    // uses for a manually-recorded Direct Work quote (see that method's
    // own doc comment for why this is one of the policy's resolution
    // points). M3 — resolveWithPolicyContext (org+property precedence
    // merge, committee/delegated-authority/over-budget rules), not the
    // plain three-arg resolve() this used pre-M3.
    const maintenanceRequest = workOrder.maintenanceRequestId
      ? await tx.maintenanceRequest.findUnique({
          where: { id: workOrder.maintenanceRequestId },
          select: { procurementPath: true, financialBudgetLineId: true },
        })
      : null;
    const budgetLineId = maintenanceRequest?.financialBudgetLineId ?? null;
    const budgetAvailabilityResult = budgetLineId
      ? await this.budgetAvailability.computeForBudgetLine(
          organisationId,
          workOrder.propertyId,
          budgetLineId,
          tx,
        )
      : null;
    const budgetImpact =
      budgetAvailabilityResult && !('noApprovedBudget' in budgetAvailabilityResult)
        ? {
            available: budgetAvailabilityResult.available,
            wouldGoNegative: new Prisma.Decimal(budgetAvailabilityResult.available)
              .minus(workOrder.estimatedCost.toString())
              .isNegative(),
          }
        : null;

    const resolution = await this.approvalPolicy.resolveWithPolicyContext({
      organisationId,
      propertyId: workOrder.propertyId,
      amount: workOrder.estimatedCost.toString(),
      currencyCode: workOrder.currencyCode,
      procurementPath: maintenanceRequest?.procurementPath ?? 'DIRECT_WORK',
      isVariation: false,
      budgetImpact,
    });

    await tx.contractorQuote.create({
      data: {
        organisationId,
        workOrderId,
        contractorId: workOrder.contractorId,
        amount: workOrder.estimatedCost,
        currencyCode: workOrder.currencyCode,
        status: 'REQUESTED',
        source: 'DIRECT_WORK',
        workflowMode: resolution.workflowMode ?? undefined,
        requiredWorkflowMode: resolution.workflowMode,
        approvalPolicySnapshot: resolution as unknown as Prisma.InputJsonValue,
      },
    });
  }

  async create(organisationId: string, actorUserId: string, input: CreateWorkOrderInput) {
    const request = await this.prisma.maintenanceRequest.findFirst({
      where: { id: input.maintenanceRequestId, organisationId },
    });
    if (!request) {
      throw new NotFoundError('Maintenance request not found');
    }

    // Copied at creation, never re-derived later — see WorkOrder.currencyCode
    // doc comment in schema.prisma.
    const organisation = await this.prisma.organisation.findUniqueOrThrow({
      where: { id: organisationId },
      select: { currencyCode: true },
    });

    return this.prisma.$transaction(async (tx) => {
      // Lock the MaintenanceRequest row for the rest of this transaction
      // before re-checking either conflict condition below — without this,
      // two concurrent create() calls (or a concurrent QuoteRoundsService
      // .create(), which takes the exact same lock on the same row) can
      // both pass a pre-transaction existence check against not-yet-
      // committed state and both succeed, leaving this maintenance request
      // with two simultaneously "active" procurement paths. Postgres
      // serialises any second FOR UPDATE on this row until the first
      // transaction commits or rolls back, so the loser's re-check below
      // always sees the winner's already-committed row.
      await tx.$queryRaw`SELECT id FROM maintenance_requests WHERE id = ${input.maintenanceRequestId} FOR UPDATE`;
      // M8 rehearsal fix D-06 — re-read under the lock so a concurrent
      // rejection/cancellation can't slip a work order in behind it.
      assertRequestOpenForWork(
        await tx.maintenanceRequest.findUniqueOrThrow({ where: { id: request.id }, select: { status: true } }),
      );

      const existing = await tx.workOrder.findFirst({
        where: { maintenanceRequestId: input.maintenanceRequestId, status: { not: 'CANCELLED' } },
      });
      if (existing) {
        throw new ConflictError('This maintenance request already has a work order');
      }
      // Direct Work and an active RFQ round are mutually exclusive for the
      // same request — a manager who's already out for competitive quotes
      // shouldn't be able to also bypass that with a direct work order.
      const activeRound = await tx.quoteRound.findFirst({
        where: {
          maintenanceRequestId: input.maintenanceRequestId,
          status: { in: ['DRAFT', 'OPEN'] },
        },
      });
      if (activeRound) {
        throw new ConflictError('This maintenance request has an active quote round');
      }

      const workOrder = await withPublicReference('WO', (publicReference) =>
        tx.workOrder.create({
          data: {
            organisationId,
            publicReference,
            propertyId: request.propertyId,
            spaceId: request.spaceId,
            maintenanceRequestId: request.id,
            title: input.title,
            description: input.description,
            priority: input.priority,
            status: 'DRAFT',
            createdByUserId: actorUserId,
            currencyCode: organisation.currencyCode,
          },
          include: workOrderInclude,
        }),
      );

      await tx.maintenanceRequest.update({
        where: { id: request.id },
        data: { procurementPath: request.procurementPath ?? 'DIRECT_WORK' },
      });

      await recordActivity(tx, {
        organisationId,
        propertyId: request.propertyId,
        spaceId: request.spaceId,
        actorUserId,
        eventType: 'WORK_ORDER_CREATED',
        entityType: 'WorkOrder',
        entityId: workOrder.id,
        title: `Work order created: ${workOrder.title}`,
        description: `${formatStatusLabel(input.priority)} priority`,
      });

      if (request.reportedByUserId) {
        await notifyUser(tx, {
          organisationId,
          userId: request.reportedByUserId,
          title: `Work has started on your request '${request.title}'`,
          entityType: 'MaintenanceRequest',
          entityId: request.id,
        });
      }

      return workOrder;
    });
  }

  async list(
    organisationId: string,
    auth: AuthContext,
    query: WorkOrderQuery,
  ): Promise<PaginatedResult<Prisma.WorkOrderGetPayload<{ include: typeof workOrderInclude }> & { hasPurchaseCommitment: boolean }>> {
    const accessible = await this.authz.getAccessiblePropertyIds(auth, 'work_orders.view');
    if (accessible !== 'ALL' && accessible.length === 0) {
      return { items: [], page: query.page, pageSize: query.pageSize, total: 0 };
    }
    if (query.propertyId && accessible !== 'ALL' && !accessible.includes(query.propertyId)) {
      throw new ForbiddenError('You do not have access to this property');
    }

    const where: Prisma.WorkOrderWhereInput = {
      organisationId,
      ...(accessible !== 'ALL' && !query.propertyId ? { propertyId: { in: accessible } } : {}),
    };
    if (query.propertyId) where.propertyId = query.propertyId;
    if (query.status) where.status = { in: query.status };
    if (query.priority) where.priority = { in: query.priority };
    if (query.search) {
      where.OR = [
        { title: { contains: query.search, mode: 'insensitive' } },
        { description: { contains: query.search, mode: 'insensitive' } },
      ];
    }

    const [items, total] = await this.prisma.$transaction([
      this.prisma.workOrder.findMany({
        where,
        orderBy: { updatedAt: 'desc' },
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        include: workOrderInclude,
      }),
      this.prisma.workOrder.count({ where }),
    ]);

    // M2 — same financials.view independence as getById, applied per row
    // since a portfolio manager's financials.view grant can differ
    // property to property.
    const financialsAccessible = await this.authz.getAccessiblePropertyIds(auth, 'financials.view');
    const manageAccessible = await this.authz.getAccessiblePropertyIds(auth, 'work_orders.manage');
    const committed = new Set(
      (
        await this.prisma.purchaseCommitment.findMany({
          where: { workOrderId: { in: items.map((i) => i.id) } },
          select: { workOrderId: true },
        })
      ).map((c) => c.workOrderId),
    );
    const visibleItems = items.map((item) => {
      const financial =
        financialsAccessible === 'ALL' || financialsAccessible.includes(item.propertyId)
          ? item
          : stripFinancialAllocation(item);
      const operational =
        manageAccessible === 'ALL' || manageAccessible.includes(item.propertyId)
          ? financial
          : stripOperationalNotes(financial);
      return { ...operational, hasPurchaseCommitment: committed.has(item.id) };
    });

    return { items: visibleItems, page: query.page, pageSize: query.pageSize, total };
  }

  /** M6 final remediation — whether ANY purchase commitment (any status)
   * exists for the work order. A boolean only (no amounts), so it is shown to
   * every work_orders.view holder: the UI needs it to know that cancelling
   * will require work_orders.issue (design doc §20.1) for users who cannot
   * read the commitment itself. */
  private async hasPurchaseCommitment(workOrderId: string) {
    return (await this.prisma.purchaseCommitment.count({ where: { workOrderId } })) > 0;
  }

  async getById(organisationId: string, auth: AuthContext, workOrderId: string) {
    const workOrder = await this.getOwned(organisationId, workOrderId);
    return this.toCallerView(auth, workOrder);
  }

  /** M2 financial-allocation strip + M7 operational-notes strip (§18.3). */
  private async toCallerView(
    auth: AuthContext,
    workOrder: Prisma.WorkOrderGetPayload<{ include: typeof workOrderInclude }>,
  ) {
    const canViewFinancials = await this.authz.can(auth, 'financials.view', workOrder.propertyId);
    const canManage = await this.authz.can(auth, 'work_orders.manage', workOrder.propertyId);
    const financial = canViewFinancials ? workOrder : stripFinancialAllocation(workOrder);
    return {
      ...(canManage ? financial : stripOperationalNotes(financial)),
      hasPurchaseCommitment: await this.hasPurchaseCommitment(workOrder.id),
    };
  }

  async findByMaintenanceRequestId(organisationId: string, auth: AuthContext, maintenanceRequestId: string) {
    const workOrder = await this.prisma.workOrder.findFirst({
      where: { organisationId, maintenanceRequestId, status: { not: 'CANCELLED' } },
      include: workOrderInclude,
    });
    if (!workOrder) return workOrder;
    return this.toCallerView(auth, workOrder);
  }

  async updateStatus(
    organisationId: string,
    // Null for a system-triggered transition (e.g. auto-release once a
    // quote's workflow completes) — there is no human actor for that event.
    actorUserId: string | null,
    workOrderId: string,
    input: UpdateWorkOrderStatusInput,
  ) {
    const workOrder = await this.getOwned(organisationId, workOrderId);

    // M7 (design §3.1) — contractor-reported completion is not acceptance:
    // COMPLETED is reached only through POST /work-orders/:id/completion/
    // accept (manager verification, evidence requirements, audit), exactly
    // as ISSUED and CANCELLED have their own dedicated actions.
    if (input.status === 'COMPLETED') {
      throw new ConflictError(
        'Use the completion acceptance action to mark a work order as completed — it verifies the completion evidence first.',
        undefined,
        GovernanceErrorCode.COMPLETION_ACCEPTANCE_REQUIRED,
      );
    }

    const allowed = VALID_TRANSITIONS[workOrder.status];
    if (!allowed.includes(input.status)) {
      throw new ConflictError(
        `Cannot move a work order from ${formatStatusLabel(workOrder.status)} to ${formatStatusLabel(input.status)}`,
      );
    }

    // M6 (design doc §3/§5) — READY->ISSUED is listed in VALID_TRANSITIONS
    // purely so formatStatusLabel/display logic has a complete picture of
    // the lifecycle; it must never be reachable through this generic
    // status endpoint, which has no idea about mandatory issuance
    // authorisation (quote currency/version, committee/signature
    // completion, contractor eligibility, budget availability) or the
    // atomic commitment creation that issuance requires. Only
    // issueWorkOrder (below) may perform this transition.
    if (input.status === 'ISSUED') {
      throw new ConflictError('Use the dedicated work order issuance action to move a work order to Issued.');
    }
    // Same reasoning as ISSUED: cancellation needs a mandatory reason and,
    // once issued, a decision about the open commitment — only
    // cancelWorkOrder records either.
    if (input.status === 'CANCELLED') {
      throw new ConflictError('Use the dedicated work order cancellation action — a reason is required.');
    }

    if (input.status === 'READY') {
      await this.assertApprovalAndAcceptanceComplete(workOrder);
    }

    // M6 — a work order WITH a contractor must be formally issued first
    // (see this table's own doc comment on why READY->SCHEDULED stays
    // directly reachable only for the contractor-less case); going
    // straight from READY to SCHEDULED through this generic endpoint
    // would otherwise silently skip the whole §4 authorisation checklist
    // and the commitment issueWorkOrder would have created.
    if (input.status === 'SCHEDULED' && workOrder.status === 'READY' && workOrder.contractorId) {
      throw new ConflictError(
        'This work order has a contractor assigned — it must be formally issued before it can be scheduled.',
      );
    }

    if (input.status === 'SCHEDULED' && !input.scheduledAt) {
      throw new ConflictError('A scheduled date is required to move a work order to Scheduled');
    }

    return this.prisma.$transaction(async (tx) => {
      // M7 (design §2.3 D7, §7.2) — the generic status change takes the
      // work-order row lock and re-checks the transition against the
      // locked row, so it serialises against issuance, cancellation,
      // completion acceptance and closeout.
      await tx.$queryRaw`SELECT id FROM "work_orders" WHERE id = ${workOrderId} FOR UPDATE`;
      const locked = await tx.workOrder.findUniqueOrThrow({ where: { id: workOrderId }, select: { status: true } });
      if (locked.status !== workOrder.status) {
        throw new ConflictError(
          `Cannot move this work order to ${formatStatusLabel(input.status)} — its status changed to ${formatStatusLabel(locked.status)} since this request started.`,
        );
      }
      const updated = await tx.workOrder.update({
        where: { id: workOrderId },
        data: {
          status: input.status,
          scheduledAt: input.status === 'SCHEDULED' ? input.scheduledAt : workOrder.scheduledAt,
          startedAt: input.status === 'IN_PROGRESS' ? new Date() : workOrder.startedAt,
          completedAt: input.status === 'COMPLETED' ? new Date() : workOrder.completedAt,
        },
        include: workOrderInclude,
      });

      await recordActivity(tx, {
        organisationId,
        propertyId: workOrder.propertyId,
        spaceId: workOrder.spaceId,
        actorUserId,
        eventType: 'WORK_ORDER_STATUS_CHANGED',
        entityType: 'WorkOrder',
        entityId: workOrder.id,
        title: `Work order moved to ${formatStatusLabel(input.status)}`,
        description: actorUserId
          ? workOrder.title
          : `${workOrder.title} · released automatically once its workflow completed`,
      });

      if (workOrder.maintenanceRequestId) {
        const request = await tx.maintenanceRequest.findUnique({
          where: { id: workOrder.maintenanceRequestId },
          select: { id: true, title: true, reportedByUserId: true },
        });
        const residentLabel = residentWorkOrderStatusLabel[input.status];
        if (request?.reportedByUserId && residentLabel) {
          await notifyUser(tx, {
            organisationId,
            userId: request.reportedByUserId,
            title: `Your request '${request.title}': ${residentLabel.toLowerCase()}`,
            entityType: 'MaintenanceRequest',
            entityId: request.id,
          });
        }
      }

      return updated;
    });
  }

  async assignContractor(
    organisationId: string,
    actorUserId: string,
    workOrderId: string,
    input: AssignContractorInput,
  ) {
    const workOrder = await this.getOwned(organisationId, workOrderId);
    const contractor = await this.contractorsService.assertActiveInOrg(
      organisationId,
      input.contractorId,
    );

    // Backend-authoritative: a manually crafted request against this
    // endpoint can never bypass compliance the way frontend-only filtering
    // could. Evaluated against the work order's own category (resolved via
    // its originating MaintenanceRequest — see
    // ContractorEligibilityService's own doc comment) so the same
    // contractor can be blocked for Electrical work and freely assigned to
    // Plumbing work. An organisation with no configured requirements for
    // this trade sees identical behaviour to before this milestone — the
    // eligibility check only ever adds a real, configured blocker, never a
    // default one.
    const eligibility = await this.eligibility.evaluateForWorkOrder(
      organisationId,
      contractor.id,
      workOrderId,
    );
    if (!eligibility.eligible) {
      throw new ForbiddenError(
        `${contractor.name} is not eligible for this work order`,
        eligibility,
      );
    }

    return this.prisma.$transaction(async (tx) => {
      await tx.workOrder.update({
        where: { id: workOrderId },
        data: { contractorId: contractor.id },
      });

      // §20.8 — a different contractor must never keep (or gain) access to
      // documents issued to the previous one.
      if (workOrder.contractorId && workOrder.contractorId !== contractor.id) {
        await revokeWorkOrderDocumentAccessTokens(tx, workOrderId, 'CONTRACTOR_CHANGED', actorUserId);
        // M7 (design §8.1) — and every submission link minted for them.
        await revokeWorkOrderSubmissionTokens(tx, workOrderId, 'CONTRACTOR_CHANGED', actorUserId);
      }

      await recordActivity(tx, {
        organisationId,
        propertyId: workOrder.propertyId,
        spaceId: workOrder.spaceId,
        actorUserId,
        eventType: 'CONTRACTOR_ASSIGNED',
        entityType: 'WorkOrder',
        entityId: workOrder.id,
        title: `${contractor.name} assigned`,
        description: workOrder.title,
      });

      await this.maybeCreateDirectWorkQuote(tx, organisationId, workOrderId);

      return tx.workOrder.findUniqueOrThrow({ where: { id: workOrderId }, include: workOrderInclude });
    });
  }

  /**
   * M7 (design §2.3 D4, §13.4) — estimatedCost is the authorised original
   * amount once the work order is issued: it is frozen from ISSUED onward
   * and on CANCELLED (AUTHORISED_AMOUNT_FROZEN — additional cost goes
   * through a variation). actualCost is derived from approved invoices once
   * the work order is financially tracked (a commitment or a linked
   * invoice exists — ACTUAL_COST_DERIVED). Both checks run under the
   * work-order row lock; a financially closed work order is frozen too.
   */
  async updateCost(organisationId: string, workOrderId: string, input: UpdateCostInput) {
    await this.getOwned(organisationId, workOrderId);
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "work_orders" WHERE id = ${workOrderId} FOR UPDATE`;
      const locked = await tx.workOrder.findUniqueOrThrow({ where: { id: workOrderId }, select: { status: true } });
      const closeout = await tx.workOrderFinancialCloseout.findUnique({ where: { workOrderId }, select: { id: true } });
      if (closeout) {
        throw new ConflictError(
          'This work order has been financially closed — its costs can no longer change.',
          undefined,
          GovernanceErrorCode.WORK_ORDER_FINANCIALLY_CLOSED,
        );
      }
      if (input.estimatedCost !== undefined && (POST_ISSUANCE_STATUSES.has(locked.status) || locked.status === 'CANCELLED')) {
        throw new ConflictError(
          'The authorised amount is fixed once the work order is issued — record a variation to change it.',
          undefined,
          GovernanceErrorCode.AUTHORISED_AMOUNT_FROZEN,
        );
      }
      if (input.actualCost !== undefined) {
        const [commitments, linkedInvoices] = await Promise.all([
          tx.purchaseCommitment.count({ where: { workOrderId } }),
          tx.workOrderInvoiceMatch.count({ where: { workOrderId } }),
        ]);
        if (commitments > 0 || linkedInvoices > 0) {
          throw new ConflictError(
            'The actual cost of a financially tracked work order is derived from its approved supplier invoices and cannot be edited.',
            undefined,
            GovernanceErrorCode.ACTUAL_COST_DERIVED,
          );
        }
      }
      await tx.workOrder.update({ where: { id: workOrderId }, data: input });
      await this.maybeCreateDirectWorkQuote(tx, organisationId, workOrderId);
      return tx.workOrder.findUniqueOrThrow({ where: { id: workOrderId }, include: workOrderInclude });
    });
  }

  /**
   * Powers the contractor-selector UX: eligibility for every ACTIVE
   * contractor in the organisation against this one work order's trade, so
   * the frontend can group/prioritise eligible contractors rather than
   * showing every contractor equally. This is a UX convenience only — the
   * real gate is assignContractor's own evaluateForWorkOrder call, which a
   * caller of this endpoint could never bypass by, say, hiding an
   * ineligible contractor from the list and assigning them directly.
   */
  async listContractorEligibility(organisationId: string, workOrderId: string) {
    const workOrder = await this.getOwned(organisationId, workOrderId);
    const category = workOrder.maintenanceRequest?.category ?? null;

    const contractors = await this.prisma.contractor.findMany({
      where: { organisationId, status: 'ACTIVE' },
      select: { id: true, name: true, companyName: true },
      orderBy: { name: 'asc' },
    });

    const results = await Promise.all(
      contractors.map(async (contractor) => ({
        contractor: {
          id: contractor.id,
          name: contractor.name,
          companyName: contractor.companyName,
        },
        eligibility: await this.eligibility.evaluate(organisationId, contractor.id, category),
      })),
    );

    return { category, contractors: results };
  }

  /** How many revisions deep `quoteId` is — 0 for an original quote, N
   * for the Nth revision — by walking previousQuoteId back to its root.
   * ContractorQuote has no numeric version column of its own (revisions
   * form a linked list — see its own doc comment on previousQuoteId), so
   * this is computed on demand rather than adding one purely for display. */
  private async describeQuoteRevision(
    quoteId: string,
    client: PrismaClient | Prisma.TransactionClient = this.prisma,
  ): Promise<string> {
    let depth = 0;
    let currentId: string | null = quoteId;
    while (currentId) {
      const row: { previousQuoteId: string | null } | null = await client.contractorQuote.findUnique({
        where: { id: currentId },
        select: { previousQuoteId: true },
      });
      if (!row?.previousQuoteId) break;
      depth += 1;
      currentId = row.previousQuoteId;
    }
    // Contractor-facing label — never the internal quote id. Prefer the
    // contractor's own quotation number/date as printed on their document;
    // fall back to the date WaslProp received it.
    const quote = await client.contractorQuote.findUnique({
      where: { id: quoteId },
      select: { quotationReference: true, quotationDate: true, submittedAt: true, createdAt: true },
    });
    const formatDate = (d: Date) =>
      d.toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
    const parts: string[] = [];
    if (quote?.quotationReference) parts.push(`Quotation ${quote.quotationReference}`);
    else parts.push('Contractor quotation');
    if (quote?.quotationDate) parts.push(`dated ${formatDate(quote.quotationDate)}`);
    else if (quote) parts.push(`received ${formatDate(quote.submittedAt ?? quote.createdAt)}`);
    const revision = depth === 0 ? 'original' : `revision ${depth}`;
    return `${parts.join(' ')} (${revision})`;
  }

  /**
   * Builds everything issueWorkOrder needs to actually write the formal
   * document — shared with previewIssuance so a preview can never drift
   * from what issuance itself would produce. Performs every §4
   * authorisation check EXCEPT the atomic ones that only make sense
   * inside issueWorkOrder's own transaction (the FOR UPDATE re-check and
   * the commitment/document writes) — a preview call never mutates
   * anything and never locks any row.
   */
  private async prepareIssuance(
    organisationId: string,
    workOrder: Prisma.WorkOrderGetPayload<{ include: typeof workOrderInclude }>,
  ) {
    if (workOrder.status !== 'READY') {
      throw new ConflictError(
        `Cannot issue a work order in ${formatStatusLabel(workOrder.status)} status — it must be Ready first.`,
      );
    }
    if (!workOrder.contractorId || !workOrder.contractor) {
      throw new ConflictError('Cannot issue this work order: no contractor is assigned yet');
    }

    // §4/§5 — re-validate independently rather than trust that
    // status === READY still means every gate passed right now (see this
    // method's own doc comment on why that can go stale).
    const governingQuote = await this.assertApprovalAndAcceptanceComplete(workOrder);

    // §4 — contractor compliance is enforced today only once, at
    // assignContractor time (see that method's own doc comment);
    // credentials can expire afterwards, so issuance re-checks it fresh.
    const eligibility = await this.eligibility.evaluateForWorkOrder(
      organisationId,
      workOrder.contractorId,
      workOrder.id,
    );
    if (!eligibility.eligible) {
      throw new ForbiddenError(
        `${workOrder.contractor.name} is no longer eligible for this work order`,
        eligibility,
      );
    }

    return { eligibility, ...(await this.loadIssuanceContent(organisationId, workOrder, governingQuote)) };
  }

  /**
   * Everything the formal document prints, with no authorisation gating —
   * shared by prepareIssuance (which gates first) and
   * regenerateIssuanceDocument (which runs only on an already-issued work
   * order, whose gates were satisfied at issuance and whose governing
   * quote is frozen — see QuotesService.assertGoverningQuoteNotIssued).
   */
  private async loadIssuanceContent(
    organisationId: string,
    workOrder: Prisma.WorkOrderGetPayload<{ include: typeof workOrderInclude }>,
    governingQuote: ReturnType<WorkOrdersService['governingQuote']>,
    client: PrismaClient | Prisma.TransactionClient = this.prisma,
  ) {
    // §8 — the real amount to commit/print is the current authorised
    // total (original amount + every APPROVED variation), never the
    // quote's own amount in isolation — a variation can legitimately be
    // recorded (and approved) before issuance, since WorkOrderVariationsService.create
    // only ever blocks on a CANCELLED work order, not on status < ISSUED.
    const commercialSummary = await this.variations.getCommercialSummary(organisationId, workOrder.id, client);

    const organisation = await client.organisation.findUniqueOrThrow({
      where: { id: organisationId },
      select: { name: true },
    });
    const property = await client.property.findUniqueOrThrow({
      where: { id: workOrder.propertyId },
      select: {
        name: true,
        addressLine1: true,
        addressLine2: true,
        city: true,
        state: true,
        postalCode: true,
        country: true,
      },
    });
    const financialConfiguration = await client.financialConfiguration.findUnique({
      where: { propertyId: workOrder.propertyId },
      select: { defaultWorkOrderConditions: true },
    });
    const attachments = governingQuote
      ? await client.contractorQuoteAttachment.findMany({
          where: { contractorQuoteId: governingQuote.id, status: 'ACTIVE' },
          select: { fileName: true },
        })
      : [];
    const revisionLabel = governingQuote ? await this.describeQuoteRevision(governingQuote.id, client) : null;

    return {
      governingQuote,
      commercialSummary,
      organisation,
      property,
      financialConfiguration,
      attachments,
      revisionLabel,
    };
  }

  private buildIssuanceDocumentInput(
    workOrder: Prisma.WorkOrderGetPayload<{ include: typeof workOrderInclude }>,
    prepared: Awaited<ReturnType<WorkOrdersService['loadIssuanceContent']>>,
    input: IssuanceDocumentContentInput,
    issuedByName: string,
    issuanceDate: Date,
  ) {
    const { governingQuote, commercialSummary, organisation, property, financialConfiguration, attachments, revisionLabel } =
      prepared;
    const totalAmount = new Prisma.Decimal(commercialSummary.authorisedTotal);
    const originalAmount = new Prisma.Decimal(commercialSummary.originalAmount);
    const approvedVariationsAmount = new Prisma.Decimal(commercialSummary.approvedVariationsTotal);
    // The quotation lines describe the governing quote itself; approved
    // variations are printed as their own line so the three always add up
    // to the authorised total rather than the quote's GST breakout being
    // silently stretched over a variation it never covered.
    const gstAmount = governingQuote?.gstAmount ? new Prisma.Decimal(governingQuote.gstAmount) : new Prisma.Decimal(0);
    const amountExclGst = governingQuote?.amountExclGst
      ? new Prisma.Decimal(governingQuote.amountExclGst)
      : originalAmount.minus(gstAmount);

    return {
      workOrderReference: workOrder.publicReference,
      jobReference: workOrder.maintenanceRequest?.publicReference ?? null,
      issuingOrganisationName: organisation.name,
      propertyName: property.name,
      propertyAddress: [property.addressLine1, property.addressLine2, property.city, property.state, property.postalCode, property.country]
        .filter(Boolean)
        .join(', '),
      spaceName: workOrder.space?.name ?? null,
      contractorName: workOrder.contractor!.companyName ?? workOrder.contractor!.name,
      governingQuoteDescription: revisionLabel ?? 'No governing quote (no cost)',
      scopeOfWork: workOrder.description,
      inclusions: governingQuote?.inclusions ?? null,
      exclusions: governingQuote?.exclusions ?? null,
      amountExclGst: amountExclGst.toFixed(2),
      gstAmount: gstAmount.toFixed(2),
      approvedVariationsAmount: approvedVariationsAmount.isZero() ? null : approvedVariationsAmount.toFixed(2),
      totalAmount: totalAmount.toFixed(2),
      currencyCode: workOrder.currencyCode,
      // §20.1 — exactly what the caller supplied (the manager-confirmed
      // values at issuance; the previous version's values on regeneration),
      // never silently filled in from anywhere else.
      siteContactName: input.siteContactName ?? null,
      siteAccessInstructions: input.siteAccessInstructions ?? null,
      commencementDate: input.commencementDate ? input.commencementDate.toISOString().slice(0, 10) : null,
      completionDate: input.completionDate ? input.completionDate.toISOString().slice(0, 10) : null,
      warrantyInfo: governingQuote?.warrantyInfo ?? null,
      conditions: input.conditions ?? financialConfiguration?.defaultWorkOrderConditions ?? null,
      supportingDocumentNames: attachments.map((a) => a.fileName),
      issuanceDate: issuanceDate.toISOString().slice(0, 10),
      issuedByName,
    };
  }

  /**
   * §20.1 — suggested site contact / access instructions for the issue
   * modal, each with its source. Never reads the resident reporter's
   * personal contact details (reportedOnBehalfOf*, the reporter's profile).
   */
  private async suggestSiteDetails(workOrder: { maintenanceRequestId: string | null; propertyId: string }) {
    const request = workOrder.maintenanceRequestId
      ? await this.prisma.maintenanceRequest.findUnique({
          where: { id: workOrder.maintenanceRequestId },
          select: { siteContactName: true, siteAccessInstructions: true },
        })
      : null;
    const property = await this.prisma.property.findUniqueOrThrow({
      where: { id: workOrder.propertyId },
      select: { defaultSiteContactName: true, defaultSiteAccessInstructions: true },
    });
    return {
      siteContactName: suggestSiteDetail(request?.siteContactName, property.defaultSiteContactName),
      siteAccessInstructions: suggestSiteDetail(request?.siteAccessInstructions, property.defaultSiteAccessInstructions),
      /** Issuance requires siteDetailsConfirmed: true. */
      confirmationRequired: true as const,
    };
  }

  /** The allocation fields issuance commits against, read with `client`
   * (the issuance transaction re-reads them after its row lock). */
  private async readAllocation(
    client: PrismaClient | Prisma.TransactionClient,
    maintenanceRequestId: string | null,
  ) {
    if (!maintenanceRequestId) return null;
    return client.maintenanceRequest.findUnique({
      where: { id: maintenanceRequestId },
      select: { financialFundId: true, expenseAccountId: true, financialBudgetLineId: true, procurementPath: true },
    });
  }

  /**
   * §20.3 — what the issued terms depend on: the governing quote (same
   * selection as governingQuote(): newest not REJECTED/EXPIRED), its
   * updatedAt (any revision-link, workflow, approval or amount change bumps
   * it), and the exact set of APPROVED variations; plus the authorised
   * total. Compared before vs. inside the issuance transaction.
   */
  private async readIssuanceTermsFingerprint(client: PrismaClient | Prisma.TransactionClient, workOrderId: string) {
    const workOrder = await client.workOrder.findUniqueOrThrow({
      where: { id: workOrderId },
      select: { estimatedCost: true },
    });
    const quote = await client.contractorQuote.findFirst({
      where: { workOrderId, status: { notIn: ['REJECTED', 'EXPIRED'] } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, updatedAt: true },
    });
    const approved = await client.workOrderVariation.findMany({
      where: { workOrderId, status: 'APPROVED' },
      select: { id: true, amountDelta: true },
      orderBy: { id: 'asc' },
    });
    const authorisedTotal = approved
      .reduce((sum, v) => sum.plus(v.amountDelta), new Prisma.Decimal(workOrder.estimatedCost ?? 0))
      .toFixed(2);
    return {
      key: [quote?.id ?? 'none', quote?.updatedAt.toISOString() ?? '', approved.map((v) => v.id).join(',')].join('|'),
      authorisedTotal,
    };
  }

  /**
   * Read-only dry run of issueWorkOrder — same checks, same document
   * content, zero writes (no status change, no document/commitment
   * created). Powers the frontend's "formal preview" (design doc §14)
   * before a manager commits to issuing. M6 final remediation adds the
   * suggested site details (§20.1) and the financial allocation checklist
   * (§20.5) — an incomplete allocation is reported here (200) so the UI
   * can show it, while issuance itself refuses it (422).
   */
  async previewIssuance(organisationId: string, auth: AuthContext, workOrderId: string) {
    const workOrder = await this.getOwned(organisationId, workOrderId);
    const prepared = await this.prepareIssuance(organisationId, workOrder);
    const issuer = await this.prisma.user.findUniqueOrThrow({
      where: { id: auth.userId },
      select: { firstName: true, lastName: true },
    });
    const siteDetails = await this.suggestSiteDetails(workOrder);
    const issuanceDate = new Date();
    const document = this.buildIssuanceDocumentInput(
      workOrder,
      prepared,
      {
        siteContactName: siteDetails.siteContactName.value ?? undefined,
        siteAccessInstructions: siteDetails.siteAccessInstructions.value ?? undefined,
      },
      `${issuer.firstName} ${issuer.lastName}`,
      issuanceDate,
    );
    const allocation = await assessIssuanceFinancialAllocation(this.prisma, {
      organisationId,
      propertyId: workOrder.propertyId,
      workOrderCurrencyCode: workOrder.currencyCode,
      authorisedTotal: new Prisma.Decimal(prepared.commercialSummary.authorisedTotal),
      issuanceDate,
      allocation: await this.readAllocation(this.prisma, workOrder.maintenanceRequestId),
      authorisedTotalExclGst: prepared.commercialSummary.authorisedTotalExclGst,
    });
    // M7 (ADR-035 §4) — the amount the commitment would be created for,
    // on its valuation basis; null when not applicable or the GST
    // breakout is missing (the checklist then lists GST_BREAKOUT).
    const commitmentAmount =
      allocation.applicable &&
      !(allocation.valuationBasis === 'GST_EXCLUSIVE' && prepared.commercialSummary.authorisedTotalExclGst == null)
        ? basisAuthorisedTotal(prepared.commercialSummary, allocation.valuationBasis).toFixed(2)
        : null;
    const existingCommitment = await this.prisma.purchaseCommitment.findUnique({
      where: { workOrderId },
      select: { origin: true },
    });
    const commitmentAction: 'CREATE' | 'RECONCILE_LEGACY' | 'NONE' = !allocation.applicable
      ? 'NONE'
      : existingCommitment
        ? 'RECONCILE_LEGACY'
        : 'CREATE';
    return {
      document,
      commercialSummary: prepared.commercialSummary,
      eligibility: prepared.eligibility,
      siteDetails,
      financialAllocation: { ...allocationView(allocation), commitmentAction, commitmentAmount },
    };
  }

  /**
   * The one place a work order moves READY -> ISSUED (design doc §3/§4) —
   * independently re-validates every mandatory authorisation (§4), writes
   * the formal issuance document (§6) and, for a work order with a real
   * financial allocation, the one PurchaseCommitment it will ever have
   * (§8), atomically in a single transaction (§9) so a failure anywhere
   * never leaves issuance recorded without its commitment or vice versa.
   * Contractor delivery (§7) happens deliberately AFTER this transaction
   * commits — an external email failure must never roll back an
   * otherwise-valid issuance (see deliverIssuanceDocument's own doc
   * comment).
   */
  async issueWorkOrder(
    organisationId: string,
    auth: AuthContext,
    workOrderId: string,
    input: IssueWorkOrderInput,
  ) {
    // §20.1 — the issuing manager must explicitly confirm the site contact /
    // access details (schema-enforced at the route; re-asserted here for
    // any internal caller).
    if (input.siteDetailsConfirmed !== true) {
      throw new ValidationError(
        'Confirm the site contact and access details before issuing.',
        undefined,
        GovernanceErrorCode.SITE_DETAILS_CONFIRMATION_REQUIRED,
      );
    }
    // §20.3 — read BEFORE the document content: the transaction below
    // re-reads it under the row lock and refuses (409) if the governing
    // quote, its revision/workflow state, or the variation set changed in
    // between, so the stored PDF can never describe terms other than the
    // ones actually committed.
    const termsAtStart = await this.readIssuanceTermsFingerprint(this.prisma, workOrderId);
    const workOrder = await this.getOwned(organisationId, workOrderId);
    const prepared = await this.prepareIssuance(organisationId, workOrder);
    const issuer = await this.prisma.user.findUniqueOrThrow({
      where: { id: auth.userId },
      select: { firstName: true, lastName: true },
    });
    const issuanceDate = new Date();
    const documentInput = this.buildIssuanceDocumentInput(
      workOrder,
      prepared,
      input,
      `${issuer.firstName} ${issuer.lastName}`,
      issuanceDate,
    );

    // Generated and uploaded BEFORE the transaction starts — S3 is never
    // transactional with Postgres (design doc §9), so the DB write below is
    // the one atomic commit point. M6 final remediation (§20.3): the key is
    // unique per attempt (v<N>-<uuid>.pdf) and written with a conditional
    // create, so a losing or failed request can never overwrite the object
    // a successful issuance references; and any failure after the upload
    // deletes the just-uploaded object (best effort — see the catch below).
    // §20.5 — fail fast (before any PDF is generated or uploaded) on an
    // incomplete allocation; re-checked authoritatively inside the
    // transaction below.
    const preCheck = await assessIssuanceFinancialAllocation(this.prisma, {
      organisationId,
      propertyId: workOrder.propertyId,
      workOrderCurrencyCode: workOrder.currencyCode,
      authorisedTotal: new Prisma.Decimal(prepared.commercialSummary.authorisedTotal),
      issuanceDate,
      allocation: await this.readAllocation(this.prisma, workOrder.maintenanceRequestId),
      authorisedTotalExclGst: prepared.commercialSummary.authorisedTotalExclGst,
    });
    if (preCheck.applicable && !preCheck.complete) {
      throw new ValidationError(
        `Cannot issue this work order: its financial allocation is incomplete — ${preCheck.missing.map((m) => m.message).join(' ')}`,
        { missing: preCheck.missing },
        GovernanceErrorCode.FINANCIAL_ALLOCATION_INCOMPLETE,
      );
    }

    const nextVersion = (workOrder.issuedDocumentVersion ?? 0) + 1;
    // The persisted snapshot is exactly the object the PDF is rendered from.
    const snapshot = normaliseIssuanceSnapshot(documentInput);
    const stored = await renderAndStoreIssuanceDocument(organisationId, workOrderId, nextVersion, snapshot);

    let documentId: string;
    try {
      ({ documentId } = await this.prisma.$transaction(async (tx) => {
      // Row-locked so two concurrent issuance requests for the same work
      // order can never both succeed (§9) — the loser's re-check below
      // always sees the winner's already-committed ISSUED status.
      await tx.$queryRaw`SELECT id FROM "work_orders" WHERE id = ${workOrderId} FOR UPDATE`;
      const fresh = await tx.workOrder.findUniqueOrThrow({ where: { id: workOrderId } });
      if (fresh.status !== 'READY') {
        throw new ConflictError(
          `Cannot issue this work order — its status changed to ${formatStatusLabel(fresh.status)} since this request started.`,
        );
      }

      // §20.3 — the terms the PDF was built from must still be the terms
      // being committed. Quote revision / workflow changes and variation
      // authorisation take this same row lock, so after it nothing can
      // change them until this transaction ends.
      const termsNow = await this.readIssuanceTermsFingerprint(tx, workOrderId);
      if (
        termsNow.key !== termsAtStart.key ||
        termsNow.authorisedTotal !== new Prisma.Decimal(prepared.commercialSummary.authorisedTotal).toFixed(2)
      ) {
        throw new ConflictError(
          'The work order’s commercial terms changed while it was being issued (the governing quotation, its approval, or an approved variation). Please review the preview and try again.',
          undefined,
          GovernanceErrorCode.ISSUANCE_TERMS_CHANGED,
        );
      }

      // §20.5 — allocation enforcement, re-run INSIDE the transaction after
      // the row lock against freshly read allocation fields (a preview, or
      // the pre-transaction read above, can be stale). Applicability comes
      // from the property's FinancialConfiguration, never from whether
      // allocation fields happen to be populated.
      const authorisedTotal = new Prisma.Decimal(prepared.commercialSummary.authorisedTotal);
      const allocationFields = await this.readAllocation(tx, workOrder.maintenanceRequestId);
      const allocation = await assessIssuanceFinancialAllocation(tx, {
        organisationId,
        propertyId: workOrder.propertyId,
        workOrderCurrencyCode: workOrder.currencyCode,
        authorisedTotal,
        issuanceDate,
        allocation: allocationFields,
        authorisedTotalExclGst: prepared.commercialSummary.authorisedTotalExclGst,
      });
      if (allocation.applicable && !allocation.complete) {
        throw new ValidationError(
          `Cannot issue this work order: its financial allocation is incomplete — ${allocation.missing
            .map((m) => m.message)
            .join(' ')}`,
          { missing: allocation.missing },
          GovernanceErrorCode.FINANCIAL_ALLOCATION_INCOMPLETE,
        );
      }
      // M7 (ADR-035 §4) — the commitment is valued on the basis the scheme's
      // GST registration on the issuance date implies: the authorised total
      // from the commercial summary on that basis (gross for GST_INCLUSIVE,
      // which is exactly the M6 behaviour). Approval-policy thresholds keep
      // evaluating the gross amount.
      const valuationBasis = allocation.valuationBasis;
      const basisTotal = allocation.applicable
        ? basisAuthorisedTotal(prepared.commercialSummary, valuationBasis)
        : authorisedTotal;

      await tx.workOrder.update({
        where: { id: workOrderId },
        data: {
          status: 'ISSUED',
          issuedAt: issuanceDate,
          issuedByUserId: auth.userId,
          issuedDocumentVersion: nextVersion,
          siteContactName: documentInput.siteContactName,
          siteAccessInstructions: documentInput.siteAccessInstructions,
        },
      });

      const document = await tx.workOrderIssuanceDocument.create({
        data: {
          organisationId,
          workOrderId,
          version: nextVersion,
          status: 'GENERATED',
          storageKey: stored.storageKey,
          pdfSha256: stored.pdfSha256,
          pdfSizeBytes: stored.pdfSizeBytes,
          snapshot: snapshot as unknown as Prisma.InputJsonValue,
          generatedAt: new Date(),
          generatedByUserId: auth.userId,
        },
      });

      // §20.6 — scheme-specific financial authority: when the commitment
      // would exceed an approved budget line's availability, re-resolve the
      // approval policy against the CURRENT budget position. If the policy
      // requires committee approval for over-budget expenditure and the
      // governing quote has none, no override reason or capability can
      // bypass it. Runs inside the financial_configurations lock (called
      // from PurchaseCommitmentService.authorizeAgainstBudget).
      const governingQuote = prepared.governingQuote;
      const beforeOverBudgetDecision: OverBudgetHook = async ({ available }) => {
        const requirement = await this.approvalPolicy.resolveWithPolicyContext({
          organisationId,
          propertyId: workOrder.propertyId,
          amount: authorisedTotal.toString(),
          currencyCode: workOrder.currencyCode,
          procurementPath: allocationFields?.procurementPath ?? 'DIRECT_WORK',
          isVariation: false,
          budgetImpact: { available, wouldGoNegative: true },
        });
        if (!requirement.overBudgetTriggeredCommittee) return;
        // M7 (design §23.2) — the latest-decided APPROVED quote request for
        // the governing quote, and it must relate to the CURRENT shortfall.
        const committeeApproved =
          governingQuote && workOrder.maintenanceRequestId
            ? await tx.committeeApprovalRequest.findFirst({
                where: {
                  maintenanceRequestId: workOrder.maintenanceRequestId,
                  status: 'APPROVED',
                  submissionPack: { variationId: null, selectedQuoteId: governingQuote.id },
                },
                orderBy: [{ decidedAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
                select: {
                  id: true,
                  submissionPack: {
                    select: { quotesSnapshot: true, financialAllocationSnapshot: true, budgetAvailabilitySnapshot: true },
                  },
                },
              })
            : null;
        if (!committeeApproved || !governingQuote) {
          throw new ConflictError(
            `Cannot issue this work order: it would exceed the available budget (${available} available), and this scheme’s approval policy requires committee approval for over-budget expenditure, which this quotation does not have. Revise or resubmit the quotation for committee approval before issuing.`,
            undefined,
            GovernanceErrorCode.OVER_BUDGET_REQUIRES_COMMITTEE,
          );
        }
        const quoteRow = await tx.contractorQuote.findUniqueOrThrow({
          where: { id: governingQuote.id },
          select: { amount: true, amountExclGst: true },
        });
        const relevance = assessCommitteeOverBudgetRelevance(committeeApproved.submissionPack, {
          governingQuoteId: governingQuote.id,
          governingQuoteAmount: quoteRow.amount,
          packQuoteBasis: valuationBasis === 'GST_EXCLUSIVE' ? quoteRow.amountExclGst : quoteRow.amount,
          commitmentBudgetLineId: allocationFields?.financialBudgetLineId ?? null,
          authorisedBasisTotal: basisTotal,
          availableNow: new Prisma.Decimal(available),
        });
        if (!relevance.relevant) {
          throw new ConflictError(
            `Cannot issue this work order: the committee approved this quotation, but not the current over-budget position (${relevance.currentShortfall.toFixed(2)} over the available budget). Resubmit the quotation to the committee with the current budget position.`,
            {
              committeeRequestId: committeeApproved.id,
              packShortfall: relevance.packShortfall?.toFixed(2) ?? null,
              currentShortfall: relevance.currentShortfall.toFixed(2),
            },
            GovernanceErrorCode.OVER_BUDGET_COMMITTEE_APPROVAL_STALE,
          );
        }
      };

      // §8/§20.5 — a financially managed, positive-cost work order always
      // gets exactly one commitment; anything else issues without one.
      // An existing commitment here can only be a LEGACY manual one (the
      // manual create endpoint now refuses maintenance-linked work orders —
      // design doc §20.2): it is reconciled to the authorised total with an
      // explicit LEGACY_RECONCILIATION event, its origin stays MANUAL, and
      // no second commitment is ever created.
      let commitmentCreated = false;
      let commitmentReconciled = false;
      if (allocation.applicable) {
        const existingCommitment = await tx.purchaseCommitment.findUnique({ where: { workOrderId } });
        if (!existingCommitment) {
          await this.purchaseCommitments.createCommitmentWithinTransaction(
            tx,
            organisationId,
            auth,
            {
              workOrderId,
              financialBudgetLineId: allocationFields?.financialBudgetLineId ?? undefined,
              financialFundId: allocationFields?.financialFundId ?? undefined,
              amount: basisTotal.toString(),
              overrideReason: input.overrideReason,
              valuationBasis,
            },
            {
              origin: 'WORK_ORDER_ISSUANCE',
              source: { sourceType: 'WORK_ORDER_ISSUANCE', sourceId: workOrderId },
              beforeOverBudgetDecision,
            },
          );
          commitmentCreated = true;
        } else {
          if (existingCommitment.status !== 'OPEN') {
            throw new ConflictError(
              `Cannot issue this work order: its pre-existing manual purchase commitment ${existingCommitment.publicReference} is ${existingCommitment.status} and cannot back the issuance. A financially managed work order must have an open commitment.`,
            );
          }
          const previousAmount = existingCommitment.committedAmount;
          const deltaAmount = basisTotal.minus(previousAmount);
          const reconciliationReason =
            `Legacy reconciliation at formal issuance: pre-existing manual commitment (created before the M6 issuance governance) ` +
            `reconciled from ${money(previousAmount)} to the authorised total ${money(basisTotal)}` +
            `${valuationBasis === 'GST_EXCLUSIVE' ? ' (valued excluding GST — the scheme is GST-registered)' : ''}. ` +
            `The commitment's origin remains MANUAL; this implies no historical authorisation of the original amount.`;
          // M7 (ADR-035 §4) — the reconciled commitment takes the issuance
          // basis (recorded in the reconciliation reason above).
          if (existingCommitment.valuationBasis !== valuationBasis) {
            await tx.purchaseCommitment.update({ where: { id: existingCommitment.id }, data: { valuationBasis } });
          }
          const source = { sourceType: 'LEGACY_RECONCILIATION', sourceId: workOrderId };
          if (!deltaAmount.isZero()) {
            await this.purchaseCommitments.adjustCommitmentWithinTransaction(
              tx,
              organisationId,
              auth,
              existingCommitment.id,
              { deltaAmount: deltaAmount.toString(), reason: reconciliationReason, overrideReason: input.overrideReason },
              { source, beforeOverBudgetDecision },
            );
          } else {
            // Amount already matches — still recorded, so a reconciliation
            // is never silent in the commitment's own history.
            await tx.purchaseCommitmentEvent.create({
              data: {
                purchaseCommitmentId: existingCommitment.id,
                organisationId,
                propertyId: existingCommitment.propertyId,
                eventType: 'ADJUSTED',
                amount: new Prisma.Decimal(0),
                reason: reconciliationReason,
                performedByUserId: auth.userId,
                ...source,
              },
            });
          }
          commitmentReconciled = true;
        }

        // §20.5 — never issue a financially managed, positive-cost work
        // order without its commitment: verified before commit, so any
        // path that failed to produce it rolls the whole issuance back.
        const committed = await tx.purchaseCommitment.findUnique({ where: { workOrderId } });
        if (
          !committed ||
          committed.status !== 'OPEN' ||
          !committed.committedAmount.equals(basisTotal) ||
          committed.valuationBasis !== valuationBasis
        ) {
          throw new ConflictError(
            'Cannot issue this work order: its purchase commitment could not be established for the authorised total.',
          );
        }
      }

      await recordActivity(tx, {
        organisationId,
        propertyId: workOrder.propertyId,
        spaceId: workOrder.spaceId,
        actorUserId: auth.userId,
        eventType: 'WORK_ORDER_ISSUED',
        entityType: 'WorkOrder',
        entityId: workOrder.id,
        title: `Work order issued: ${workOrder.title}`,
        description: `${workOrder.contractor!.name} · ${authorisedTotal.toFixed(2)} ${workOrder.currencyCode}${commitmentCreated ? ' · commitment created' : ''}${commitmentReconciled ? ' · legacy manual commitment reconciled to authorised total' : ''}`,
      });

      return { documentId: document.id };
      }));
    } catch (err) {
      // §20.3 — nothing references the object this request uploaded (the
      // transaction rolled back), and the key is unique to this request, so
      // deleting it can never touch another request's document.
      await deleteObjectBestEffort(stored.storageKey);
      throw err;
    }

    // §7 — deliberately outside the transaction above: a delivery failure
    // (the contractor's mail server rejects it, etc.) must never reverse
    // an otherwise-valid issuance. Recorded as its own append-only
    // WorkOrderIssuanceDeliveryAttempt row regardless of outcome — a
    // failed attempt is visible and retriable (see deliverIssuanceDocument
    // and the resend action), never silently swallowed.
    await this.deliverIssuanceDocument(organisationId, null, documentId);

    return this.getOwned(organisationId, workOrderId);
  }

  /**
   * M6 final remediation (design doc §20.4) — replaces the old best-effort,
   * post-commit regenerateIssuanceDocument. Called INSIDE every
   * variation-authorising transaction (WorkOrderVariationsService.
   * recordAuthorised, which has already taken the work-order row lock): if
   * the work order has been formally issued, records version N+1 as PENDING
   * with its frozen snapshot — computed here, inside the transaction, so it
   * includes the variation being authorised — and enqueues the durable
   * WORK_ORDER_DOCUMENT_GENERATION job (idempotency key wo-doc:<docId>).
   * The (workOrderId, version) uniqueness plus the idempotent enqueue mean a
   * retried transaction can never duplicate a version or a job.
   *
   * Values only known at issuance (site details the manager confirmed,
   * commencement/completion dates, conditions) are carried forward from the
   * previous version's snapshot, never re-suggested. Returns the new
   * document row, or null when nothing needs generating.
   */
  async createPendingRevisionWithinTransaction(
    tx: Prisma.TransactionClient,
    organisationId: string,
    actorUserId: string | null,
    workOrderId: string,
  ) {
    await tx.$queryRaw`SELECT id FROM "work_orders" WHERE id = ${workOrderId} FOR UPDATE`;
    const workOrder = await tx.workOrder.findFirst({
      where: { id: workOrderId, organisationId },
      include: workOrderInclude,
    });
    if (!workOrder || !workOrder.issuedAt || workOrder.status === 'CANCELLED') return null;
    const previous = await tx.workOrderIssuanceDocument.findFirst({
      where: { organisationId, workOrderId },
      orderBy: { version: 'desc' },
      select: { version: true, snapshot: true, generatedByUserId: true },
    });
    if (!previous) return null;
    const previousSnapshot = previous.snapshot as unknown as WorkOrderIssuanceDocumentInput;
    const content = await this.loadIssuanceContent(organisationId, workOrder, this.governingQuote(workOrder), tx);
    const generatedBy = actorUserId
      ? await tx.user.findUnique({ where: { id: actorUserId }, select: { firstName: true, lastName: true } })
      : null;
    const snapshot = normaliseIssuanceSnapshot({
      ...this.buildIssuanceDocumentInput(
        workOrder,
        content,
        {
          siteContactName: previousSnapshot.siteContactName ?? undefined,
          siteAccessInstructions: previousSnapshot.siteAccessInstructions ?? undefined,
        },
        generatedBy ? `${generatedBy.firstName} ${generatedBy.lastName}` : previousSnapshot.issuedByName,
        new Date(),
      ),
      commencementDate: previousSnapshot.commencementDate ?? null,
      completionDate: previousSnapshot.completionDate ?? null,
      conditions: previousSnapshot.conditions ?? content.financialConfiguration?.defaultWorkOrderConditions ?? null,
    });
    const version = previous.version + 1;
    const document = await tx.workOrderIssuanceDocument.create({
      data: {
        organisationId,
        workOrderId,
        version,
        status: 'PENDING',
        snapshot: snapshot as unknown as Prisma.InputJsonValue,
        // System-triggered authorisation (committee decision, WaslSign
        // callback) has no acting user — attributed to the previous
        // version's author instead.
        generatedByUserId: actorUserId ?? previous.generatedByUserId,
      },
    });
    await tx.workOrder.update({ where: { id: workOrderId }, data: { issuedDocumentVersion: version } });
    await enqueueJob(tx, {
      organisationId,
      jobType: 'WORK_ORDER_DOCUMENT_GENERATION',
      idempotencyKey: `wo-doc:${document.id}`,
      payload: { documentId: document.id },
      maxAttempts: WORK_ORDER_DOCUMENT_GENERATION_MAX_ATTEMPTS,
    });
    return document;
  }

  /**
   * §20.4 — the durable job's body. Renders the PENDING version from its
   * stored snapshot (never from live data), stores it under a fresh unique
   * key, and marks it GENERATED only if it is still PENDING (a duplicate or
   * concurrent execution loses that guarded update and deletes its own
   * upload). In the same transaction it claims automatic delivery when the
   * version is still the latest and the work order is not cancelled — so
   * exactly one execution ever delivers, and a superseded version is never
   * delivered. Any thrown error is retried by the runner; once retries are
   * exhausted onDocumentGenerationFinalFailure marks the version FAILED.
   */
  async runDocumentGeneration(documentId: string) {
    const document = await this.prisma.workOrderIssuanceDocument.findUnique({ where: { id: documentId } });
    if (!document) return { outcome: 'NOT_FOUND' as const };
    if (document.status !== 'PENDING') return { outcome: `ALREADY_${document.status}` as const };

    const snapshot = document.snapshot as unknown as WorkOrderIssuanceDocumentInput;
    const stored = await renderAndStoreIssuanceDocument(document.organisationId, document.workOrderId, document.version, snapshot);

    let result: { generated: boolean; deliver: boolean };
    try {
      result = await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "work_orders" WHERE id = ${document.workOrderId} FOR UPDATE`;
        const now = new Date();
        const marked = await tx.workOrderIssuanceDocument.updateMany({
          where: { id: documentId, status: 'PENDING' },
          data: {
            status: 'GENERATED',
            storageKey: stored.storageKey,
            pdfSha256: stored.pdfSha256,
            pdfSizeBytes: stored.pdfSizeBytes,
            generatedAt: now,
            generationError: null,
          },
        });
        if (marked.count === 0) return { generated: false, deliver: false };
        const newer = await tx.workOrderIssuanceDocument.count({
          where: { workOrderId: document.workOrderId, version: { gt: document.version } },
        });
        const workOrder = await tx.workOrder.findUniqueOrThrow({
          where: { id: document.workOrderId },
          select: { status: true, contractorId: true, propertyId: true, spaceId: true, title: true },
        });
        const deliver = newer === 0 && workOrder.status !== 'CANCELLED' && workOrder.contractorId !== null;
        if (deliver) {
          await tx.workOrderIssuanceDocument.update({ where: { id: documentId }, data: { autoDeliveryClaimedAt: now } });
        }
        await recordActivity(tx, {
          organisationId: document.organisationId,
          propertyId: workOrder.propertyId,
          spaceId: workOrder.spaceId,
          eventType: 'WORK_ORDER_DOCUMENT_GENERATED',
          entityType: 'WorkOrder',
          entityId: document.workOrderId,
          title: `Revised work order document generated: version ${document.version}`,
          description: deliver
            ? 'Delivered to the contractor automatically.'
            : newer > 0
              ? `Not delivered — superseded by a later version.`
              : 'Not delivered — the work order is cancelled or has no contractor.',
        });
        return { generated: true, deliver };
      });
    } catch (err) {
      await deleteObjectBestEffort(stored.storageKey);
      throw err;
    }
    if (!result.generated) {
      // A concurrent/duplicate execution already stored and recorded this
      // version; this execution's object is unreferenced.
      await deleteObjectBestEffort(stored.storageKey);
      return { outcome: 'ALREADY_GENERATED' as const };
    }
    if (result.deliver) {
      const delivery = await this.deliverIssuanceDocument(document.organisationId, null, documentId);
      return { outcome: 'GENERATED_AND_DELIVERED' as const, deliveryStatus: delivery.status };
    }
    return { outcome: 'GENERATED_NOT_DELIVERED' as const };
  }

  /** §20.4 — runner onFinalFailure: the version becomes FAILED with the
   * last error (actionable through retry-generation); staff are notified. */
  async onDocumentGenerationFinalFailure(documentId: string, lastError: string) {
    await this.prisma.$transaction(async (tx) => {
      const document = await tx.workOrderIssuanceDocument.findUnique({
        where: { id: documentId },
        include: { workOrder: { select: { propertyId: true, spaceId: true, title: true } } },
      });
      if (!document) return;
      const marked = await tx.workOrderIssuanceDocument.updateMany({
        where: { id: documentId, status: 'PENDING' },
        data: { status: 'FAILED', generationError: lastError.slice(0, 2000) },
      });
      if (marked.count === 0) return;
      await recordActivity(tx, {
        organisationId: document.organisationId,
        propertyId: document.workOrder.propertyId,
        spaceId: document.workOrder.spaceId,
        eventType: 'WORK_ORDER_DOCUMENT_GENERATION_FAILED',
        entityType: 'WorkOrder',
        entityId: document.workOrderId,
        title: `Revised work order document failed to generate: version ${document.version}`,
        description: lastError.slice(0, 500),
      });
      await notifyOrgStaff(tx, document.organisationId, {
        title: `Revised work order document failed to generate for ${document.workOrder.title}`,
        body: 'Retry generation from the work order’s formal issuance card.',
        entityType: 'WorkOrder',
        entityId: document.workOrderId,
      });
    });
  }

  /** §20.4 — POST .../issuance/documents/:documentId/retry-generation
   * (work_orders.issue). FAILED → PENDING and a fresh job (per-retry
   * idempotency key, so the original dead-lettered job never blocks it). */
  async retryDocumentGeneration(organisationId: string, auth: AuthContext, workOrderId: string, documentId: string) {
    await this.getOwned(organisationId, workOrderId);
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "work_orders" WHERE id = ${workOrderId} FOR UPDATE`;
      const document = await tx.workOrderIssuanceDocument.findFirst({ where: { id: documentId, organisationId, workOrderId } });
      if (!document) throw new NotFoundError('Issuance document not found');
      if (document.status !== 'FAILED') {
        throw new ConflictError(
          `Only a document whose generation failed can be retried — version ${document.version} is ${document.status.toLowerCase()}.`,
        );
      }
      const retryCount = document.generationRetryCount + 1;
      await tx.workOrderIssuanceDocument.update({
        where: { id: documentId },
        data: { status: 'PENDING', generationError: null, generationRetryCount: retryCount },
      });
      await enqueueJob(tx, {
        organisationId,
        jobType: 'WORK_ORDER_DOCUMENT_GENERATION',
        idempotencyKey: `wo-doc:${documentId}:retry-${retryCount}`,
        payload: { documentId },
        maxAttempts: WORK_ORDER_DOCUMENT_GENERATION_MAX_ATTEMPTS,
      });
      await recordActivity(tx, {
        organisationId,
        actorUserId: auth.userId,
        eventType: 'WORK_ORDER_DOCUMENT_GENERATED',
        entityType: 'WorkOrder',
        entityId: workOrderId,
        title: `Document generation retried: version ${document.version}`,
      });
    });
    return this.listIssuanceDocuments(organisationId, workOrderId);
  }

  /**
   * Sends (or resends) one formal issuance document to its work order's
   * contractor, recording the attempt unconditionally. actorUserId is null
   * for an automatic send (issuance, or a regenerated version's automatic
   * delivery) and set for a manager-triggered resend. Never throws on a
   * delivery failure — the delivery OUTCOME is what the recorded attempt row
   * is for. M6 final remediation (design doc §20.8): the email carries an
   * application link backed by a WorkOrderDocumentAccessToken minted for
   * this attempt and this exact document version — never a raw S3 URL.
   */
  async deliverIssuanceDocument(organisationId: string, actorUserId: string | null, documentId: string) {
    const document = await this.prisma.workOrderIssuanceDocument.findFirst({
      where: { id: documentId, organisationId },
      include: {
        workOrder: { include: { contractor: true, property: { select: { name: true } } } },
      },
    });
    if (!document) throw new NotFoundError('Issuance document not found');
    if (document.status !== 'GENERATED' || !document.storageKey) {
      throw new ConflictError(`Version ${document.version} of this document has not been generated, so it cannot be sent.`);
    }
    if (document.workOrder.status === 'CANCELLED') {
      throw new ConflictError('This work order is cancelled — its document can no longer be sent to the contractor.');
    }
    const contractor = document.workOrder.contractor;
    if (!contractor) throw new ConflictError('This work order has no contractor to deliver to');

    // Minted before the send so the emailed link is valid the moment it
    // arrives; linked to the attempt row once that exists.
    const rawToken = generateWorkOrderDocumentAccessToken();
    const token = await this.prisma.workOrderDocumentAccessToken.create({
      data: {
        organisationId,
        workOrderId: document.workOrderId,
        contractorId: contractor.id,
        documentId: document.id,
        tokenHash: hashWorkOrderDocumentAccessToken(rawToken),
        expiresAt: workOrderDocumentAccessTokenExpiresAt(),
      },
    });
    const accessLink = `${env.FRONTEND_URL}/external/work-order-documents/${rawToken}`;

    let status: 'SENT' | 'FAILED' | 'SUPPRESSED' = 'SENT';
    let failureReason: string | null = null;
    if (isEmailSendSuppressed()) {
      // The environment's kill switch (EMAIL_SEND_DISABLED / NODE_ENV=test)
      // means nothing leaves this process — recorded as SUPPRESSED, never
      // as SENT (design doc §7.2).
      status = 'SUPPRESSED';
      if (isDevLinkCaptureEnabled()) {
        // Local capture of the suppressed email's only actionable content,
        // development only, so the external access page can be exercised
        // without sending mail. Never in production or tests. M7 (design
        // §23.1): also requires the explicit DEV_EXTERNAL_LINK_CAPTURE=true
        // opt-in on a non-hosted deployment (fail-closed).
        logger.warn(
          { workOrderId: document.workOrderId, documentVersion: document.version, devCapturedAccessLink: accessLink },
          'Work order document email suppressed — dev-only capture of the contractor access link',
        );
      }
    } else {
      try {
        const versionLabel = document.version > 1 ? ` (revised — version ${document.version})` : '';
        await emailService.send({
          to: contractor.email,
          subject: `Work Order issued${versionLabel}: ${document.workOrder.title}`,
          html: `<p>A formal work order${versionLabel} has been issued to you for <strong>${document.workOrder.property.name}</strong>.</p><p><a href="${accessLink}">View the work order document</a></p><p>This secure link is for you only and is valid for ${WORK_ORDER_DOCUMENT_TOKEN_TTL_DAYS} days. It stops working if the work order is cancelled or reassigned.</p>`,
          text: `A formal work order${versionLabel} has been issued to you for ${document.workOrder.property.name}. View it here: ${accessLink} — this secure link is for you only and is valid for ${WORK_ORDER_DOCUMENT_TOKEN_TTL_DAYS} days. It stops working if the work order is cancelled or reassigned.`,
        });
      } catch (error) {
        status = 'FAILED';
        failureReason = error instanceof Error ? error.message : 'Unknown error';
        logger.error({ err: error, documentId }, 'Failed to deliver work order issuance document');
      }
    }

    await this.prisma.$transaction(async (tx) => {
      const attempt = await tx.workOrderIssuanceDeliveryAttempt.create({
        data: {
          organisationId,
          workOrderIssuanceDocumentId: document.id,
          documentVersion: document.version,
          recipientContractorId: contractor.id,
          recipientEmail: contractor.email,
          status,
          failureReason,
          performedByUserId: actorUserId,
        },
      });
      await tx.workOrderDocumentAccessToken.update({ where: { id: token.id }, data: { deliveryAttemptId: attempt.id } });
    });

    return { status, failureReason, documentId: document.id, documentVersion: document.version };
  }

  /** Every delivery attempt ever made for a work order's issuance
   * documents, newest first — each with the exact document version it
   * delivered and its access token's state (never the token itself). */
  async listIssuanceDeliveryAttempts(organisationId: string, workOrderId: string) {
    await this.getOwned(organisationId, workOrderId);
    const attempts = await this.prisma.workOrderIssuanceDeliveryAttempt.findMany({
      where: { organisationId, issuanceDocument: { workOrderId } },
      orderBy: { attemptedAt: 'desc' },
      include: {
        issuanceDocument: { select: { version: true } },
        accessToken: {
          select: { id: true, expiresAt: true, revokedAt: true, revokedReason: true, lastAccessedAt: true, accessCount: true },
        },
      },
    });
    return attempts.map((attempt) => ({
      ...attempt,
      documentId: attempt.workOrderIssuanceDocumentId,
      documentVersion: attempt.documentVersion,
      accessToken: attempt.accessToken ? accessTokenStateView(attempt.accessToken) : null,
    }));
  }

  /** §20.4 — current (latest GENERATED) / latest / pending / failed. Only a
   * PENDING or FAILED version NEWER than the current one counts as
   * "pending"/"failed": it means the current document is outdated. */
  private async readDocumentVersionState(organisationId: string, workOrderId: string) {
    const documents = await this.prisma.workOrderIssuanceDocument.findMany({
      where: { organisationId, workOrderId },
      orderBy: { version: 'desc' },
      select: { id: true, version: true, status: true },
    });
    const current = documents.find((d) => d.status === 'GENERATED') ?? null;
    const newer = documents.filter((d) => d.version > (current?.version ?? 0));
    return {
      documents,
      current,
      latestVersion: documents[0]?.version ?? null,
      currentVersion: current?.version ?? null,
      pendingVersion: newer.find((d) => d.status === 'PENDING')?.version ?? null,
      failedVersion: newer.find((d) => d.status === 'FAILED')?.version ?? null,
    };
  }

  /** Manual resend of the CURRENT (latest GENERATED) issuance document —
   * never creates a new work order, document or commitment, only another
   * delivery attempt. §20.4: refused while a newer version is PENDING or
   * FAILED, so an outdated document is never sent as the latest authorised
   * version. */
  async resendIssuanceDocument(organisationId: string, actorUserId: string, workOrderId: string) {
    const workOrder = await this.getOwned(organisationId, workOrderId);
    if (!workOrder.issuedDocumentVersion) {
      throw new ConflictError('This work order has not been issued yet');
    }
    const state = await this.readDocumentVersionState(organisationId, workOrderId);
    if (state.pendingVersion !== null) {
      throw new ConflictError(
        `A revised document (version ${state.pendingVersion}) is being prepared — resend once it has been generated; it is delivered automatically.`,
        { pendingVersion: state.pendingVersion, currentVersion: state.currentVersion },
        GovernanceErrorCode.REVISED_DOCUMENT_PENDING,
      );
    }
    if (state.failedVersion !== null) {
      throw new ConflictError(
        `The revised document (version ${state.failedVersion}) failed to generate — retry generation first; version ${state.currentVersion ?? '-'} is outdated.`,
        { failedVersion: state.failedVersion, currentVersion: state.currentVersion },
        GovernanceErrorCode.REVISED_DOCUMENT_FAILED,
      );
    }
    if (!state.current) throw new ConflictError('No generated document exists for this work order');
    return this.deliverIssuanceDocument(organisationId, actorUserId, state.current.id);
  }

  /** Every formal issuance document version for a work order, newest first,
   * with its generation status, plus which version is current and whether a
   * newer one is pending or failed (§20.4). */
  async listIssuanceDocuments(organisationId: string, workOrderId: string) {
    await this.getOwned(organisationId, workOrderId);
    const state = await this.readDocumentVersionState(organisationId, workOrderId);
    const documents = await this.prisma.workOrderIssuanceDocument.findMany({
      where: { organisationId, workOrderId },
      orderBy: { version: 'desc' },
      select: {
        id: true,
        version: true,
        status: true,
        createdAt: true,
        generatedAt: true,
        generationError: true,
        pdfSha256: true,
        pdfSizeBytes: true,
        generatedByUser: { select: { id: true, firstName: true, lastName: true } },
      },
    });
    return {
      latestVersion: state.latestVersion,
      currentVersion: state.currentVersion,
      pendingVersion: state.pendingVersion,
      failedVersion: state.failedVersion,
      documents: documents.map((d) => ({ ...d, isCurrent: d.version === state.currentVersion })),
    };
  }

  /** Staff download of any GENERATED version (historical versions stay
   * available to staff — §20.8). */
  async getIssuanceDocumentDownloadUrl(organisationId: string, workOrderId: string, documentId: string) {
    const document = await this.prisma.workOrderIssuanceDocument.findFirst({
      where: { id: documentId, organisationId, workOrderId },
      select: { storageKey: true, status: true, version: true },
    });
    if (!document) throw new NotFoundError('Issuance document not found');
    if (document.status !== 'GENERATED' || !document.storageKey) {
      throw new ConflictError(`Version ${document.version} has not been generated yet, so there is nothing to download.`);
    }
    return { url: await presignGet(document.storageKey, 300) };
  }

  /** §20.8 — staff view of the contractor access links minted for this
   * work order (never the token values). */
  async listDocumentAccessTokens(organisationId: string, workOrderId: string) {
    await this.getOwned(organisationId, workOrderId);
    const tokens = await this.prisma.workOrderDocumentAccessToken.findMany({
      where: { organisationId, workOrderId },
      orderBy: { createdAt: 'desc' },
      include: {
        document: { select: { version: true } },
        contractor: { select: { id: true, name: true, companyName: true } },
      },
    });
    return tokens.map((t) => ({
      ...accessTokenStateView(t),
      documentId: t.documentId,
      documentVersion: t.document.version,
      deliveryAttemptId: t.deliveryAttemptId,
      contractor: t.contractor,
      createdAt: t.createdAt,
    }));
  }

  /** §20.8 — staff revocation (work_orders.issue): one token, or every
   * active token of the work order when tokenId is omitted. */
  async revokeDocumentAccessTokens(organisationId: string, auth: AuthContext, workOrderId: string, tokenId?: string) {
    const workOrder = await this.getOwned(organisationId, workOrderId);
    if (tokenId) {
      const token = await this.prisma.workOrderDocumentAccessToken.findFirst({ where: { id: tokenId, organisationId, workOrderId } });
      if (!token) throw new NotFoundError('Access link not found');
    }
    const revokedCount = await this.prisma.$transaction(async (tx) => {
      const count = await revokeWorkOrderDocumentAccessTokens(tx, workOrderId, 'STAFF_REVOKED', auth.userId, tokenId);
      if (count > 0) {
        await recordActivity(tx, {
          organisationId,
          propertyId: workOrder.propertyId,
          spaceId: workOrder.spaceId,
          actorUserId: auth.userId,
          eventType: 'WORK_ORDER_DOCUMENT_ACCESS_REVOKED',
          entityType: 'WorkOrder',
          entityId: workOrderId,
          title: `Contractor document link${count === 1 ? '' : 's'} revoked (${count})`,
        });
      }
      return count;
    });
    return { revokedCount };
  }

  /**
   * Records the contractor's acknowledgement as a manager-entered fact
   * (design doc §3.4 — no contractor portal exists for a digital one).
   * Recorded once and never overwritten: the guarded updateMany makes a
   * concurrent second recording a 409 rather than a silent overwrite.
   */
  async recordAcknowledgement(
    organisationId: string,
    auth: AuthContext,
    workOrderId: string,
    input: AcknowledgeWorkOrderInput,
  ) {
    const workOrder = await this.getOwned(organisationId, workOrderId);
    if (!workOrder.issuedAt || workOrder.status === 'CANCELLED') {
      throw new ConflictError('Only an issued, non-cancelled work order can be acknowledged');
    }
    const acknowledgedAt = input.acknowledgedAt ?? new Date();
    if (acknowledgedAt.getTime() > Date.now()) {
      throw new ValidationError('The acknowledgement date cannot be in the future');
    }
    if (acknowledgedAt.getTime() < workOrder.issuedAt.getTime()) {
      throw new ValidationError('The acknowledgement date cannot be before the work order was issued');
    }
    await this.prisma.$transaction(async (tx) => {
      const result = await tx.workOrder.updateMany({
        where: { id: workOrderId, organisationId, acknowledgedAt: null },
        data: { acknowledgedAt, acknowledgedMethod: input.method, acknowledgedByUserId: auth.userId },
      });
      if (result.count === 0) {
        throw new ConflictError('The contractor’s acknowledgement has already been recorded');
      }
      await recordActivity(tx, {
        organisationId,
        propertyId: workOrder.propertyId,
        spaceId: workOrder.spaceId,
        actorUserId: auth.userId,
        eventType: 'WORK_ORDER_ACKNOWLEDGED',
        entityType: 'WorkOrder',
        entityId: workOrder.id,
        title: `Contractor acknowledged work order: ${workOrder.title}`,
        description: input.method,
      });
    });
    return this.getOwned(organisationId, workOrderId);
  }

  /**
   * §12, revised by the M6 final remediation (design doc §20.7) —
   * cancellation with an explicit obligation assessment. Never treats
   * consumedAmount = 0 as proof that no contractual obligations remain:
   *  - No commitment, or nothing outstanding: a reason only.
   *  - An OPEN commitment with outstanding > 0 (issued work, or a legacy
   *    manual commitment on a not-yet-issued work order): the caller must
   *    assess work performed, contractor cancellation charges, materials
   *    and other obligations. Retained = their sum (0 ≤ retained ≤
   *    outstanding; consumed amounts are already outside outstanding, so
   *    the recognised floor holds by construction). Release = outstanding −
   *    retained, computed here. The retained amount stays outstanding on
   *    the still-OPEN commitment, flagged for M7 invoice matching.
   * Authority: work_orders.manage (route); plus work_orders.issue once the
   * work order is issued or has a commitment (§20.1 — a facility manager
   * holds work_orders.manage but must not cancel an issued work order);
   * plus financials.manage AND financials.approve for any release > 0 —
   * without them the manager can still cancel with full retention.
   * Nothing is ever deleted; the assessment row is insert-only.
   */
  async cancelWorkOrder(organisationId: string, auth: AuthContext, workOrderId: string, input: CancelWorkOrderInput) {
    const actorUserId = auth.userId;
    const workOrder = await this.getOwned(organisationId, workOrderId);
    const allowed = VALID_TRANSITIONS[workOrder.status];
    if (!allowed.includes('CANCELLED')) {
      throw new ConflictError(`Cannot cancel a work order in ${formatStatusLabel(workOrder.status)} status`);
    }
    const hasCommitment = (await this.prisma.purchaseCommitment.count({ where: { workOrderId } })) > 0;
    if ((workOrder.issuedAt || hasCommitment) && !(await this.authz.can(auth, 'work_orders.issue', workOrder.propertyId))) {
      throw new ForbiddenError(
        'Cancelling an issued work order, or one with a purchase commitment, requires work_orders.issue.',
        undefined,
        GovernanceErrorCode.CANCELLATION_REQUIRES_ISSUE_AUTHORITY,
      );
    }

    const cancelled = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "work_orders" WHERE id = ${workOrderId} FOR UPDATE`;
      const locked = await tx.workOrder.findUniqueOrThrow({ where: { id: workOrderId }, select: { status: true } });
      if (!VALID_TRANSITIONS[locked.status].includes('CANCELLED')) {
        throw new ConflictError(`Cannot cancel a work order in ${formatStatusLabel(locked.status)} status`);
      }

      const commitment = await tx.purchaseCommitment.findUnique({ where: { workOrderId } });
      let outstanding = new Prisma.Decimal(0);
      if (commitment) {
        await tx.$queryRaw`SELECT id FROM "purchase_commitments" WHERE id = ${commitment.id} FOR UPDATE`;
        const fresh = await tx.purchaseCommitment.findUniqueOrThrow({ where: { id: commitment.id } });
        if (fresh.status === 'OPEN') {
          outstanding = fresh.committedAmount.minus(fresh.consumedAmount).minus(fresh.releasedAmount);
        }
      }
      const assessmentRequired = commitment !== null && outstanding.greaterThan(0);

      let assessmentSummary = '';
      if (!assessmentRequired && input.obligationAssessment) {
        throw new ValidationError(
          'This work order has no outstanding purchase commitment — cancel it with a reason only, without an obligation assessment.',
        );
      }
      if (assessmentRequired) {
        if (!input.obligationAssessment) {
          throw new ValidationError(
            `This work order has an outstanding purchase commitment of ${money(outstanding)} ${commitment!.currencyCode}. ` +
              'Assess the remaining contractual obligations (work performed, cancellation charges, materials, other obligations — all zero if none remain) before cancelling.',
            { outstandingAmount: money(outstanding), currencyCode: commitment!.currencyCode },
            GovernanceErrorCode.OBLIGATION_ASSESSMENT_REQUIRED,
          );
        }
        const assessment = await this.recordCancellationAssessment(
          tx,
          organisationId,
          auth,
          workOrder,
          commitment!,
          outstanding,
          input.obligationAssessment,
          input.reason,
        );
        // M7 (design §18.3) — no assessment amounts in the activity text;
        // they stay on PURCHASE_COMMITMENT_RELEASED (financials.view).
        assessmentSummary = assessment.retainedForInvoiceMatching
          ? ' · obligations assessed (amount retained for invoice matching)'
          : ' · obligations assessed (nothing retained)';
        // M7 B3b (design §20) — "outstanding obligations" in-app notice to
        // finance staff (OWNER/ADMIN) when an amount stays retained.
        if (assessment.retainedForInvoiceMatching) {
          await notifyOrgStaff(
            tx,
            organisationId,
            {
              title: `Outstanding obligations retained: ${workOrder.title}`,
              body: `${money(assessment.retainedAmount)} ${commitment!.currencyCode} retained for invoice matching after cancellation.`,
              entityType: 'WorkOrder',
              entityId: workOrder.id,
            },
            { excludeUserId: actorUserId },
          );
        }
      }

      await tx.workOrder.update({
        where: { id: workOrderId },
        data: {
          status: 'CANCELLED',
          cancellationReason: input.reason,
          cancelledAt: new Date(),
          cancelledByUserId: actorUserId,
        },
      });

      // §20.8 — every contractor access link dies with the work order, in
      // the same commit as the cancellation.
      await revokeWorkOrderDocumentAccessTokens(tx, workOrderId, 'CANCELLED', actorUserId);
      // M7 (design §8.1) — every contractor submission link too; staff may
      // then issue an invoice-only link for retained obligations.
      await revokeWorkOrderSubmissionTokens(tx, workOrderId, 'CANCELLED', actorUserId);

      await recordActivity(tx, {
        organisationId,
        propertyId: workOrder.propertyId,
        spaceId: workOrder.spaceId,
        actorUserId,
        eventType: 'WORK_ORDER_CANCELLED',
        entityType: 'WorkOrder',
        entityId: workOrder.id,
        title: `Work order cancelled: ${workOrder.title}`,
        description: `${input.reason}${assessmentSummary}`,
      });

      if (workOrder.maintenanceRequestId) {
        const request = await tx.maintenanceRequest.findUnique({
          where: { id: workOrder.maintenanceRequestId },
          select: { id: true, title: true, reportedByUserId: true },
        });
        if (request?.reportedByUserId) {
          await notifyUser(tx, {
            organisationId,
            userId: request.reportedByUserId,
            title: `Your request '${request.title}': work order cancelled`,
            entityType: 'MaintenanceRequest',
            entityId: request.id,
          });
        }
      }

      return tx.workOrder.findUniqueOrThrow({ where: { id: workOrderId }, include: workOrderInclude });
    });

    const canViewFinancials = await this.authz.can(auth, 'financials.view', cancelled.propertyId);
    return canViewFinancials ? cancelled : stripFinancialAllocation(cancelled);
  }

  /** §20.7 — validates the assessment, persists it (insert-only), and
   * releases the server-computed unused amount, all inside the caller's
   * cancellation transaction with the commitment row already locked. */
  private async recordCancellationAssessment(
    tx: Prisma.TransactionClient,
    organisationId: string,
    auth: AuthContext,
    workOrder: { id: string; propertyId: string },
    commitment: { id: string; currencyCode: string },
    outstanding: Prisma.Decimal,
    input: ObligationAssessmentInput,
    cancellationReason: string,
  ) {
    const workPerformed = new Prisma.Decimal(input.workPerformedAmount);
    const cancellationCharges = new Prisma.Decimal(input.cancellationChargesAmount);
    const materials = new Prisma.Decimal(input.materialsAmount);
    const otherObligations = new Prisma.Decimal(input.otherObligationsAmount);
    if (otherObligations.greaterThan(0) && !input.otherObligationsDescription) {
      throw new ValidationError('Describe the other outstanding obligations you are retaining an amount for.');
    }
    const retained = workPerformed.plus(cancellationCharges).plus(materials).plus(otherObligations);
    if (retained.greaterThan(outstanding)) {
      throw new ValidationError(
        `The assessed obligations (${money(retained)}) exceed the outstanding commitment (${money(outstanding)} ${commitment.currencyCode}).`,
        { outstandingAmount: money(outstanding), retainedAmount: money(retained) },
      );
    }
    const release = outstanding.minus(retained);
    if (input.expectedReleaseAmount !== undefined && !new Prisma.Decimal(input.expectedReleaseAmount).equals(release)) {
      throw new ConflictError(
        `The outstanding commitment changed since this assessment was prepared: the release would now be ${money(release)}, not ${money(new Prisma.Decimal(input.expectedReleaseAmount))}. Review the assessment and try again.`,
        { outstandingAmount: money(outstanding), releaseAmount: money(release) },
      );
    }
    if (release.greaterThan(0)) {
      const [canManage, canApprove] = await Promise.all([
        this.authz.can(auth, 'financials.manage', workOrder.propertyId),
        this.authz.can(auth, 'financials.approve', workOrder.propertyId),
      ]);
      if (!canManage || !canApprove) {
        throw new ForbiddenError(
          `Releasing ${money(release)} of the purchase commitment requires financials.manage and financials.approve. You can still cancel with the full outstanding amount retained (release 0).`,
          { releaseAmount: money(release) },
          GovernanceErrorCode.COMMITMENT_RELEASE_REQUIRES_FINANCIAL_APPROVAL,
        );
      }
    }

    const assessment = await tx.workOrderCancellationAssessment.create({
      data: {
        organisationId,
        propertyId: workOrder.propertyId,
        workOrderId: workOrder.id,
        purchaseCommitmentId: commitment.id,
        currencyCode: commitment.currencyCode,
        outstandingBeforeAmount: outstanding,
        workPerformedAmount: workPerformed,
        workPerformedNotes: input.workPerformedNotes ?? null,
        cancellationChargesAmount: cancellationCharges,
        cancellationChargesNotes: input.cancellationChargesNotes ?? null,
        materialsAmount: materials,
        materialsNotes: input.materialsNotes ?? null,
        otherObligationsAmount: otherObligations,
        otherObligationsDescription: input.otherObligationsDescription ?? null,
        assessmentNotes: input.assessmentNotes ?? null,
        retainedAmount: retained,
        releasedAmount: release,
        retainedForInvoiceMatching: retained.greaterThan(0),
        assessedByUserId: auth.userId,
      },
    });

    if (release.greaterThan(0)) {
      await this.purchaseCommitments.releaseCommitmentWithinTransaction(
        tx,
        organisationId,
        auth,
        commitment.id,
        {
          amount: release.toFixed(2),
          reason: `Work order cancelled — unused commitment released after obligation assessment (retained ${money(retained)}): ${cancellationReason}`,
        },
        { source: { sourceType: 'WORK_ORDER_CANCELLATION', sourceId: assessment.id } },
      );
    }
    return assessment;
  }

  /** §20.7 — the cancellation obligation assessment, or null when the work
   * order was cancelled without one (no outstanding commitment) or is not
   * cancelled. Route-gated by financials.view: these are internal financial
   * figures, deliberately not embedded in the work-order payload. */
  async getCancellationAssessment(organisationId: string, workOrderId: string) {
    await this.getOwned(organisationId, workOrderId);
    const assessment = await this.prisma.workOrderCancellationAssessment.findFirst({
      where: { organisationId, workOrderId },
      include: { assessedByUser: { select: { id: true, firstName: true, lastName: true } } },
    });
    if (!assessment) return null;
    return {
      id: assessment.id,
      workOrderId: assessment.workOrderId,
      purchaseCommitmentId: assessment.purchaseCommitmentId,
      currencyCode: assessment.currencyCode,
      outstandingBeforeAmount: money(assessment.outstandingBeforeAmount),
      workPerformedAmount: money(assessment.workPerformedAmount),
      workPerformedNotes: assessment.workPerformedNotes,
      cancellationChargesAmount: money(assessment.cancellationChargesAmount),
      cancellationChargesNotes: assessment.cancellationChargesNotes,
      materialsAmount: money(assessment.materialsAmount),
      materialsNotes: assessment.materialsNotes,
      otherObligationsAmount: money(assessment.otherObligationsAmount),
      otherObligationsDescription: assessment.otherObligationsDescription,
      assessmentNotes: assessment.assessmentNotes,
      retainedAmount: money(assessment.retainedAmount),
      releasedAmount: money(assessment.releasedAmount),
      retainedForInvoiceMatching: assessment.retainedForInvoiceMatching,
      assessedBy: assessment.assessedByUser,
      assessedAt: assessment.assessedAt.toISOString(),
    };
  }
}
