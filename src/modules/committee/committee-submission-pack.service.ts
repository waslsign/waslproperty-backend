import { Prisma, type PrismaClient } from '@prisma/client';
import { ConflictError, NotFoundError } from '../../errors/AppError.js';
import { BudgetAvailabilityService } from '../financials/budget-availability.service.js';
import { freezeComparisonForSubmissionPack } from '../quotes/quote-comparison-ai.service.js';

export type ComparisonInclusion = 'AUTO' | 'REQUIRED' | 'EXCLUDED';

/**
 * M5 §3 / M5 final-acceptance §2 — default ('AUTO') behaviour is
 * best-effort and additive only: a STALE or DRAFT AI comparison, or no
 * comparison at all, must never block preparing a committee submission
 * pack (the manual workflow stays fully available when AI analysis is
 * unavailable/unsuccessful/not yet reviewed — see M5 §6's own requirement).
 * Any other error is a real bug and must propagate.
 *
 * 'EXCLUDED' means the manager explicitly chose to proceed without the AI
 * comparison — freezeComparisonForSubmissionPack is never called, so an
 * existing DRAFT/STALE comparison is left exactly as-is (not finalised,
 * not mutated) rather than silently attached.
 *
 * 'REQUIRED' means the manager explicitly selected the comparison for
 * inclusion — a STALE/DRAFT/missing comparison must not be silently
 * dropped, so ConflictError is left to propagate as a real, actionable
 * 409 instead of being swallowed.
 */
async function tryFreezeComparison(
  client: PrismaClient | Prisma.TransactionClient,
  organisationId: string,
  maintenanceRequestId: string,
  comparisonInclusion: ComparisonInclusion = 'AUTO',
): Promise<{ comparisonSummaryId: string | null; comparisonSummarySnapshot: Prisma.InputJsonValue | typeof Prisma.JsonNull }> {
  if (comparisonInclusion === 'EXCLUDED') {
    return { comparisonSummaryId: null, comparisonSummarySnapshot: Prisma.JsonNull };
  }

  try {
    const result = await freezeComparisonForSubmissionPack(
      client as PrismaClient,
      organisationId,
      maintenanceRequestId,
    );
    if (!result) {
      if (comparisonInclusion === 'REQUIRED') {
        throw new ConflictError(
          'There is no AI comparison to include on this maintenance request — generate one first, or proceed without including a comparison',
        );
      }
      return { comparisonSummaryId: null, comparisonSummarySnapshot: Prisma.JsonNull };
    }
    return {
      comparisonSummaryId: result.comparisonSummaryId,
      comparisonSummarySnapshot: result.snapshot as unknown as Prisma.InputJsonValue,
    };
  } catch (err) {
    if (err instanceof ConflictError && comparisonInclusion !== 'REQUIRED') {
      return { comparisonSummaryId: null, comparisonSummarySnapshot: Prisma.JsonNull };
    }
    throw err;
  }
}

/**
 * M3 — builds the immutable, versioned record a committee actually reviews
 * (design doc §8.2). Every field is a frozen snapshot: a later change to
 * the underlying quote/budget/contractor data must never retroactively
 * alter what an already-created pack says was true at submission time (the
 * live re-check at release time — §8.3 — reads current data separately,
 * never this pack). `client` defaults to `this.prisma` but accepts a
 * transaction client so CommitteeApprovalRequestService can prepare a pack
 * and create its request atomically (same convention as
 * BudgetAvailabilityService.computeForBudgetLine).
 */
export class CommitteeSubmissionPackService {
  private readonly budgetAvailability: BudgetAvailabilityService;

  constructor(private readonly prisma: PrismaClient) {
    this.budgetAvailability = new BudgetAvailabilityService(prisma);
  }

  async preparePack(
    organisationId: string,
    actorUserId: string,
    maintenanceRequestId: string,
    input: { scopeDescription: string; managerNotes?: string | null; comparisonInclusion?: ComparisonInclusion },
    client: PrismaClient | Prisma.TransactionClient = this.prisma,
  ) {
    const request = await client.maintenanceRequest.findFirst({
      where: { id: maintenanceRequestId, organisationId },
      include: {
        property: { select: { id: true, name: true } },
        space: { select: { id: true, name: true } },
        workOrders: {
          where: { status: { not: 'CANCELLED' } },
          orderBy: { createdAt: 'desc' },
          include: {
            quotes: {
              include: {
                contractor: { select: { id: true, name: true } },
                attachments: { where: { status: 'ACTIVE' }, select: { id: true } },
              },
            },
          },
        },
      },
    });
    if (!request) throw new NotFoundError('Maintenance request not found');

    const workOrder = request.workOrders[0];
    if (!workOrder) {
      throw new ConflictError(
        'This request has no active work order to submit for committee approval',
      );
    }

    const quotesSnapshot = workOrder.quotes.map((quote) => ({
      quoteId: quote.id,
      contractorId: quote.contractorId,
      contractorName: quote.contractor.name,
      amount: quote.amount?.toString() ?? null,
      currencyCode: quote.currencyCode,
      status: quote.status,
      attachmentIds: quote.attachments.map((a) => a.id),
    }));

    const selectedQuoteId =
      workOrder.selectedQuoteId ??
      workOrder.quotes.find((q) => q.status !== 'REJECTED' && q.status !== 'EXPIRED')?.id ??
      null;

    const financialAllocationSnapshot = {
      financialFundId: request.financialFundId,
      expenseAccountId: request.expenseAccountId,
      financialBudgetLineId: request.financialBudgetLineId,
      estimatedExpenditure: request.estimatedExpenditure?.toString() ?? null,
    };

    const budgetAvailabilitySnapshot = request.financialBudgetLineId
      ? await this.budgetAvailability.computeForBudgetLine(
          organisationId,
          request.propertyId,
          request.financialBudgetLineId,
          client,
        )
      : { noBudgetLineAllocated: true as const };

    const propertyAndLocationSnapshot = {
      propertyId: request.propertyId,
      propertyName: request.property.name,
      spaceId: request.spaceId,
      spaceName: request.space?.name ?? null,
    };

    const lastVersion = await client.committeeSubmissionPack.findFirst({
      where: { maintenanceRequestId },
      orderBy: { version: 'desc' },
      select: { version: true },
    });
    const version = (lastVersion?.version ?? 0) + 1;

    const comparison = await tryFreezeComparison(
      client,
      organisationId,
      maintenanceRequestId,
      input.comparisonInclusion,
    );

    const pack = await client.committeeSubmissionPack.create({
      data: {
        organisationId,
        propertyId: request.propertyId,
        maintenanceRequestId,
        version,
        scopeDescription: input.scopeDescription,
        managerNotes: input.managerNotes ?? null,
        financialAllocationSnapshot: financialAllocationSnapshot as Prisma.InputJsonValue,
        budgetAvailabilitySnapshot: budgetAvailabilitySnapshot as unknown as Prisma.InputJsonValue,
        quotesSnapshot: quotesSnapshot as unknown as Prisma.InputJsonValue,
        selectedQuoteId,
        propertyAndLocationSnapshot: propertyAndLocationSnapshot as Prisma.InputJsonValue,
        preparedByUserId: actorUserId,
        comparisonSummaryId: comparison.comparisonSummaryId,
        comparisonSummarySnapshot: comparison.comparisonSummarySnapshot,
      },
    });

    return { pack, request, workOrder, selectedQuoteId, budgetAvailabilitySnapshot };
  }

  /**
   * M3 chokepoint #3 — the variation-subject counterpart of preparePack
   * above. The pack's subject is the variation itself (variationId set,
   * never selectedQuoteId's governing role for this pack), but the
   * original quote/work order context is still snapshotted alongside it
   * (quotesSnapshot/selectedQuoteId) purely as read-only background — "what
   * was originally approved" — never something this pack's decisions act
   * on. Shares version numbering with preparePack (monotonic per
   * maintenanceRequestId, regardless of subject) and the same
   * BudgetAvailabilityService primitive, reused unmodified.
   */
  async prepareVariationPack(
    organisationId: string,
    actorUserId: string,
    variationId: string,
    input: { scopeDescription: string; managerNotes?: string | null; comparisonInclusion?: ComparisonInclusion },
    client: PrismaClient | Prisma.TransactionClient = this.prisma,
  ) {
    const variation = await client.workOrderVariation.findFirst({
      where: { id: variationId, organisationId },
      include: {
        workOrder: {
          include: {
            property: { select: { id: true, name: true } },
            space: { select: { id: true, name: true } },
            maintenanceRequest: true,
            quotes: {
              include: {
                contractor: { select: { id: true, name: true } },
                attachments: { where: { status: 'ACTIVE' }, select: { id: true } },
              },
            },
          },
        },
        attachments: { select: { id: true } },
      },
    });
    if (!variation) throw new NotFoundError('Variation not found');
    if (variation.status !== 'PENDING_APPROVAL') {
      throw new ConflictError(
        `Cannot submit a variation in ${variation.status.toLowerCase()} status for committee approval`,
      );
    }

    const workOrder = variation.workOrder;
    const maintenanceRequest = workOrder.maintenanceRequest;
    if (!maintenanceRequest) {
      throw new ConflictError(
        'This work order has no linked maintenance request — committee approval is not available for its variations',
      );
    }
    const maintenanceRequestId = maintenanceRequest.id;

    const quotesSnapshot = workOrder.quotes.map((quote) => ({
      quoteId: quote.id,
      contractorId: quote.contractorId,
      contractorName: quote.contractor.name,
      amount: quote.amount?.toString() ?? null,
      currencyCode: quote.currencyCode,
      status: quote.status,
      attachmentIds: quote.attachments.map((a) => a.id),
    }));
    const selectedQuoteId =
      workOrder.selectedQuoteId ??
      workOrder.quotes.find((q) => q.status !== 'REJECTED' && q.status !== 'EXPIRED')?.id ??
      null;

    // Mirrors WorkOrderVariationsService.getCommercialSummary's own
    // calculation exactly (original amount + every APPROVED variation) so
    // this pack can never drift from what the work order's own summary
    // says. The variation under review is still PENDING_APPROVAL, so this
    // query never includes it — never double-counted. Inlined (rather
    // than instantiating WorkOrderVariationsService against `client`,
    // which may be a transaction client) to avoid a cross-service
    // PrismaClient/TransactionClient type mismatch.
    const otherApprovedVariations = await client.workOrderVariation.findMany({
      where: { workOrderId: workOrder.id, status: 'APPROVED' },
      select: { amountDelta: true },
    });
    const originalAmountDecimal =
      workOrder.estimatedCost != null ? new Prisma.Decimal(workOrder.estimatedCost) : new Prisma.Decimal(0);
    const previouslyApprovedVariationsTotal = otherApprovedVariations.reduce(
      (sum, v) => sum.plus(v.amountDelta),
      new Prisma.Decimal(0),
    );
    const revisedTotalExpenditure = originalAmountDecimal
      .plus(previouslyApprovedVariationsTotal)
      .plus(variation.amountDelta);

    const variationSnapshot = {
      variationId: variation.id,
      description: variation.description,
      currencyCode: variation.currencyCode,
      originalAmount: originalAmountDecimal.toFixed(2),
      previouslyApprovedVariationsTotal: previouslyApprovedVariationsTotal.toFixed(2),
      proposedAmountDelta: new Prisma.Decimal(variation.amountDelta).toFixed(2),
      revisedTotalExpenditure: revisedTotalExpenditure.toFixed(2),
      attachmentIds: variation.attachments.map((a) => a.id),
    };

    const financialAllocationSnapshot = {
      financialFundId: maintenanceRequest.financialFundId,
      expenseAccountId: maintenanceRequest.expenseAccountId,
      financialBudgetLineId: maintenanceRequest.financialBudgetLineId,
      estimatedExpenditure: maintenanceRequest.estimatedExpenditure?.toString() ?? null,
    };

    // Excludes this work order's own existing PurchaseCommitment (if any)
    // from the budget line's outstanding-commitments term — see
    // resolveVariationApprovalRequirement's identical reasoning for why
    // this is what avoids double-counting it against revisedTotalExpenditure.
    const commitment = maintenanceRequest.financialBudgetLineId
      ? await client.purchaseCommitment.findUnique({ where: { workOrderId: workOrder.id } })
      : null;
    const budgetAvailabilitySnapshot = maintenanceRequest.financialBudgetLineId
      ? await this.budgetAvailability.computeForBudgetLine(
          organisationId,
          workOrder.propertyId,
          maintenanceRequest.financialBudgetLineId,
          client,
          commitment?.id,
        )
      : { noBudgetLineAllocated: true as const };

    const propertyAndLocationSnapshot = {
      propertyId: workOrder.propertyId,
      propertyName: workOrder.property.name,
      spaceId: workOrder.spaceId,
      spaceName: workOrder.space?.name ?? null,
    };

    const lastVersion = await client.committeeSubmissionPack.findFirst({
      where: { maintenanceRequestId },
      orderBy: { version: 'desc' },
      select: { version: true },
    });
    const version = (lastVersion?.version ?? 0) + 1;

    const comparison = await tryFreezeComparison(
      client,
      organisationId,
      maintenanceRequestId,
      input.comparisonInclusion,
    );

    const pack = await client.committeeSubmissionPack.create({
      data: {
        organisationId,
        propertyId: workOrder.propertyId,
        maintenanceRequestId,
        version,
        scopeDescription: input.scopeDescription,
        managerNotes: input.managerNotes ?? null,
        financialAllocationSnapshot: financialAllocationSnapshot as Prisma.InputJsonValue,
        budgetAvailabilitySnapshot: budgetAvailabilitySnapshot as unknown as Prisma.InputJsonValue,
        quotesSnapshot: quotesSnapshot as unknown as Prisma.InputJsonValue,
        selectedQuoteId,
        variationId: variation.id,
        variationSnapshot: variationSnapshot as unknown as Prisma.InputJsonValue,
        propertyAndLocationSnapshot: propertyAndLocationSnapshot as Prisma.InputJsonValue,
        preparedByUserId: actorUserId,
        comparisonSummaryId: comparison.comparisonSummaryId,
        comparisonSummarySnapshot: comparison.comparisonSummarySnapshot,
      },
    });

    return {
      pack,
      variation,
      workOrder,
      maintenanceRequest,
      revisedTotalExpenditure,
      budgetAvailabilitySnapshot,
    };
  }
}
