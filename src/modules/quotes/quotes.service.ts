import { Prisma, type PrismaClient } from '@prisma/client';
import { recordActivity } from '../activity/activity.js';
import { ConflictError, GovernanceErrorCode, NotFoundError } from '../../errors/AppError.js';
import { logger } from '../../lib/logger.js';
import { generateQuoteAcceptanceDocument } from '../../lib/quoteAcceptanceDocument.js';
import { waslSignService, WaslSignServiceError } from '../../lib/waslSign.js';
import { notifyOrgStaff } from '../notifications/notifications.js';
import { WorkOrdersService } from '../work-orders/work-orders.service.js';
import {
  ApprovalPolicyService,
  meetsOrExceedsRequirement,
  type ApprovalRequirement,
} from '../approval-policy/approval-policy.service.js';
import { BudgetAvailabilityService } from '../financials/budget-availability.service.js';
import { CommitteeApprovalRequestService } from '../committee/committee-approval-request.service.js';
import { mapWaslSignEventToSignatureStatus } from './workflow-result.js';
import { markComparisonsStaleForMaintenanceRequest } from './quote-comparison-staleness.js';
import type {
  CreateQuoteInput,
  RejectQuoteInput,
  ReviseQuoteInput,
  SetWorkflowModeInput,
  SubmitQuoteInput,
} from './quotes.schemas.js';

const REVISABLE_STATUSES = ['SUBMITTED', 'UNDER_REVIEW', 'APPROVED', 'REJECTED'] as const;
/** Work order statuses at/after formal issuance — see assertGoverningQuoteNotIssued. */
const ISSUED_WORK_ORDER_STATUSES: string[] = ['ISSUED', 'SCHEDULED', 'IN_PROGRESS', 'COMPLETED'];

const quoteInclude = {
  contractor: { select: { id: true, name: true, companyName: true, email: true } },
  workOrder: {
    select: {
      id: true,
      title: true,
      organisationId: true,
      maintenanceRequestId: true,
      // M6 (design doc §3.3 "freeze rule") — reviseQuote needs this to
      // refuse revising the governing quote of a work order that has
      // already been formally issued; see reviseQuote's own doc comment.
      status: true,
      property: { select: { id: true, name: true } },
      space: { select: { id: true, name: true } },
    },
  },
  quoteRound: {
    select: {
      id: true,
      title: true,
      property: { select: { id: true, name: true } },
      space: { select: { id: true, name: true } },
    },
  },
} satisfies Prisma.ContractorQuoteInclude;

type QuoteWithInclude = Prisma.ContractorQuoteGetPayload<{ include: typeof quoteInclude }>;

/** Property/space/title/entity context for activity + notifications —
 * derived from whichever of workOrder/quoteRound this quote actually has.
 * Before award (RFQ path), only quoteRound exists; from award onward, both
 * do (and workOrder is what everything after award should describe). */
function quoteContext(quote: QuoteWithInclude) {
  if (quote.workOrder) {
    return {
      propertyId: quote.workOrder.property.id,
      spaceId: quote.workOrder.space?.id ?? null,
      title: quote.workOrder.title,
      entityType: 'WorkOrder' as const,
      entityId: quote.workOrder.id,
    };
  }
  if (quote.quoteRound) {
    return {
      propertyId: quote.quoteRound.property.id,
      spaceId: quote.quoteRound.space?.id ?? null,
      title: quote.quoteRound.title,
      entityType: 'QuoteRound' as const,
      entityId: quote.quoteRound.id,
    };
  }
  throw new ConflictError('This quote is not linked to a work order or quote round');
}
/** Once M11's RFQ path can leave workOrderId null until award, every method
 * below that manages the approval/signature workflow (which only ever
 * makes sense once a quote governs a real Work Order) needs this
 * confirmed first — a quote still awaiting award has no workflow to speak
 * of yet. Narrows `quote.workOrder` to non-null for the rest of the
 * calling function. */
type AwardedQuote = QuoteWithInclude & {
  workOrder: NonNullable<QuoteWithInclude['workOrder']>;
  amount: NonNullable<QuoteWithInclude['amount']>;
};
function assertAwarded(quote: QuoteWithInclude): asserts quote is AwardedQuote {
  if (!quote.workOrder) {
    throw new ConflictError('This quote has not been awarded to a work order yet');
  }
  if (quote.amount == null) {
    throw new ConflictError('This quote has no amount yet');
  }
}

export class QuotesService {
  private readonly workOrdersService: WorkOrdersService;
  private readonly approvalPolicy: ApprovalPolicyService;
  private readonly budgetAvailability: BudgetAvailabilityService;

  constructor(private readonly prisma: PrismaClient) {
    this.workOrdersService = new WorkOrdersService(prisma);
    this.approvalPolicy = new ApprovalPolicyService(prisma);
    this.budgetAvailability = new BudgetAvailabilityService(prisma);
    // CommitteeApprovalRequestService is deliberately NOT constructed
    // here: CommitteeDecisionService (reached via
    // CommitteeApprovalRequestService -> CommitteeExternalAccessService
    // -> CommitteeDecisionService) itself constructs a QuotesService,
    // which would recurse infinitely if this constructor eagerly built
    // one too. reviseQuote() below constructs it lazily, on demand,
    // instead — see its own comment.
  }

  /**
   * M3 — the one place chokepoints #1 (this file's create()) and #4
   * (WorkOrdersService.maybeCreateDirectWorkQuote) resolve a Direct Work
   * quote's approval requirement, replacing the plain three-arg resolve()
   * those call sites used pre-M3. Never called for the RFQ-award chokepoint
   * (#2) yet — explicitly flagged as follow-up wiring, not silently
   * dropped (see the M3 architecture design doc §10's enforcement table).
   */
  private async resolveDirectWorkApprovalRequirement(
    organisationId: string,
    propertyId: string,
    workOrderId: string,
    amount: number | string,
    currencyCode: string,
  ): Promise<ApprovalRequirement> {
    const workOrder = await this.prisma.workOrder.findFirst({
      where: { id: workOrderId, organisationId },
      select: { maintenanceRequest: { select: { procurementPath: true, financialBudgetLineId: true } } },
    });
    const budgetLineId = workOrder?.maintenanceRequest?.financialBudgetLineId ?? null;
    const budgetAvailabilityResult = budgetLineId
      ? await this.budgetAvailability.computeForBudgetLine(organisationId, propertyId, budgetLineId)
      : null;
    const budgetImpact =
      budgetAvailabilityResult && !('noApprovedBudget' in budgetAvailabilityResult)
        ? {
            available: budgetAvailabilityResult.available,
            wouldGoNegative: new Prisma.Decimal(budgetAvailabilityResult.available)
              .minus(amount.toString())
              .isNegative(),
          }
        : null;

    return this.approvalPolicy.resolveWithPolicyContext({
      organisationId,
      propertyId,
      amount,
      currencyCode,
      procurementPath: workOrder?.maintenanceRequest?.procurementPath ?? 'DIRECT_WORK',
      isVariation: false,
      budgetImpact,
    });
  }

  /**
   * M5 — defensive, fail-closed guard against any chokepoint (present or
   * future) that creates/revises an awarded quote without resolving its
   * Approval & Acceptance requirement (the exact bug this method exists to
   * backstop: reviseQuote() used to leave approvalPolicySnapshot/
   * requiredWorkflowMode unset entirely). approvalPolicySnapshot is NEVER
   * null as the result of a genuine resolution — resolveDirectWorkApprovalRequirement
   * always returns a real object, even when "no policy configured" (see
   * ApprovalPolicyResolution's own doc comment) — so a null snapshot on an
   * awarded quote unambiguously means resolution was never run, not that
   * one ran and found no requirement. Treating that as "no approval
   * required" would silently bypass the organisation's policy, so this is
   * called at the top of both setWorkflowMode() and approve() — the two
   * places that read requiredWorkflowMode/approvalPolicySnapshot to decide
   * what a manager may do next — and self-heals by resolving fresh against
   * the quote's own current, already-committed amount/currency (not
   * fabricating a decision: the quote is still PENDING a decision at this
   * point, both callers already refuse to reach here once APPROVED/
   * REJECTED). A quote not yet awarded (no workOrderId) or one that
   * already has a real snapshot is returned unchanged.
   */
  private async ensureApprovalPolicyResolved(quote: AwardedQuote): Promise<AwardedQuote> {
    if (
      quote.approvalPolicySnapshot !== null ||
      !quote.workOrderId ||
      quote.status === 'APPROVED' ||
      quote.status === 'REJECTED'
    ) {
      // Never mutates a quote whose decision is already final — this is a
      // forward-looking guard for a still-PENDING decision, never a
      // historical-data backfill (M5 §4's explicit "do not silently
      // backfill historical approval evidence" rule). In practice neither
      // caller ever reaches this far on an already-decided quote anyway
      // (setWorkflowMode/approve both refuse those earlier), but this
      // makes it true by construction rather than by call-order coincidence.
      return quote;
    }
    const resolution = await this.resolveDirectWorkApprovalRequirement(
      quote.organisationId,
      quote.workOrder.property.id,
      quote.workOrderId,
      quote.amount.toString(),
      quote.currencyCode,
    );
    const healed = await this.prisma.contractorQuote.update({
      where: { id: quote.id },
      data: {
        requiredWorkflowMode: resolution.workflowMode,
        approvalPolicySnapshot: resolution as unknown as Prisma.InputJsonValue,
      },
      include: quoteInclude,
    });
    assertAwarded(healed);
    return healed;
  }

  /**
   * The DRAFT → READY step isn't really a manager decision — it's just
   * reflecting that the required workflow finished. Advance it the moment
   * that becomes true, rather than making the manager click "Update status"
   * purely to acknowledge something that already happened. Scheduling,
   * starting, and completing stay genuinely manual (see M7's Work Order
   * Release rule). Best-effort: if the work order already moved on or isn't
   * actually eligible yet, this silently no-ops rather than surfacing an
   * error the caller has no reason to handle.
   */
  private async maybeReleaseWorkOrder(
    organisationId: string,
    workOrderId: string,
    actorUserId: string | null,
  ) {
    try {
      await this.workOrdersService.updateStatus(organisationId, actorUserId, workOrderId, {
        status: 'READY',
      });
    } catch (err) {
      if (err instanceof ConflictError) return;
      throw err;
    }
  }

  private async getOwnedQuote(organisationId: string, quoteId: string) {
    const quote = await this.prisma.contractorQuote.findFirst({
      where: { id: quoteId, organisationId },
      include: quoteInclude,
    });
    if (!quote) {
      throw new NotFoundError('Quote not found');
    }
    return quote;
  }

  /**
   * M6 (design doc §3.3) "freeze rule" — workOrderId is only ever set on
   * the one quote that actually governs a work order's commercial terms
   * (Direct Work: the quote recorded directly against it; RFQ: only the
   * quote that was actually awarded — see ContractorQuote.workOrderId's
   * own doc comment). Once that work order has been formally issued, its
   * commercial terms and approval basis are frozen as of the issued
   * document snapshot — further change must go through
   * WorkOrderVariationsService instead, which adjusts the
   * PurchaseCommitment and regenerates the issuance document, rather than
   * silently rewriting (revise), re-opening (workflow change) or
   * withdrawing the terms a contractor was already issued.
   */
  private assertGoverningQuoteNotIssued(
    quote: { workOrderId: string | null; workOrder: { status: string } | null },
  ) {
    if (quote.workOrderId && quote.workOrder && ISSUED_WORK_ORDER_STATUSES.includes(quote.workOrder.status)) {
      throw new ConflictError(
        'This quote governs a work order that has already been issued — use a work order variation to change the authorised terms instead of changing the quote.',
      );
    }
  }

  /**
   * M6 final remediation (design doc §20.3) — a change to a work order's
   * governing quote (revision, workflow change, withdrawal) takes the SAME
   * work-order row lock formal issuance takes, and re-checks the freeze
   * rule under it. Issuance and the quote change therefore serialise:
   * either issuance commits first and the change is refused here, or the
   * change commits first and issuance's in-transaction terms re-check
   * refuses (409) the PDF it built from the old terms.
   */
  private async lockWorkOrderForGoverningQuoteChange(
    tx: Prisma.TransactionClient,
    quote: { workOrderId: string | null },
  ) {
    if (!quote.workOrderId) return;
    await tx.$queryRaw`SELECT id FROM "work_orders" WHERE id = ${quote.workOrderId} FOR UPDATE`;
    const workOrder = await tx.workOrder.findUniqueOrThrow({
      where: { id: quote.workOrderId },
      select: { status: true },
    });
    this.assertGoverningQuoteNotIssued({ workOrderId: quote.workOrderId, workOrder });
  }

  async create(organisationId: string, input: CreateQuoteInput) {
    const workOrder = await this.prisma.workOrder.findFirst({
      where: { id: input.workOrderId, organisationId },
      select: { id: true, propertyId: true },
    });
    if (!workOrder) {
      throw new NotFoundError('Work order not found');
    }

    const contractor = await this.prisma.contractor.findFirst({
      where: { id: input.contractorId, organisationId, status: 'ACTIVE' },
    });
    if (!contractor) {
      throw new NotFoundError('Contractor not found');
    }

    // Copied at creation, never re-derived later — see
    // ContractorQuote.currencyCode doc comment in schema.prisma. An
    // explicit input.currencyCode (a contractor quoting in a different
    // currency than the org default) always wins over the organisation's.
    const currencyCode =
      input.currencyCode ??
      (
        await this.prisma.organisation.findUniqueOrThrow({
          where: { id: organisationId },
          select: { currencyCode: true },
        })
      ).currencyCode;

    // Direct Work has no separate "award" moment — recording this quote IS
    // the commercial commitment becoming real, so this is where the
    // organisation's Approval & Acceptance policy is resolved (see
    // ApprovalPolicyService's doc comment for why this is one of exactly
    // three resolution points).
    const resolution = await this.resolveDirectWorkApprovalRequirement(
      organisationId,
      workOrder.propertyId,
      workOrder.id,
      input.amount,
      currencyCode,
    );

    return this.prisma.$transaction(async (tx) => {
      // M8 rehearsal fix D-02 — the quote recorded here becomes the work
      // order's governing quote, so it takes the same work-order row lock
      // as issuance and a governing-quote revision, and refuses an issued
      // or cancelled work order exactly as PATCH /cost does for
      // estimatedCost (design §2.3 D4): from issuance on, a new amount goes
      // through a variation, never a new governing quote.
      await tx.$queryRaw`SELECT id FROM "work_orders" WHERE id = ${workOrder.id} FOR UPDATE`;
      const locked = await tx.workOrder.findUniqueOrThrow({ where: { id: workOrder.id }, select: { status: true } });
      if (ISSUED_WORK_ORDER_STATUSES.includes(locked.status) || locked.status === 'CANCELLED') {
        throw new ConflictError(
          'The authorised amount is fixed once the work order is issued — record a variation to change it.',
          undefined,
          GovernanceErrorCode.AUTHORISED_AMOUNT_FROZEN,
        );
      }

      const created = await tx.contractorQuote.create({
        data: {
          organisationId,
          workOrderId: input.workOrderId,
          contractorId: input.contractorId,
          amount: input.amount,
          currencyCode,
          description: input.description,
          status: 'REQUESTED',
          // A pre-selected suggestion only — nothing starts until a manager
          // confirms via setWorkflowMode, exactly as before. Null (no
          // policy/currency mismatch) means no suggestion at all; the
          // manager must choose explicitly, never silently NONE.
          workflowMode: resolution.workflowMode ?? undefined,
          requiredWorkflowMode: resolution.workflowMode,
          approvalPolicySnapshot: resolution as unknown as Prisma.InputJsonValue,
        },
        include: quoteInclude,
      });

      await this.syncAuthorisedOriginalToGoverningQuote(tx, workOrder.id, created);
      return created;
    });
  }

  /**
   * M8 rehearsal fix D-02 (design §2.3 D4, §13.3) — WorkOrder.estimatedCost
   * is the authorised original amount that the commercial summary, the
   * issuance preview and the purchase commitment all read. The RFQ award
   * sets it from the awarded quote; a quote recorded or revised directly
   * against the work order (Direct Work, or a revision of any governing
   * quote) must keep it equal to that governing quote's amount, or an
   * approved quote issues with an authorised total of 0 and no commitment.
   * Pre-issuance only (D4): never on an issued or cancelled work order —
   * create() refuses those, reviseQuote()'s lock refuses issued ones. A
   * quote in a different currency from the work order is left alone (the
   * figure would mix currencies; the policy resolution already flags the
   * mismatch). Called inside the caller's transaction, under the
   * work-order row lock, so a committee pack or issuance that follows
   * reads the new figure.
   */
  private async syncAuthorisedOriginalToGoverningQuote(
    tx: Prisma.TransactionClient,
    workOrderId: string,
    quote: { amount: Prisma.Decimal | null; currencyCode: string },
  ) {
    const workOrder = await tx.workOrder.findUniqueOrThrow({
      where: { id: workOrderId },
      select: { status: true, currencyCode: true },
    });
    if (ISSUED_WORK_ORDER_STATUSES.includes(workOrder.status) || workOrder.status === 'CANCELLED') return;
    if (quote.amount == null || quote.currencyCode !== workOrder.currencyCode) return;
    await tx.workOrder.update({ where: { id: workOrderId }, data: { estimatedCost: quote.amount } });
  }

  async getById(organisationId: string, quoteId: string) {
    return this.getOwnedQuote(organisationId, quoteId);
  }

  /** actorUserId is null when a contractor submits through their own
   * secure RFQ link — there is no WaslProp user acting. A manager entering
   * a quote on a contractor's behalf (or revising a Direct Work quote)
   * supplies their own id. */
  async submit(
    organisationId: string,
    actorUserId: string | null,
    quoteId: string,
    input: SubmitQuoteInput,
  ) {
    const quote = await this.getOwnedQuote(organisationId, quoteId);
    if (quote.status !== 'REQUESTED') {
      throw new ConflictError(`Cannot submit a quote in ${quote.status} status`);
    }
    // A quote created straight against a Work Order (Direct Work) already
    // has its amount from creation; an RFQ-invited quote has none until
    // this exact moment, so one is required here for that case.
    if (quote.amount == null && input.amount == null) {
      throw new ConflictError('An amount is required to submit this quote');
    }

    const ctx = quoteContext(quote);

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.contractorQuote.update({
        where: { id: quoteId },
        data: {
          status: 'SUBMITTED',
          submittedAt: new Date(),
          amount: input.amount ?? undefined,
          description: input.description ?? undefined,
          proposedStartAt: input.proposedStartAt ?? undefined,
          estimatedDuration: input.estimatedDuration ?? undefined,
          inclusions: input.inclusions ?? undefined,
          exclusions: input.exclusions ?? undefined,
          warrantyInfo: input.warrantyInfo ?? undefined,
          amountExclGst: input.amountExclGst ?? undefined,
          gstAmount: input.gstAmount ?? undefined,
          quotationReference: input.quotationReference ?? undefined,
          quotationDate: input.quotationDate ?? undefined,
          validUntil: input.validUntil ?? undefined,
          managerNotes: input.managerNotes ?? undefined,
          // No workflowMode resolution here — receiving a quote (even a
          // manager typing one in) is not the same as it being selected.
          // The Approval & Acceptance policy is resolved once, at the
          // moment a quote actually becomes the selected/awarded one — see
          // QuoteRoundsService.award for the RFQ path and create() above
          // for Direct Work.
        },
        include: quoteInclude,
      });

      await recordActivity(tx, {
        organisationId,
        propertyId: ctx.propertyId,
        spaceId: ctx.spaceId,
        actorUserId,
        eventType: 'QUOTE_SUBMITTED',
        entityType: ctx.entityType,
        entityId: ctx.entityId,
        title: `Quote submitted by ${quote.contractor.name}`,
        description: `${updated.amount} ${updated.currencyCode} · ${ctx.title}`,
      });

      await notifyOrgStaff(
        tx,
        organisationId,
        {
          title: `Quote submitted for ${ctx.title}`,
          body: `${quote.contractor.name} · needs review`,
          entityType: ctx.entityType,
          entityId: ctx.entityId,
        },
        actorUserId ? { excludeUserId: actorUserId } : {},
      );

      return updated;
    });
  }

  /** The contractor explicitly declines to quote — RFQ path only (a Direct
   * Work quote was never "invited" in this sense). actorUserId is null
   * when the contractor declines through their own secure link; a manager
   * recording a decline they received by phone/email supplies their own
   * id. */
  async decline(organisationId: string, actorUserId: string | null, quoteId: string) {
    const quote = await this.getOwnedQuote(organisationId, quoteId);
    if (quote.status !== 'REQUESTED') {
      throw new ConflictError(`Cannot decline a quote in ${quote.status} status`);
    }
    const ctx = quoteContext(quote);

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.contractorQuote.update({
        where: { id: quoteId },
        data: { status: 'DECLINED', declinedAt: new Date() },
        include: quoteInclude,
      });

      await recordActivity(tx, {
        organisationId,
        propertyId: ctx.propertyId,
        spaceId: ctx.spaceId,
        actorUserId,
        eventType: 'QUOTE_DECLINED',
        entityType: ctx.entityType,
        entityId: ctx.entityId,
        title: `${quote.contractor.name} declined to quote`,
        description: ctx.title,
      });

      await notifyOrgStaff(tx, organisationId, {
        title: `${quote.contractor.name} declined to quote`,
        body: ctx.title,
        entityType: ctx.entityType,
        entityId: ctx.entityId,
      });

      return updated;
    });
  }

  /** The contractor withdraws a quote they already submitted, before it's
   * been selected. Once a round is AWARDED its losing quotes become
   * NOT_SELECTED instead — withdrawal is only ever a contractor's own
   * choice, not an outcome of losing. */
  async withdraw(organisationId: string, actorUserId: string | null, quoteId: string) {
    const quote = await this.getOwnedQuote(organisationId, quoteId);
    if (quote.status !== 'SUBMITTED') {
      throw new ConflictError(`Cannot withdraw a quote in ${quote.status} status`);
    }
    this.assertGoverningQuoteNotIssued(quote);
    const ctx = quoteContext(quote);

    return this.prisma.$transaction(async (tx) => {
      await this.lockWorkOrderForGoverningQuoteChange(tx, quote);
      const updated = await tx.contractorQuote.update({
        where: { id: quoteId },
        data: { status: 'WITHDRAWN', withdrawnAt: new Date() },
        include: quoteInclude,
      });

      await recordActivity(tx, {
        organisationId,
        propertyId: ctx.propertyId,
        spaceId: ctx.spaceId,
        actorUserId,
        eventType: 'QUOTE_ROUND_QUOTE_WITHDRAWN',
        entityType: ctx.entityType,
        entityId: ctx.entityId,
        title: `${quote.contractor.name} withdrew their quote`,
        description: ctx.title,
      });

      await notifyOrgStaff(tx, organisationId, {
        title: `${quote.contractor.name} withdrew their quote`,
        body: ctx.title,
        entityType: ctx.entityType,
        entityId: ctx.entityId,
      });

      return updated;
    });
  }

  /**
   * Sets the business-process choice for this quote. APPROVAL_ONLY just
   * opens the native approval step (no WaslSign call at all). SIGNATURE_ONLY
   * starts the WaslSign signature workflow immediately. APPROVAL_THEN_SIGNATURE
   * opens the native approval step only — signature starts automatically
   * once (and only if) that approval passes, see approve().
   */
  async setWorkflowMode(
    organisationId: string,
    actorUserId: string,
    quoteId: string,
    input: SetWorkflowModeInput,
  ) {
    let quote = await this.getOwnedQuote(organisationId, quoteId);
    assertAwarded(quote);
    if (quote.status === 'APPROVED' || quote.status === 'REJECTED') {
      throw new ConflictError(
        `Cannot change the workflow for a quote already ${quote.status.toLowerCase()}`,
      );
    }
    this.assertGoverningQuoteNotIssued(quote);
    quote = await this.ensureApprovalPolicyResolved(quote);
    assertAwarded(quote);
    // A manager may add MORE control than the organisation's policy
    // requires (e.g. choosing APPROVAL_THEN_SIGNATURE where only
    // APPROVAL_ONLY was required), but may never weaken it — if that
    // policy is wrong for this organisation, an OWNER/ADMIN should change
    // the policy itself, not quietly bypass it quote by quote. No floor is
    // enforced when requiredWorkflowMode is null (no policy was configured
    // or the currency didn't match at resolution time).
    if (
      quote.requiredWorkflowMode &&
      !meetsOrExceedsRequirement(input.workflowMode, quote.requiredWorkflowMode)
    ) {
      const requiredLabel = quote.requiredWorkflowMode.toLowerCase().replace(/_/g, ' ');
      throw new ConflictError(
        `Organisation policy requires at least "${requiredLabel}" for this amount — a manager cannot select a weaker workflow. An OWNER or ADMIN can change the organisation's Approval & Acceptance policy if this requirement is wrong.`,
      );
    }

    if (input.workflowMode === 'NONE') {
      // Selecting "no approval or signature required" is itself an
      // approval decision — it immediately satisfies the Approval &
      // Acceptance gate a work order's release checks (deriveWorkflowResult
      // treats workflowMode NONE as NOT_REQUIRED regardless of this
      // quote's `status`). It is therefore never a plain configuration
      // choice a quotes.manage-only actor can make unilaterally: it is
      // only ever safe when the organisation's own policy has ALREADY
      // established NONE as the floor for this amount (requiredWorkflowMode
      // === 'NONE', set automatically at create/award time) — confirming
      // that here grants no authority beyond what the policy itself
      // already decided. When no policy is configured, or the quote's
      // currency doesn't match the policy's (requiredWorkflowMode is
      // null), there is no established floor at all, and this must never
      // be used as a silent "no approval needed" escape hatch — the
      // manager must choose an explicit workflow instead (mirrors the
      // same principle work-orders.service.ts's READY gate already
      // enforces: an unconfigured/mismatched policy must never be
      // indistinguishable from "no approval required").
      if (quote.requiredWorkflowMode !== 'NONE') {
        throw new ConflictError(
          "Cannot select \"no approval or signature required\" — the organisation's Approval & Acceptance policy has not established that for this amount (no policy is configured, or this quote's currency does not match the policy's). Choose an explicit workflow.",
        );
      }
      // Recording the confirmation alone still never finalises the quote
      // — only approve() (gated by quotes.approve) does that, exactly
      // like WorkOrderVariationsService.setWorkflowMode, which also never
      // touches `status`.
      return this.prisma.$transaction(async (tx) => {
        await this.lockWorkOrderForGoverningQuoteChange(tx, quote);
        return tx.contractorQuote.update({
          where: { id: quoteId },
          data: { workflowMode: 'NONE' },
          include: quoteInclude,
        });
      });
    }

    if (
      input.workflowMode === 'APPROVAL_ONLY' ||
      input.workflowMode === 'APPROVAL_THEN_SIGNATURE'
    ) {
      return this.prisma.$transaction(async (tx) => {
        await this.lockWorkOrderForGoverningQuoteChange(tx, quote);
        return tx.contractorQuote.update({
          where: { id: quoteId },
          data: {
            workflowMode: input.workflowMode,
            approvalStatus: 'PENDING',
            status: 'UNDER_REVIEW',
          },
          include: quoteInclude,
        });
      });
    }

    // SIGNATURE_ONLY — start the WaslSign workflow right away. Unlike
    // APPROVAL_ONLY/APPROVAL_THEN_SIGNATURE above, this path never touches
    // approve() — signature completion finalises the quote directly via
    // handleWaslSignCallback — so a committee requirement would otherwise
    // never be enforced for a quote whose confirmed workflow is
    // SIGNATURE_ONLY. A policy band that pairs `requiresCommittee: true`
    // with `workflowMode: SIGNATURE_ONLY` is legal configuration (the two
    // fields are independent), so this must be blocked here explicitly
    // rather than relying on meetsOrExceedsRequirement, which only compares
    // gate STRENGTH (approval vs signature), not the committee flag.
    const committeeSnapshot = quote.approvalPolicySnapshot as
      | { committeeApprovalRequired?: boolean }
      | null;
    if (committeeSnapshot?.committeeApprovalRequired) {
      throw new ConflictError(
        'This quote requires committee approval — choose "approval" or "approval and signature" instead of "signature only", so the committee decision is enforced before signing.',
      );
    }
    return this.startSignatureWorkflow(organisationId, actorUserId, quote, input.workflowMode);
  }

  async approve(organisationId: string, actorUserId: string, quoteId: string) {
    let quote = await this.getOwnedQuote(organisationId, quoteId);
    assertAwarded(quote);
    quote = await this.ensureApprovalPolicyResolved(quote);
    assertAwarded(quote);

    // M3 — a quote whose frozen approvalPolicySnapshot says committee
    // approval is required can never be approved through this single-actor
    // path (the client's M3 §4 instruction this whole milestone exists to
    // satisfy) — only approveViaCommitteeDecision, invoked exclusively by
    // CommitteeDecisionService once a tally actually resolves, may approve
    // it. The snapshot is frozen at creation/award time (see its own doc
    // comment) specifically so a later policy edit never silently changes
    // what an in-flight quote requires.
    const snapshot = quote.approvalPolicySnapshot as { committeeApprovalRequired?: boolean } | null;
    if (snapshot?.committeeApprovalRequired) {
      throw new ConflictError(
        'This quote requires committee approval — submit it for committee approval instead of approving it directly.',
      );
    }

    // A workflowMode of NONE may already be sitting on this quote — either
    // pre-resolved by policy at creation/award time, or confirmed via
    // setWorkflowMode once policy itself established NONE as the floor
    // (setWorkflowMode never lets a manager invent NONE when no floor
    // exists — see its own doc comment). Either way, NONE alone never
    // finalises a quote: this action, gated by quotes.approve, remains the
    // only place `status` actually becomes APPROVED — mirrors
    // WorkOrderVariationsService.approve exactly. A quote with no
    // workflowMode confirmed at all only defaults to NONE here when the
    // policy itself resolved NONE as the requirement — never silently,
    // and never when no policy/currency-mismatch left requiredWorkflowMode
    // null, which always forces an explicit setWorkflowMode call first.
    let workflowMode = quote.workflowMode;
    if (!workflowMode) {
      if (quote.requiredWorkflowMode !== 'NONE') {
        throw new ConflictError(
          'Confirm the required Approval & Acceptance workflow for this quote before approving it.',
        );
      }
      workflowMode = 'NONE';
    }

    if (workflowMode === 'NONE') {
      if (quote.status === 'APPROVED' || quote.status === 'REJECTED') {
        throw new ConflictError(`Cannot approve a quote already ${quote.status.toLowerCase()}`);
      }
      const approvedNone = await this.prisma.$transaction(async (tx) => {
        const updated = await tx.contractorQuote.update({
          where: { id: quoteId },
          data: {
            workflowMode: 'NONE',
            status: 'APPROVED',
            approvedByUserId: actorUserId,
            approvedAt: new Date(),
          },
          include: quoteInclude,
        });

        await recordActivity(tx, {
          organisationId,
          propertyId: quote.workOrder.property.id,
          spaceId: quote.workOrder.space?.id ?? null,
          actorUserId,
          eventType: 'QUOTE_APPROVED',
          entityType: 'WorkOrder',
          entityId: quote.workOrder.id,
          title: `Quote approved: ${quote.workOrder.title}`,
          description: `${quote.amount} ${quote.currencyCode} · ${quote.contractor.name}`,
        });

        await notifyOrgStaff(
          tx,
          organisationId,
          {
            title: `Quote approved for ${quote.workOrder.title}`,
            body: quote.contractor.name,
            entityType: 'WorkOrder',
            entityId: quote.workOrder.id,
          },
          { excludeUserId: actorUserId },
        );

        return updated;
      });

      await this.maybeReleaseWorkOrder(organisationId, quote.workOrder.id, actorUserId);
      return approvedNone;
    }

    if (workflowMode !== 'APPROVAL_ONLY' && workflowMode !== 'APPROVAL_THEN_SIGNATURE') {
      throw new ConflictError('This quote does not require approval');
    }
    if (quote.approvalStatus !== 'PENDING') {
      throw new ConflictError(
        `Approval already ${quote.approvalStatus?.toLowerCase() ?? 'resolved'}`,
      );
    }

    const approved = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.contractorQuote.update({
        where: { id: quoteId },
        data: {
          approvalStatus: 'APPROVED',
          approvedByUserId: actorUserId,
          approvedAt: new Date(),
          status: workflowMode === 'APPROVAL_ONLY' ? 'APPROVED' : 'UNDER_REVIEW',
        },
        include: quoteInclude,
      });

      await recordActivity(tx, {
        organisationId,
        propertyId: quote.workOrder.property.id,
        spaceId: quote.workOrder.space?.id ?? null,
        actorUserId,
        eventType: 'QUOTE_APPROVED',
        entityType: 'WorkOrder',
        entityId: quote.workOrder.id,
        title: `Quote approved: ${quote.workOrder.title}`,
        description: `${quote.amount} ${quote.currencyCode} · ${quote.contractor.name}`,
      });

      await notifyOrgStaff(
        tx,
        organisationId,
        {
          title: `Quote approved for ${quote.workOrder.title}`,
          body: quote.contractor.name,
          entityType: 'WorkOrder',
          entityId: quote.workOrder.id,
        },
        { excludeUserId: actorUserId },
      );

      return updated;
    });

    if (workflowMode === 'APPROVAL_ONLY') {
      await this.maybeReleaseWorkOrder(organisationId, quote.workOrder.id, actorUserId);
      return approved;
    }

    // APPROVAL_THEN_SIGNATURE — the signature phase only ever starts here,
    // never before approval, and never if approval was rejected instead.
    // Still the same quote assertAwarded already vetted, just re-fetched
    // via the update above — re-assert rather than trust the Prisma return
    // type, which doesn't know that.
    assertAwarded(approved);
    return this.startSignatureWorkflow(
      organisationId,
      actorUserId,
      approved,
      'APPROVAL_THEN_SIGNATURE',
    );
  }

  /**
   * Chokepoint #5/#6 (M3 architecture design doc §10) — the only other
   * place a quote's `approvalStatus` is ever allowed to become `APPROVED`,
   * called exclusively by CommitteeDecisionService once a committee
   * tally resolves (never reachable from a route directly — the caller is
   * responsible for having already verified the tally itself). Deliberately
   * NOT a parallel reimplementation of approve()'s APPROVAL_ONLY/
   * APPROVAL_THEN_SIGNATURE branch: same transition, same resulting state,
   * the only difference is `approvedByUserId: null` (a collective decision
   * has no single approver — the real authorisation trail is the
   * CommitteeDecision rows themselves) and the activity/notification copy
   * crediting the committee rather than a person.
   *
   * `administeringUserId` is never the approver — it is the manager who
   * created the CommitteeApprovalRequest, used only as the technical actor
   * for a downstream side effect that itself requires a real user
   * (starting a WaslSign signature workflow, which has no concept of a
   * null initiator). Approval of the quote itself is attributed to no
   * single person, matching approvedByUserId above.
   */
  async approveViaCommitteeDecision(
    organisationId: string,
    quoteId: string,
    administeringUserId: string,
  ) {
    const quote = await this.getOwnedQuote(organisationId, quoteId);
    assertAwarded(quote);

    const workflowMode = quote.workflowMode;
    if (workflowMode !== 'APPROVAL_ONLY' && workflowMode !== 'APPROVAL_THEN_SIGNATURE') {
      throw new ConflictError('This quote does not require approval');
    }
    if (quote.approvalStatus !== 'PENDING') {
      throw new ConflictError(`Approval already ${quote.approvalStatus?.toLowerCase() ?? 'resolved'}`);
    }

    const approved = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.contractorQuote.update({
        where: { id: quoteId },
        data: {
          approvalStatus: 'APPROVED',
          approvedByUserId: null,
          approvedAt: new Date(),
          status: workflowMode === 'APPROVAL_ONLY' ? 'APPROVED' : 'UNDER_REVIEW',
        },
        include: quoteInclude,
      });

      await recordActivity(tx, {
        organisationId,
        propertyId: quote.workOrder.property.id,
        spaceId: quote.workOrder.space?.id ?? null,
        actorUserId: null,
        eventType: 'COMMITTEE_APPROVAL_RESOLVED',
        entityType: 'WorkOrder',
        entityId: quote.workOrder.id,
        title: `Quote approved by committee decision: ${quote.workOrder.title}`,
        description: `${quote.amount} ${quote.currencyCode} · ${quote.contractor.name}`,
      });

      await notifyOrgStaff(tx, organisationId, {
        title: `Quote approved for ${quote.workOrder.title}`,
        body: `${quote.contractor.name} · approved by committee decision`,
        entityType: 'WorkOrder',
        entityId: quote.workOrder.id,
      });

      return updated;
    });

    if (workflowMode === 'APPROVAL_ONLY') {
      await this.maybeReleaseWorkOrder(organisationId, quote.workOrder.id, null);
      return approved;
    }

    assertAwarded(approved);
    return this.startSignatureWorkflow(
      organisationId,
      administeringUserId,
      approved,
      'APPROVAL_THEN_SIGNATURE',
    );
  }

  /**
   * The rejection counterpart to approveViaCommitteeDecision, called
   * exclusively by CommitteeDecisionService once a tally resolves to
   * ALL_QUOTES_REJECTED or JOB_REJECTED (design doc §10 chokepoint #5/#6)
   * — mirrors reject()'s own transition exactly (same guards, same
   * resulting state) so WorkOrdersService.canReleaseWorkOrder's existing,
   * well-tested workflow check reports an accurate "rejected" state
   * instead of leaving the quote looking permanently "pending" with no
   * explanation of why release never arrives.
   */
  async rejectViaCommitteeDecision(organisationId: string, quoteId: string, reason: string) {
    const quote = await this.getOwnedQuote(organisationId, quoteId);
    assertAwarded(quote);
    if (quote.workflowMode !== 'APPROVAL_ONLY' && quote.workflowMode !== 'APPROVAL_THEN_SIGNATURE') {
      throw new ConflictError('This quote does not require approval');
    }
    if (quote.approvalStatus !== 'PENDING') {
      throw new ConflictError(`Approval already ${quote.approvalStatus?.toLowerCase() ?? 'resolved'}`);
    }

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.contractorQuote.update({
        where: { id: quoteId },
        data: { approvalStatus: 'REJECTED', rejectedAt: new Date(), status: 'REJECTED' },
        include: quoteInclude,
      });

      await recordActivity(tx, {
        organisationId,
        propertyId: quote.workOrder.property.id,
        spaceId: quote.workOrder.space?.id ?? null,
        actorUserId: null,
        eventType: 'COMMITTEE_APPROVAL_RESOLVED',
        entityType: 'WorkOrder',
        entityId: quote.workOrder.id,
        title: `Quote rejected by committee decision: ${quote.workOrder.title}`,
        description: reason,
      });

      await notifyOrgStaff(tx, organisationId, {
        title: `Quote rejected for ${quote.workOrder.title}`,
        body: `${quote.contractor.name} · rejected by committee decision`,
        entityType: 'WorkOrder',
        entityId: quote.workOrder.id,
      });

      return updated;
    });
  }

  async reject(
    organisationId: string,
    actorUserId: string,
    quoteId: string,
    input: RejectQuoteInput,
  ) {
    const quote = await this.getOwnedQuote(organisationId, quoteId);
    assertAwarded(quote);
    if (
      quote.workflowMode !== 'APPROVAL_ONLY' &&
      quote.workflowMode !== 'APPROVAL_THEN_SIGNATURE'
    ) {
      throw new ConflictError('This quote does not require approval');
    }
    if (quote.approvalStatus !== 'PENDING') {
      throw new ConflictError(
        `Approval already ${quote.approvalStatus?.toLowerCase() ?? 'resolved'}`,
      );
    }

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.contractorQuote.update({
        where: { id: quoteId },
        data: { approvalStatus: 'REJECTED', rejectedAt: new Date(), status: 'REJECTED' },
        include: quoteInclude,
      });

      await recordActivity(tx, {
        organisationId,
        propertyId: quote.workOrder.property.id,
        spaceId: quote.workOrder.space?.id ?? null,
        actorUserId,
        eventType: 'QUOTE_REJECTED',
        entityType: 'WorkOrder',
        entityId: quote.workOrder.id,
        title: `Quote rejected: ${quote.workOrder.title}`,
        description:
          input.reason ?? `${quote.amount} ${quote.currencyCode} · ${quote.contractor.name}`,
      });

      await notifyOrgStaff(
        tx,
        organisationId,
        {
          title: `Quote rejected for ${quote.workOrder.title}`,
          body: quote.contractor.name,
          entityType: 'WorkOrder',
          entityId: quote.workOrder.id,
        },
        { excludeUserId: actorUserId },
      );

      return updated;
    });
  }

  /**
   * M4 §7 — supports a revised quotation without destroying the original
   * commercial record. Allowed only once the quote already has real
   * commercial content (REQUESTED still uses plain submit()); terminal
   * statuses (DECLINED/WITHDRAWN/NOT_SELECTED/EXPIRED/SUPERSEDED) are
   * refused. Creates a brand-new ContractorQuote row — the old row's
   * commercial fields are never mutated, only its status/supersededAt
   * (see ContractorQuoteStatus.SUPERSEDED's own doc comment) — and, if
   * the old quote currently governs a WorkOrder's selectedQuoteId,
   * repoints that FK to the new quote in the same transaction. This
   * single repoint is what prevents a stale APPROVED quote from ever
   * being read by WorkOrdersService.updateStatus's READY release check
   * again — no special-casing needed there, since that check only ever
   * reads whatever selectedQuoteId currently points at.
   *
   * M5 — security fix (approval-policy revision bypass): a revision of an
   * AWARDED quote (workOrderId already set — Direct Work, or an RFQ quote
   * post-award) is exactly as much a fresh commercial commitment as
   * create()/QuoteRoundsService.award() are, and must resolve its own
   * Approval & Acceptance requirement the same way (chokepoint #1/#2 in
   * the M3 architecture design doc §10 — that table was never updated to
   * list revision as a fourth chokepoint, which is how this gap shipped).
   * Deliberately resolved fresh against the REVISED amount/terms, never
   * copied from the superseded quote's own frozen snapshot: a revision
   * that legitimately lowers the amount below a committee threshold must
   * resolve to the weaker requirement that genuinely applies today, the
   * same as a brand-new quote at that amount would — "never silently
   * weaken a requirement" (M3 design doc §5.2) means never retaining a
   * stronger requirement than the current policy+amount actually call
   * for, not freezing whatever the predecessor happened to need. A quote
   * not yet awarded (workOrderId still null — an RFQ quote revised before
   * selection) is left unresolved, exactly like submit(): receiving/
   * revising a not-yet-selected quote is still not the moment it becomes
   * the governing commercial commitment.
   */
  async reviseQuote(
    organisationId: string,
    actorUserId: string,
    quoteId: string,
    input: ReviseQuoteInput,
  ) {
    const quote = await this.getOwnedQuote(organisationId, quoteId);
    if (!REVISABLE_STATUSES.includes(quote.status as (typeof REVISABLE_STATUSES)[number])) {
      throw new ConflictError(
        `Cannot revise a quote in ${quote.status} status — a quote still awaiting its first response uses the plain submit action instead`,
      );
    }
    this.assertGoverningQuoteNotIssued(quote);

    const ctx = quoteContext(quote);
    const maintenanceRequestId = quote.workOrder?.maintenanceRequestId ?? null;

    const resolution = quote.workOrderId
      ? await this.resolveDirectWorkApprovalRequirement(
          organisationId,
          ctx.propertyId,
          quote.workOrderId,
          input.amount,
          quote.currencyCode,
        )
      : null;

    const revised = await this.prisma.$transaction(async (tx) => {
      await this.lockWorkOrderForGoverningQuoteChange(tx, quote);
      const created = await tx.contractorQuote.create({
        data: {
          organisationId,
          workOrderId: quote.workOrderId,
          quoteRoundId: quote.quoteRoundId,
          contractorId: quote.contractorId,
          source: quote.source,
          currencyCode: quote.currencyCode,
          amount: input.amount,
          description: input.description ?? undefined,
          proposedStartAt: input.proposedStartAt ?? undefined,
          estimatedDuration: input.estimatedDuration ?? undefined,
          inclusions: input.inclusions ?? undefined,
          exclusions: input.exclusions ?? undefined,
          warrantyInfo: input.warrantyInfo ?? undefined,
          amountExclGst: input.amountExclGst ?? undefined,
          gstAmount: input.gstAmount ?? undefined,
          quotationReference: input.quotationReference ?? undefined,
          quotationDate: input.quotationDate ?? undefined,
          validUntil: input.validUntil ?? undefined,
          managerNotes: input.managerNotes ?? undefined,
          status: 'SUBMITTED',
          submittedAt: new Date(),
          previousQuoteId: quote.id,
          // A revision always starts its own workflow decision from
          // scratch — never inherits workflowMode/approvalStatus/
          // signatureStatus from the quote it supersedes. workflowMode
          // below is only ever a pre-selected suggestion (exactly like
          // create()'s own comment on this same field) — nothing starts
          // until a manager confirms via setWorkflowMode. requiredWorkflowMode
          // and approvalPolicySnapshot are the real floor/audit record and
          // are always stamped when this quote is awarded (workOrderId
          // set) — see this method's own doc comment for why a null
          // `resolution` (not yet awarded) correctly leaves all three null.
          workflowMode: resolution?.workflowMode ?? undefined,
          requiredWorkflowMode: resolution ? resolution.workflowMode : undefined,
          approvalPolicySnapshot: resolution
            ? (resolution as unknown as Prisma.InputJsonValue)
            : undefined,
        },
        include: quoteInclude,
      });

      await tx.contractorQuote.update({
        where: { id: quote.id },
        data: { status: 'SUPERSEDED', supersededAt: new Date() },
      });

      if (quote.workOrderId) {
        const workOrder = await tx.workOrder.findUnique({
          where: { id: quote.workOrderId },
          select: { selectedQuoteId: true },
        });
        if (workOrder?.selectedQuoteId === quote.id) {
          await tx.workOrder.update({
            where: { id: quote.workOrderId },
            data: { selectedQuoteId: created.id },
          });
        }
        // M8 rehearsal fix D-02 — the revision is now the governing quote;
        // its amount is the authorised original (pre-issuance only). Done
        // before the committee resubmission below, so the new pack and any
        // later issuance read the revised figure.
        await this.syncAuthorisedOriginalToGoverningQuote(tx, quote.workOrderId, created);
      }

      await recordActivity(tx, {
        organisationId,
        propertyId: ctx.propertyId,
        spaceId: ctx.spaceId,
        actorUserId,
        eventType: 'QUOTE_REVISED',
        entityType: ctx.entityType,
        entityId: ctx.entityId,
        title: `Quote revised: ${quote.contractor.name}`,
        description: `${created.amount} ${created.currencyCode} · ${ctx.title}`,
      });

      return created;
    });

    // M4 §7 — "ensure a revised quotation cannot inherit approval granted
    // to materially different commercial terms" / "integrate... with the
    // M3 submission-pack invalidation mechanism." Deliberately outside
    // the transaction above, mirroring every other *ViaCommitteeDecision
    // call site's own pattern of running its side effect in a separate
    // transaction. Reuses the exact already-built resubmission-
    // supersedes-prior-request mechanism from M3
    // (CommitteeApprovalRequestService.createRequest) rather than
    // inventing a second one.
    if (maintenanceRequestId) {
      const pendingRequest = await this.prisma.committeeApprovalRequest.findFirst({
        where: { maintenanceRequestId, status: 'PENDING', submissionPack: { variationId: null } },
        include: { submissionPack: { select: { scopeDescription: true, managerNotes: true } } },
      });
      if (pendingRequest) {
        // Constructed here, not in the constructor — see the
        // constructor's own comment on why (avoids an infinite
        // construction cycle through CommitteeDecisionService, which
        // itself constructs a QuotesService).
        const committeeApprovalRequests = new CommitteeApprovalRequestService(this.prisma);
        await committeeApprovalRequests.createRequest(
          organisationId,
          actorUserId,
          maintenanceRequestId,
          {
            scopeDescription: pendingRequest.submissionPack.scopeDescription,
            managerNotes: pendingRequest.submissionPack.managerNotes,
          },
        );
      }

      // M5 §2 — a commercial-term revision is exactly a "material change
      // to the underlying quotation"; any comparison already generated
      // for this request no longer reflects it.
      await markComparisonsStaleForMaintenanceRequest(this.prisma, maintenanceRequestId);
    }

    return revised;
  }

  private async startSignatureWorkflow(
    organisationId: string,
    actorUserId: string,
    quote: AwardedQuote,
    workflowMode: 'SIGNATURE_ONLY' | 'APPROVAL_THEN_SIGNATURE',
  ) {
    if (!waslSignService.isConfigured()) {
      throw new ConflictError(
        'Signature workflow is not available: WaslSign integration is not configured',
      );
    }

    const organisation = await this.prisma.organisation.findUniqueOrThrow({
      where: { id: organisationId },
    });
    // The authorised signatory is the real manager who confirmed this
    // workflow — a synthetic address here would mean WaslSign faithfully
    // emails a signing link to an inbox that can never exist.
    const actor = await this.prisma.user.findUniqueOrThrow({ where: { id: actorUserId } });
    let waslSignOrganisationId = organisation.waslSignOrganisationId;

    try {
      if (!waslSignOrganisationId) {
        waslSignOrganisationId = await waslSignService.provisionOrganisation(
          organisationId,
          organisation.name,
        );
        await this.prisma.organisation.update({
          where: { id: organisationId },
          data: { waslSignOrganisationId },
        });
      }

      const { bytes: documentBytes, signatureFields } = await generateQuoteAcceptanceDocument({
        organisationName: organisation.name,
        propertyName: quote.workOrder.property.name,
        spaceName: quote.workOrder.space?.name,
        workOrderTitle: quote.workOrder.title,
        workOrderId: quote.workOrder.id,
        maintenanceRequestId: quote.workOrder.maintenanceRequestId,
        contractorName: quote.contractor.name,
        scopeOfWork: quote.description ?? quote.workOrder.title,
        amount: quote.amount.toString(),
        currencyCode: quote.currencyCode,
      });

      const result = await waslSignService.createAgreementWorkflow({
        waslSignOrganisationId,
        sourceEntityId: quote.id,
        title: `${quote.workOrder.title} — Acceptance`,
        description: quote.description ?? undefined,
        signers: [
          {
            name: `${actor.firstName} ${actor.lastName} (Authorised Signatory)`,
            email: actor.email,
            signingOrder: 1,
            field: signatureFields[0],
          },
          {
            name: quote.contractor.name,
            email: quote.contractor.email,
            signingOrder: 2,
            field: signatureFields[1],
          },
        ],
        documentBase64: Buffer.from(documentBytes).toString('base64'),
        senderDisplayName: organisation.name,
      });

      return this.prisma.$transaction(async (tx) => {
        const updated = await tx.contractorQuote.update({
          where: { id: quote.id },
          data: {
            workflowMode,
            signatureStatus: 'PENDING',
            waslSignAgreementId: result.agreementId,
            waslSignStatus: result.status,
            status: 'UNDER_REVIEW',
          },
          include: quoteInclude,
        });

        await recordActivity(tx, {
          organisationId,
          propertyId: quote.workOrder.property.id,
          spaceId: quote.workOrder.space?.id ?? null,
          actorUserId,
          eventType: 'QUOTE_SIGNING_STARTED',
          entityType: 'WorkOrder',
          entityId: quote.workOrder.id,
          title: `Signing started: ${quote.workOrder.title}`,
          description: `${quote.amount} ${quote.currencyCode} · ${quote.contractor.name}`,
        });

        return updated;
      });
    } catch (err) {
      if (err instanceof WaslSignServiceError) {
        logger.error({ err, quoteId: quote.id }, 'Failed to start WaslSign workflow');
        throw new ConflictError(`Could not start the signature workflow: ${err.message}`);
      }
      throw err;
    }
  }

  /** Idempotent — a duplicate eventId is a guaranteed no-op (see the unique constraint on WaslSignWebhookEvent.eventId). */
  async handleWaslSignCallback(payload: {
    eventId: string;
    eventType: string;
    sourceEntityId: string;
    waslSignAgreementId: string;
  }) {
    try {
      await this.prisma.waslSignWebhookEvent.create({
        data: { eventId: payload.eventId, payload: payload as unknown as Prisma.InputJsonValue },
      });
    } catch (err) {
      if (
        err &&
        typeof err === 'object' &&
        'code' in err &&
        (err as { code: string }).code === 'P2002'
      ) {
        logger.info({ eventId: payload.eventId }, 'Duplicate WaslSign webhook event ignored');
        return { handled: false, reason: 'duplicate' as const };
      }
      throw err;
    }

    const quote = await this.prisma.contractorQuote.findFirst({
      where: { id: payload.sourceEntityId },
      include: quoteInclude,
    });
    if (!quote) {
      logger.warn({ payload }, 'WaslSign callback for unknown quote — ignored');
      return { handled: false, reason: 'unknown_quote' as const };
    }
    if (quote.waslSignAgreementId !== payload.waslSignAgreementId) {
      logger.warn(
        { payload, quoteId: quote.id },
        'WaslSign callback agreement id mismatch — ignored',
      );
      return { handled: false, reason: 'agreement_mismatch' as const };
    }
    // A quote only ever gets a waslSignAgreementId via startSignatureWorkflow,
    // which only ever runs on an AwardedQuote — so this always holds in
    // practice; asserted here purely so TypeScript knows it too.
    assertAwarded(quote);

    const signatureStatus = mapWaslSignEventToSignatureStatus(payload.eventType);
    if (!signatureStatus) {
      return { handled: false, reason: 'unrecognised_event' as const };
    }
    if (quote.signatureStatus === signatureStatus) {
      // Nothing actually changed (e.g. WaslSign's SIGNED and
      // WORKFLOW_COMPLETED events both land here) — no duplicate activity.
      return { handled: true as const, reason: 'no_change' as const };
    }

    const nowCompleting = signatureStatus === 'SIGNED';
    await this.prisma.$transaction(async (tx) => {
      await tx.contractorQuote.update({
        where: { id: quote.id },
        data: {
          signatureStatus,
          signedAt: nowCompleting ? new Date() : quote.signedAt,
          status: nowCompleting ? 'APPROVED' : quote.status,
        },
      });

      await recordActivity(tx, {
        organisationId: quote.organisationId,
        propertyId: quote.workOrder.property.id,
        spaceId: quote.workOrder.space?.id ?? null,
        eventType: nowCompleting ? 'QUOTE_SIGNED' : 'QUOTE_SUBMITTED',
        entityType: 'WorkOrder',
        entityId: quote.workOrder.id,
        title: nowCompleting
          ? `Agreement signed: ${quote.workOrder.title}`
          : `Signature update: ${quote.workOrder.title}`,
        description: `Status: ${signatureStatus}`,
      });

      if (nowCompleting) {
        await notifyOrgStaff(tx, quote.organisationId, {
          title: `Signature completed for ${quote.workOrder.title}`,
          body: quote.contractor.name,
          entityType: 'WorkOrder',
          entityId: quote.workOrder.id,
        });
      }
    });

    if (nowCompleting) {
      // No human actor for a webhook-driven completion — signer identities
      // are recorded in WaslSign's own audit trail, not duplicated here.
      await this.maybeReleaseWorkOrder(quote.organisationId, quote.workOrder.id, null);
    }

    return { handled: true as const };
  }
}
