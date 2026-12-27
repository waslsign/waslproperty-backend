import { Prisma, type PrismaClient, type WorkOrderStatus } from '@prisma/client';
import { recordActivity } from '../activity/activity.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../../errors/AppError.js';
import type { PaginatedResult } from '../../lib/pagination.js';
import { withPublicReference } from '../../lib/public-reference.js';
import { ContractorsService } from '../contractors/contractors.service.js';
import { ContractorEligibilityService } from '../contractors/compliance/eligibility.service.js';
import { AuthorizationService } from '../authorization/authorization.service.js';
import type { AuthContext } from '../../middlewares/auth.middleware.js';
import { notifyUser } from '../notifications/notifications.js';
import { canReleaseWorkOrder, deriveWorkflowResult } from '../quotes/workflow-result.js';
import { ApprovalPolicyService } from '../approval-policy/approval-policy.service.js';
import { BudgetAvailabilityService } from '../financials/budget-availability.service.js';
import type {
  AssignContractorInput,
  CreateWorkOrderInput,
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
  contractor: { select: { id: true, name: true, companyName: true, status: true } },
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
const VALID_TRANSITIONS: Record<WorkOrderStatus, WorkOrderStatus[]> = {
  DRAFT: ['READY', 'CANCELLED'],
  READY: ['SCHEDULED', 'CANCELLED'],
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

  constructor(private readonly prisma: PrismaClient) {
    this.contractorsService = new ContractorsService(prisma);
    this.authz = new AuthorizationService(prisma);
    this.eligibility = new ContractorEligibilityService(prisma);
    this.approvalPolicy = new ApprovalPolicyService(prisma);
    this.budgetAvailability = new BudgetAvailabilityService(prisma);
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

    if (input.status === 'READY') {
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
}
