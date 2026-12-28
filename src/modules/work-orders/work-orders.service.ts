import { Prisma, type PrismaClient, type WorkOrderStatus } from '@prisma/client';
import { recordActivity } from '../activity/activity.js';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../errors/AppError.js';
import type { PaginatedResult } from '../../lib/pagination.js';
import { withPublicReference } from '../../lib/public-reference.js';
import { putObjectBytes, presignGet } from '../../lib/s3.js';
import { generateWorkOrderIssuanceDocument, type WorkOrderIssuanceDocumentInput } from '../../lib/workOrderIssuanceDocument.js';
import { emailService, isEmailSendSuppressed } from '../../lib/email.js';
import { logger } from '../../lib/logger.js';
import { ContractorsService } from '../contractors/contractors.service.js';
import { ContractorEligibilityService } from '../contractors/compliance/eligibility.service.js';
import { AuthorizationService } from '../authorization/authorization.service.js';
import type { AuthContext } from '../../middlewares/auth.middleware.js';
import { notifyUser } from '../notifications/notifications.js';
import { canReleaseWorkOrder, deriveWorkflowResult } from '../quotes/workflow-result.js';
import { ApprovalPolicyService } from '../approval-policy/approval-policy.service.js';
import { BudgetAvailabilityService } from '../financials/budget-availability.service.js';
import { PurchaseCommitmentService } from '../financials/purchase-commitment.service.js';
import { WorkOrderVariationsService } from './work-order-variations.service.js';
import type {
  AcknowledgeWorkOrderInput,
  AssignContractorInput,
  CancelWorkOrderInput,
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
const VALID_TRANSITIONS: Record<WorkOrderStatus, WorkOrderStatus[]> = {
  DRAFT: ['READY', 'CANCELLED'],
  READY: ['ISSUED', 'SCHEDULED', 'CANCELLED'],
  ISSUED: ['SCHEDULED', 'CANCELLED'],
  SCHEDULED: ['IN_PROGRESS', 'CANCELLED'],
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

function formatStatusLabel(status: string): string {
  return status
    .toLowerCase()
    .split('_')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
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
  ): Promise<PaginatedResult<Prisma.WorkOrderGetPayload<{ include: typeof workOrderInclude }>>> {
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
    const visibleItems = items.map((item) =>
      financialsAccessible === 'ALL' || financialsAccessible.includes(item.propertyId)
        ? item
        : stripFinancialAllocation(item),
    );

    return { items: visibleItems, page: query.page, pageSize: query.pageSize, total };
  }

  async getById(organisationId: string, auth: AuthContext, workOrderId: string) {
    const workOrder = await this.getOwned(organisationId, workOrderId);
    const canViewFinancials = await this.authz.can(auth, 'financials.view', workOrder.propertyId);
    return canViewFinancials ? workOrder : stripFinancialAllocation(workOrder);
  }

  async findByMaintenanceRequestId(organisationId: string, auth: AuthContext, maintenanceRequestId: string) {
    const workOrder = await this.prisma.workOrder.findFirst({
      where: { organisationId, maintenanceRequestId, status: { not: 'CANCELLED' } },
      include: workOrderInclude,
    });
    if (!workOrder) return workOrder;
    const canViewFinancials = await this.authz.can(auth, 'financials.view', workOrder.propertyId);
    return canViewFinancials ? workOrder : stripFinancialAllocation(workOrder);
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

  async updateCost(organisationId: string, workOrderId: string, input: UpdateCostInput) {
    await this.getOwned(organisationId, workOrderId);
    return this.prisma.$transaction(async (tx) => {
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
  private async describeQuoteRevision(quoteId: string): Promise<string> {
    let depth = 0;
    let currentId: string | null = quoteId;
    while (currentId) {
      const row: { previousQuoteId: string | null } | null = await this.prisma.contractorQuote.findUnique({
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
    const quote = await this.prisma.contractorQuote.findUnique({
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
  ) {
    // §8 — the real amount to commit/print is the current authorised
    // total (original amount + every APPROVED variation), never the
    // quote's own amount in isolation — a variation can legitimately be
    // recorded (and approved) before issuance, since WorkOrderVariationsService.create
    // only ever blocks on a CANCELLED work order, not on status < ISSUED.
    const commercialSummary = await this.variations.getCommercialSummary(organisationId, workOrder.id);

    const organisation = await this.prisma.organisation.findUniqueOrThrow({
      where: { id: organisationId },
      select: { name: true },
    });
    const property = await this.prisma.property.findUniqueOrThrow({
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
    const financialConfiguration = await this.prisma.financialConfiguration.findUnique({
      where: { propertyId: workOrder.propertyId },
      select: { defaultWorkOrderConditions: true },
    });
    const attachments = governingQuote
      ? await this.prisma.contractorQuoteAttachment.findMany({
          where: { contractorQuoteId: governingQuote.id, status: 'ACTIVE' },
          select: { fileName: true },
        })
      : [];
    const revisionLabel = governingQuote ? await this.describeQuoteRevision(governingQuote.id) : null;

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
    input: IssueWorkOrderInput,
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
      siteContactName: input.siteContactName ?? workOrder.siteContactName ?? null,
      siteAccessInstructions: input.siteAccessInstructions ?? workOrder.siteAccessInstructions ?? null,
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
   * Read-only dry run of issueWorkOrder — same checks, same document
   * content, zero writes (no status change, no document/commitment
   * created). Powers the frontend's "formal preview" (design doc §14)
   * before a manager commits to issuing.
   */
  async previewIssuance(organisationId: string, auth: AuthContext, workOrderId: string) {
    const workOrder = await this.getOwned(organisationId, workOrderId);
    const prepared = await this.prepareIssuance(organisationId, workOrder);
    const issuer = await this.prisma.user.findUniqueOrThrow({
      where: { id: auth.userId },
      select: { firstName: true, lastName: true },
    });
    const document = this.buildIssuanceDocumentInput(
      workOrder,
      prepared,
      {},
      `${issuer.firstName} ${issuer.lastName}`,
      new Date(),
    );
    return { document, commercialSummary: prepared.commercialSummary, eligibility: prepared.eligibility };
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
    // transactional with Postgres (see design doc §9), so the DB write
    // below is the one atomic commit point; a failure generating/
    // uploading the PDF simply never reaches it, leaving nothing to roll
    // back. An upload that succeeds but is followed by a failed
    // transaction (e.g. a budget override is required) leaves one
    // harmless, never-referenced object in S3 — acceptable, exactly like
    // every other presigned-upload flow in this codebase tolerates an
    // orphaned object when its own registration step never completes.
    const nextVersion = (workOrder.issuedDocumentVersion ?? 0) + 1;
    const { bytes } = await generateWorkOrderIssuanceDocument(documentInput);
    const storageKey = `work-order-issuance/${organisationId}/${workOrderId}/v${nextVersion}.pdf`;
    await putObjectBytes(storageKey, Buffer.from(bytes), 'application/pdf');

    const { documentId } = await this.prisma.$transaction(async (tx) => {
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

      await tx.workOrder.update({
        where: { id: workOrderId },
        data: {
          status: 'ISSUED',
          issuedAt: issuanceDate,
          issuedByUserId: auth.userId,
          issuedDocumentVersion: nextVersion,
          siteContactName: documentInput.siteContactName ?? undefined,
          siteAccessInstructions: documentInput.siteAccessInstructions ?? undefined,
        },
      });

      const document = await tx.workOrderIssuanceDocument.create({
        data: {
          organisationId,
          workOrderId,
          version: nextVersion,
          storageKey,
          snapshot: documentInput as unknown as Prisma.InputJsonValue,
          generatedByUserId: auth.userId,
        },
      });

      // §8 — only for a work order with a real financial allocation
      // (client's "applicable financial properties") and a non-zero
      // authorised total; a general-property or genuinely free work order
      // issues with no commitment at all, exactly as before M6. If a
      // commitment already exists (e.g. created manually in advance via
      // M2's own endpoint — see PurchaseCommitmentService's own doc
      // comment on why that guard is intentionally left unchanged), this
      // never creates a second one (the schema's own one-per-work-order
      // uniqueness would reject it); instead it reconciles the existing
      // commitment's amount to the now-authoritative authorisedTotal, so a
      // manual pre-issuance commitment can never silently under- or
      // over-represent the actual authorised spend once issuance resolves
      // the real figure.
      const authorisedTotal = new Prisma.Decimal(prepared.commercialSummary.authorisedTotal);
      const hasFinancialAllocation = Boolean(
        workOrder.maintenanceRequest?.financialFundId || workOrder.maintenanceRequest?.financialBudgetLineId,
      );
      let commitmentCreated = false;
      let commitmentReconciled = false;
      if (hasFinancialAllocation && authorisedTotal.greaterThan(0)) {
        const existingCommitment = await tx.purchaseCommitment.findUnique({ where: { workOrderId } });
        if (!existingCommitment) {
          await this.purchaseCommitments.createCommitmentWithinTransaction(tx, organisationId, auth, {
            workOrderId,
            financialBudgetLineId: workOrder.maintenanceRequest?.financialBudgetLineId ?? undefined,
            financialFundId: workOrder.maintenanceRequest?.financialFundId ?? undefined,
            amount: authorisedTotal.toString(),
            overrideReason: input.overrideReason,
          });
          commitmentCreated = true;
        } else {
          const deltaAmount = authorisedTotal.minus(existingCommitment.committedAmount);
          if (!deltaAmount.isZero() && existingCommitment.status === 'OPEN') {
            await this.purchaseCommitments.adjustCommitmentWithinTransaction(tx, organisationId, auth, existingCommitment.id, {
              deltaAmount: deltaAmount.toString(),
              reason: `Reconciled to the authorised total at Work Order issuance (was pre-existing manual commitment).`,
              overrideReason: input.overrideReason,
            });
            commitmentReconciled = true;
          }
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
        description: `${workOrder.contractor!.name} · ${authorisedTotal.toFixed(2)} ${workOrder.currencyCode}${commitmentCreated ? ' · commitment created' : ''}${commitmentReconciled ? ' · existing commitment reconciled to authorised total' : ''}`,
      });

      return { documentId: document.id };
    });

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
   * Design doc §6.3/§11 — once issued, a material change to the authorised
   * terms (today: a variation approved post-issuance) produces a NEW
   * document version (N+1) reflecting the revised total; version N is
   * never modified. Generation is automatic; re-delivery to the contractor
   * stays a manager decision via the resend action (§17 item 1).
   *
   * Called by WorkOrderVariationsService AFTER its authorising transaction
   * has committed — S3 is never transactional with Postgres, so the
   * variation/commitment change is the authoritative commit and this is a
   * best-effort follow-up: a failure here is logged and leaves the previous
   * version current (the variation itself is never rolled back). Values
   * only known at issuance time (commencement/completion dates,
   * conditions) are carried forward from the previous version's snapshot.
   * Returns the new version number, or null when nothing was generated.
   */
  async regenerateIssuanceDocument(
    organisationId: string,
    actorUserId: string | null,
    workOrderId: string,
  ): Promise<number | null> {
    const workOrder = await this.getOwned(organisationId, workOrderId);
    if (!workOrder.issuedAt || !workOrder.issuedDocumentVersion || workOrder.status === 'CANCELLED') {
      return null;
    }
    const previous = await this.prisma.workOrderIssuanceDocument.findFirstOrThrow({
      where: { organisationId, workOrderId, version: workOrder.issuedDocumentVersion },
      select: { snapshot: true, generatedByUserId: true },
    });
    const previousSnapshot = previous.snapshot as unknown as WorkOrderIssuanceDocumentInput;
    const content = await this.loadIssuanceContent(organisationId, workOrder, this.governingQuote(workOrder));
    const generatedBy = actorUserId
      ? await this.prisma.user.findUnique({ where: { id: actorUserId }, select: { firstName: true, lastName: true } })
      : null;
    const documentInput: WorkOrderIssuanceDocumentInput = {
      ...this.buildIssuanceDocumentInput(
        workOrder,
        content,
        {},
        generatedBy ? `${generatedBy.firstName} ${generatedBy.lastName}` : previousSnapshot.issuedByName,
        new Date(),
      ),
      commencementDate: previousSnapshot.commencementDate ?? null,
      completionDate: previousSnapshot.completionDate ?? null,
      conditions: previousSnapshot.conditions ?? content.financialConfiguration?.defaultWorkOrderConditions ?? null,
    };

    const nextVersion = workOrder.issuedDocumentVersion + 1;
    const { bytes } = await generateWorkOrderIssuanceDocument(documentInput);
    const storageKey = `work-order-issuance/${organisationId}/${workOrderId}/v${nextVersion}.pdf`;
    await putObjectBytes(storageKey, Buffer.from(bytes), 'application/pdf');

    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "work_orders" WHERE id = ${workOrderId} FOR UPDATE`;
      const fresh = await tx.workOrder.findUniqueOrThrow({
        where: { id: workOrderId },
        select: { issuedDocumentVersion: true, status: true },
      });
      // A concurrent regeneration already took this version number — the
      // loser's uploaded object is left unreferenced (same tolerance as
      // issueWorkOrder's own pre-transaction upload).
      if (fresh.issuedDocumentVersion !== workOrder.issuedDocumentVersion || fresh.status === 'CANCELLED') {
        return null;
      }
      await tx.workOrder.update({ where: { id: workOrderId }, data: { issuedDocumentVersion: nextVersion } });
      await tx.workOrderIssuanceDocument.create({
        data: {
          organisationId,
          workOrderId,
          version: nextVersion,
          storageKey,
          snapshot: documentInput as unknown as Prisma.InputJsonValue,
          // System-triggered regeneration (e.g. a WaslSign signature callback
          // or committee decision completing the variation) has no acting
          // user — attributed to the previous version's author instead.
          generatedByUserId: actorUserId ?? previous.generatedByUserId,
        },
      });
      return nextVersion;
    });
  }

  /**
   * Sends (or resends) one formal issuance document to its work order's
   * contractor, recording the attempt unconditionally. actorUserId is
   * null for the automatic send issueWorkOrder triggers immediately after
   * issuance, and set for a manager-triggered resend (design doc §7 —
   * "distinguish formal issuance from successful delivery" / "clear retry
   * action"). Never throws on a delivery failure — the caller (issuance
   * itself, or the resend endpoint) always gets a normal response either
   * way; the delivery OUTCOME is what the recorded attempt row is for.
   */
  async deliverIssuanceDocument(organisationId: string, actorUserId: string | null, documentId: string) {
    const document = await this.prisma.workOrderIssuanceDocument.findFirst({
      where: { id: documentId, organisationId },
      include: {
        workOrder: { include: { contractor: true, property: { select: { name: true } } } },
      },
    });
    if (!document) throw new NotFoundError('Issuance document not found');
    const contractor = document.workOrder.contractor;
    if (!contractor) throw new ConflictError('This work order has no contractor to deliver to');

    let status: 'SENT' | 'FAILED' | 'SUPPRESSED' = 'SENT';
    let failureReason: string | null = null;
    if (isEmailSendSuppressed()) {
      // The environment's kill switch (EMAIL_SEND_DISABLED / NODE_ENV=test)
      // means nothing leaves this process — recorded as SUPPRESSED, never
      // as SENT, so the attempt history never claims a send that did not
      // happen (design doc §7.2).
      status = 'SUPPRESSED';
    } else {
      try {
        // A presigned read link, exactly like every other document this
        // codebase hands a contractor/resident (see lib/s3.ts's own doc
        // comment on why the backend never attaches raw bytes to an email —
        // SendEmailInput has no attachment primitive at all today, and
        // adding one purely for this would be new infra the design doc's
        // §9 says to avoid without a demonstrated gap).
        const downloadUrl = await presignGet(document.storageKey, 7 * 24 * 60 * 60);
        await emailService.send({
          to: contractor.email,
          subject: `Work Order issued: ${document.workOrder.title}`,
          html: `<p>A formal work order has been issued to you for <strong>${document.workOrder.property.name}</strong>.</p><p><a href="${downloadUrl}">View the work order document</a> (link valid for 7 days).</p>`,
          text: `A formal work order has been issued to you for ${document.workOrder.property.name}. View it here: ${downloadUrl} (link valid for 7 days).`,
        });
      } catch (error) {
        status = 'FAILED';
        failureReason = error instanceof Error ? error.message : 'Unknown error';
        logger.error({ err: error, documentId }, 'Failed to deliver work order issuance document');
      }
    }

    await this.prisma.workOrderIssuanceDeliveryAttempt.create({
      data: {
        organisationId,
        workOrderIssuanceDocumentId: document.id,
        recipientContractorId: contractor.id,
        recipientEmail: contractor.email,
        status,
        failureReason,
        performedByUserId: actorUserId,
      },
    });

    return { status, failureReason };
  }

  /** Every delivery attempt ever made for a work order's issuance
   * documents, newest first — powers the frontend's delivery status/
   * resend history (design doc §7/§14). */
  async listIssuanceDeliveryAttempts(organisationId: string, workOrderId: string) {
    await this.getOwned(organisationId, workOrderId);
    return this.prisma.workOrderIssuanceDeliveryAttempt.findMany({
      where: { organisationId, issuanceDocument: { workOrderId } },
      orderBy: { attemptedAt: 'desc' },
      include: { issuanceDocument: { select: { version: true } } },
    });
  }

  /** Manual resend of the CURRENT (highest-version) issuance document —
   * never creates a new work order or commitment (design doc §7 — "retry
   * must not create another work order/commitment"), only another
   * delivery attempt row against the same document. */
  async resendIssuanceDocument(organisationId: string, actorUserId: string, workOrderId: string) {
    const workOrder = await this.getOwned(organisationId, workOrderId);
    if (!workOrder.issuedDocumentVersion) {
      throw new ConflictError('This work order has not been issued yet');
    }
    const document = await this.prisma.workOrderIssuanceDocument.findFirstOrThrow({
      where: { organisationId, workOrderId, version: workOrder.issuedDocumentVersion },
    });
    return this.deliverIssuanceDocument(organisationId, actorUserId, document.id);
  }

  /** Every formal issuance document version for a work order, newest first. */
  async listIssuanceDocuments(organisationId: string, workOrderId: string) {
    await this.getOwned(organisationId, workOrderId);
    return this.prisma.workOrderIssuanceDocument.findMany({
      where: { organisationId, workOrderId },
      orderBy: { version: 'desc' },
      select: {
        id: true,
        version: true,
        generatedAt: true,
        generatedByUser: { select: { id: true, firstName: true, lastName: true } },
      },
    });
  }

  async getIssuanceDocumentDownloadUrl(organisationId: string, workOrderId: string, documentId: string) {
    const document = await this.prisma.workOrderIssuanceDocument.findFirst({
      where: { id: documentId, organisationId, workOrderId },
      select: { storageKey: true },
    });
    if (!document) throw new NotFoundError('Issuance document not found');
    return { url: await presignGet(document.storageKey, 300) };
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
   * §12 — cancellation + commitment release. Distinguishes:
   *  - pre-issuance (DRAFT/READY): no commitment exists yet, nothing to
   *    release.
   *  - post-issuance, no work started (ISSUED): the full outstanding
   *    commitment is normally releasable.
   *  - work already started/partially consumed (SCHEDULED/IN_PROGRESS)
   *    or invoices already exist (consumedAmount > 0 — M7 invoice
   *    matching will be the only thing that ever sets this above zero):
   *    only the UNUSED portion (outstanding, after consumedAmount) may
   *    ever be released — releaseCommitmentWithinTransaction's own
   *    "would release more than outstanding" guard already enforces the
   *    ceiling; releaseCommitmentAmount is never auto-computed here
   *    (never silently "release everything") precisely so a caller must
   *    explicitly state how much of the exposure they believe is now
   *    unused, with that amount still capped by the service itself.
   * A historical WorkOrder/PurchaseCommitment row is never deleted —
   * cancellation only ever changes status + releases unused headroom,
   * preserving the full append-only audit trail (design doc §12).
   */
  async cancelWorkOrder(organisationId: string, auth: AuthContext, workOrderId: string, input: CancelWorkOrderInput) {
    const actorUserId = auth.userId;
    const workOrder = await this.getOwned(organisationId, workOrderId);
    const allowed = VALID_TRANSITIONS[workOrder.status];
    if (!allowed.includes('CANCELLED')) {
      throw new ConflictError(`Cannot cancel a work order in ${formatStatusLabel(workOrder.status)} status`);
    }
    // The route only requires work_orders.manage; releasing committed funds
    // needs the same financials.manage the standalone release endpoint does.
    if (input.releaseCommitmentAmount && !(await this.authz.can(auth, 'financials.manage', workOrder.propertyId))) {
      throw new ForbiddenError('Releasing a purchase commitment requires financials.manage.');
    }

    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "work_orders" WHERE id = ${workOrderId} FOR UPDATE`;
      const locked = await tx.workOrder.findUniqueOrThrow({ where: { id: workOrderId }, select: { status: true } });
      if (!VALID_TRANSITIONS[locked.status].includes('CANCELLED')) {
        throw new ConflictError(`Cannot cancel a work order in ${formatStatusLabel(locked.status)} status`);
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

      const commitment = await tx.purchaseCommitment.findUnique({ where: { workOrderId } });
      if (commitment && commitment.status === 'OPEN' && input.releaseCommitmentAmount) {
        await this.purchaseCommitments.releaseCommitmentWithinTransaction(
          tx,
          organisationId,
          auth,
          commitment.id,
          { amount: input.releaseCommitmentAmount.toString(), reason: `Work order cancelled: ${input.reason}` },
        );
      }

      await recordActivity(tx, {
        organisationId,
        propertyId: workOrder.propertyId,
        spaceId: workOrder.spaceId,
        actorUserId,
        eventType: 'WORK_ORDER_CANCELLED',
        entityType: 'WorkOrder',
        entityId: workOrder.id,
        title: `Work order cancelled: ${workOrder.title}`,
        description: input.reason,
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
  }
}
