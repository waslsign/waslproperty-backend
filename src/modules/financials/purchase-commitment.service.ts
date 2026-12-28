import { randomUUID } from 'node:crypto';
import {
  Prisma,
  type PrismaClient,
  type PurchaseCommitmentOrigin,
  type PurchaseCommitmentStatus,
} from '@prisma/client';
import { ConflictError, ForbiddenError, GovernanceErrorCode, NotFoundError, ValidationError } from '../../errors/AppError.js';
import { withPublicReference } from '../../lib/public-reference.js';
import type { AuthContext } from '../../middlewares/auth.middleware.js';
import { recordActivity } from '../activity/activity.js';
import { AuthorizationService } from '../authorization/authorization.service.js';
import { BudgetAvailabilityService } from './budget-availability.service.js';

/**
 * M2 (maintenance-financial integration) — see the "Maintenance-Financial
 * Integration: Purchase Commitments" section of prisma/schema.prisma for
 * the three load-bearing decisions this service exists to uphold:
 * encumbrance-only (never posts a JournalEntry), no stored running
 * balance (outstanding is always committedAmount - consumedAmount -
 * releasedAmount, computed here and in BudgetAvailabilityService, never
 * cached), and one commitment per Work Order.
 *
 * Capability gradient, mirroring this codebase's existing maker-checker
 * split (financials.manage for reversible/day-to-day actions,
 * financials.approve for actions that increase financial exposure) —
 * enforced primarily at the route layer (see purchase-commitments.routes.ts)
 * with one additional, data-dependent escalation check here: creating or
 * adjusting a commitment that would exceed available budget under
 * budgetControlMode = RESTRICT requires the caller to ALSO hold
 * financials.approve and supply a mandatory override reason, regardless of
 * what capability the route itself required to reach this method.
 *
 * Every mutating method is idempotent where a future automated producer
 * (M6/M7) will call it: consume/release/cancel accept an optional
 * sourceType/sourceId/sourceEventVersion and are a no-op (returning the
 * current view) on a repeated call with the same key — see
 * PurchaseCommitmentEvent's own @@unique.
 *
 * M6 final remediation (design doc §20.2) — manual-vs-lifecycle governance.
 * A commitment is LIFECYCLE-MANAGED when its work order is
 * maintenance-linked (has a maintenanceRequestId) or it was created by
 * formal issuance (origin = WORK_ORDER_ISSUANCE). The public, manually
 * invoked methods below (createCommitment / adjustCommitment /
 * consumeCommitment / releaseCommitment / cancelCommitment — the
 * /purchase-commitments API) refuse such commitments with a 409 naming the
 * legitimate path; the *WithinTransaction siblings used by issuance,
 * variation authorisation and the cancellation obligation assessment are
 * the only writers for them.
 */

export interface PurchaseCommitmentEventView {
  id: string;
  eventType: string;
  amount: string;
  reason: string | null;
  /** What produced the event: MANUAL, WORK_ORDER_ISSUANCE,
   * LEGACY_RECONCILIATION, WORK_ORDER_VARIATION, WORK_ORDER_CANCELLATION,
   * or a future M7 invoice source. */
  sourceType: string;
  performedByUserId: string | null;
  createdAt: string;
}

export interface PurchaseCommitmentView {
  id: string;
  publicReference: string;
  propertyId: string;
  workOrderId: string;
  financialFundId: string;
  financialBudgetLineId: string | null;
  originalCommittedAmount: string;
  committedAmount: string;
  consumedAmount: string;
  releasedAmount: string;
  outstandingAmount: string;
  status: PurchaseCommitmentStatus;
  origin: PurchaseCommitmentOrigin;
  /** True when manual adjust/consume/release/cancel is refused — see this
   * module's doc comment. */
  lifecycleManaged: boolean;
  currencyCode: string;
  /** True only on the response to the action that caused it — surfaced so
   * the caller can show "this was approved over budget" without a second
   * round trip; never stored on the commitment itself. */
  overBudgetWarning: boolean;
  createdAt: string;
  updatedAt: string;
  events?: PurchaseCommitmentEventView[];
}

export interface CreatePurchaseCommitmentInput {
  workOrderId: string;
  financialBudgetLineId?: string;
  financialFundId?: string;
  amount: string;
  overrideReason?: string;
}

/** Where a commitment event came from — recorded on PurchaseCommitmentEvent
 * (sourceType/sourceId) so every lifecycle-driven change is attributable to
 * the issuance, reconciliation, variation or cancellation that caused it. */
export interface CommitmentEventSource {
  sourceType: string;
  sourceId: string;
}

/** Called by authorizeAgainstBudget immediately BEFORE the existing
 * over-budget decision (decideOverBudget) whenever the proposed exposure
 * exceeds an APPROVED budget line's availability — lets a caller layer an
 * additional authority rule on top (issuance's scheme-policy committee
 * check, design doc §20.6). Never called for the no-approved-budget case. */
export type OverBudgetHook = (context: { available: string }) => Promise<void>;

export interface CommitmentWriteOptions {
  origin?: PurchaseCommitmentOrigin;
  source?: CommitmentEventSource;
  beforeOverBudgetDecision?: OverBudgetHook;
}

export interface LegacyManualCommitmentView {
  id: string;
  publicReference: string;
  organisationId: string;
  propertyId: string;
  workOrderId: string;
  workOrderPublicReference: string;
  workOrderStatus: string;
  maintenanceRequestId: string;
  committedAmount: string;
  outstandingAmount: string;
  status: PurchaseCommitmentStatus;
  createdAt: string;
  /** What the controlled reconciliation path will do with it. */
  reconciliationPath: 'RECONCILE_AT_ISSUANCE' | 'LIFECYCLE_MANAGED_AFTER_ISSUANCE' | 'CANCELLATION_ASSESSMENT_OR_NONE';
}

type ManualAction = 'create' | 'adjust' | 'consume' | 'release' | 'cancel';

const MANUAL_REFUSAL: Record<ManualAction, string> = {
  create:
    'This work order is maintenance-linked: its purchase commitment is created automatically when the work order is formally issued. Manual creation is not available.',
  adjust:
    'This commitment is managed by its work order lifecycle. Its amount changes only through formal issuance or an authorised work order variation, not a manual adjustment.',
  consume:
    'This commitment is managed by its work order lifecycle. Consumption will be recorded by supplier invoice matching (M7), not manually.',
  release:
    'This commitment is managed by its work order lifecycle. Unused commitment is released only through the work order’s cancellation obligation assessment (POST /work-orders/{id}/cancel).',
  cancel:
    'This commitment is managed by its work order lifecycle. It can only be released through the work order’s cancellation obligation assessment (POST /work-orders/{id}/cancel), not cancelled manually.',
};

/** See this module's doc comment. */
export function isLifecycleManaged(commitment: {
  origin: PurchaseCommitmentOrigin;
  workOrder: { maintenanceRequestId: string | null };
}): boolean {
  return commitment.origin === 'WORK_ORDER_ISSUANCE' || commitment.workOrder.maintenanceRequestId !== null;
}

export interface AdjustPurchaseCommitmentInput {
  deltaAmount: string;
  reason: string;
  overrideReason?: string;
}

export interface ReleaseOrCancelPurchaseCommitmentInput {
  amount?: string;
  reason: string;
}

export interface ConsumePurchaseCommitmentInput {
  amount: string;
  sourceType?: string;
  sourceId?: string;
  sourceEventVersion?: number;
}

const COMMITMENT_INCLUDE = {
  events: { orderBy: { createdAt: 'asc' as const } },
  workOrder: { select: { maintenanceRequestId: true } },
} satisfies Prisma.PurchaseCommitmentInclude;

type CommitmentWithEvents = Prisma.PurchaseCommitmentGetPayload<{ include: typeof COMMITMENT_INCLUDE }>;

function outstandingOf(commitment: {
  committedAmount: Prisma.Decimal;
  consumedAmount: Prisma.Decimal;
  releasedAmount: Prisma.Decimal;
}): Prisma.Decimal {
  return commitment.committedAmount.minus(commitment.consumedAmount).minus(commitment.releasedAmount);
}

function toView(commitment: CommitmentWithEvents, overBudgetWarning = false): PurchaseCommitmentView {
  return {
    id: commitment.id,
    publicReference: commitment.publicReference,
    propertyId: commitment.propertyId,
    workOrderId: commitment.workOrderId,
    financialFundId: commitment.financialFundId,
    financialBudgetLineId: commitment.financialBudgetLineId,
    originalCommittedAmount: commitment.originalCommittedAmount.toFixed(2),
    committedAmount: commitment.committedAmount.toFixed(2),
    consumedAmount: commitment.consumedAmount.toFixed(2),
    releasedAmount: commitment.releasedAmount.toFixed(2),
    outstandingAmount: outstandingOf(commitment).toFixed(2),
    status: commitment.status,
    origin: commitment.origin,
    lifecycleManaged: isLifecycleManaged(commitment),
    currencyCode: commitment.currencyCode,
    overBudgetWarning,
    createdAt: commitment.createdAt.toISOString(),
    updatedAt: commitment.updatedAt.toISOString(),
    events: commitment.events.map((e) => ({
      id: e.id,
      eventType: e.eventType,
      amount: e.amount.toFixed(2),
      reason: e.reason,
      sourceType: e.sourceType,
      performedByUserId: e.performedByUserId,
      createdAt: e.createdAt.toISOString(),
    })),
  };
}

export class PurchaseCommitmentService {
  private readonly authz: AuthorizationService;
  private readonly availability: BudgetAvailabilityService;

  constructor(private readonly prisma: PrismaClient) {
    this.authz = new AuthorizationService(prisma);
    this.availability = new BudgetAvailabilityService(prisma);
  }

  async get(organisationId: string, id: string): Promise<PurchaseCommitmentView> {
    const commitment = await this.prisma.purchaseCommitment.findFirst({
      where: { id, organisationId },
      include: COMMITMENT_INCLUDE,
    });
    if (!commitment) throw new NotFoundError('Purchase commitment not found');
    return toView(commitment);
  }

  /** Null (not a NotFoundError) when the work order has no commitment yet —
   * callers (e.g. the Work Order detail page) use this to render "no
   * commitment created" rather than treating absence as an error. */
  async getByWorkOrderId(organisationId: string, workOrderId: string): Promise<PurchaseCommitmentView | null> {
    const commitment = await this.prisma.purchaseCommitment.findFirst({
      where: { workOrderId, organisationId },
      include: COMMITMENT_INCLUDE,
    });
    return commitment ? toView(commitment) : null;
  }

  /**
   * Design doc §20.2 — read-only legacy assessment: every MANUAL commitment
   * on a maintenance-linked work order (created through the M2 manual
   * endpoint before the remediation closed it, or backfilled MANUAL by the
   * remediation migration). Never mutates anything. Scoped to one
   * organisation when given; the dev assessment script calls it unscoped.
   */
  async listLegacyManualCommitments(organisationId?: string): Promise<LegacyManualCommitmentView[]> {
    const rows = await this.prisma.purchaseCommitment.findMany({
      where: {
        origin: 'MANUAL',
        workOrder: { maintenanceRequestId: { not: null } },
        ...(organisationId ? { organisationId } : {}),
      },
      include: { workOrder: { select: { publicReference: true, status: true, maintenanceRequestId: true } } },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((row) => ({
      id: row.id,
      publicReference: row.publicReference,
      organisationId: row.organisationId,
      propertyId: row.propertyId,
      workOrderId: row.workOrderId,
      workOrderPublicReference: row.workOrder.publicReference,
      workOrderStatus: row.workOrder.status,
      maintenanceRequestId: row.workOrder.maintenanceRequestId!,
      committedAmount: row.committedAmount.toFixed(2),
      outstandingAmount: outstandingOf(row).toFixed(2),
      status: row.status,
      createdAt: row.createdAt.toISOString(),
      reconciliationPath:
        row.workOrder.status === 'DRAFT' || row.workOrder.status === 'READY'
          ? 'RECONCILE_AT_ISSUANCE'
          : row.workOrder.status === 'CANCELLED'
            ? 'CANCELLATION_ASSESSMENT_OR_NONE'
            : 'LIFECYCLE_MANAGED_AFTER_ISSUANCE',
    }));
  }

  /** §20.2 — refuses a MANUAL (API-invoked) mutation of a lifecycle-managed
   * commitment. Read inside the caller's transaction. */
  private async assertManualMutationAllowed(
    tx: Prisma.TransactionClient,
    organisationId: string,
    commitmentId: string,
    action: Exclude<ManualAction, 'create'>,
  ): Promise<void> {
    const commitment = await tx.purchaseCommitment.findFirst({
      where: { id: commitmentId, organisationId },
      select: { origin: true, workOrder: { select: { maintenanceRequestId: true } } },
    });
    if (!commitment) throw new NotFoundError('Purchase commitment not found');
    if (isLifecycleManaged(commitment)) {
      throw new ConflictError(MANUAL_REFUSAL[action], undefined, GovernanceErrorCode.COMMITMENT_LIFECYCLE_MANAGED);
    }
  }

  /** Resolves (and validates) the fund + optional budget line a new
   * commitment should attach to — either explicitly via
   * financialBudgetLineId (whose own fund then governs), or a bare
   * financialFundId when no approved budget exists yet for this property
   * (see BudgetAvailabilityService's own `noApprovedBudget` case). */
  private async resolveFundAndBudgetLine(
    tx: Prisma.TransactionClient,
    organisationId: string,
    propertyId: string,
    input: { financialBudgetLineId?: string; financialFundId?: string },
  ) {
    if (input.financialBudgetLineId) {
      const line = await tx.financialBudgetLine.findFirst({
        where: { id: input.financialBudgetLineId, organisationId, propertyId },
      });
      if (!line) throw new NotFoundError('Budget line not found');
      if (input.financialFundId && input.financialFundId !== line.financialFundId) {
        throw new ValidationError('The given fund does not match the selected budget line’s own fund.');
      }
      return { financialFundId: line.financialFundId, financialBudgetLineId: line.id };
    }
    if (!input.financialFundId) {
      throw new ValidationError('Provide a financialBudgetLineId, or a financialFundId when no approved budget exists yet.');
    }
    const fund = await tx.financialFund.findFirst({ where: { id: input.financialFundId, organisationId, propertyId } });
    if (!fund) throw new NotFoundError('Fund not found');
    return { financialFundId: fund.id, financialBudgetLineId: null as string | null };
  }

  /** Shared over-budget decision for create/adjust — see this module's
   * doc comment on the capability gradient. Throws if the amount can't be
   * accepted; returns whether a warning should be surfaced otherwise. */
  private async authorizeAgainstBudget(
    tx: Prisma.TransactionClient,
    auth: AuthContext,
    organisationId: string,
    propertyId: string,
    financialBudgetLineId: string | null,
    proposedOutstandingDelta: Prisma.Decimal,
    overrideReason: string | undefined,
    excludeCommitmentId?: string,
    beforeOverBudgetDecision?: OverBudgetHook,
  ): Promise<{ overBudgetWarning: boolean }> {
    if (!financialBudgetLineId) {
      // No approved budget to compare against at all — treated the same
      // as over-budget-unknown, never a silent $0-available assumption.
      return this.decideOverBudget(tx, auth, propertyId, overrideReason, 'This property has no approved budget yet.');
    }

    const availability = await this.availability.computeForBudgetLine(
      organisationId,
      propertyId,
      financialBudgetLineId,
      tx,
      excludeCommitmentId,
    );
    if ('noApprovedBudget' in availability) {
      return this.decideOverBudget(tx, auth, propertyId, overrideReason, 'This property has no approved budget yet.');
    }

    const remainingAfter = new Prisma.Decimal(availability.available).minus(proposedOutstandingDelta);
    if (remainingAfter.greaterThanOrEqualTo(0)) {
      return { overBudgetWarning: false };
    }
    if (beforeOverBudgetDecision) {
      await beforeOverBudgetDecision({ available: availability.available });
    }
    return this.decideOverBudget(
      tx,
      auth,
      propertyId,
      overrideReason,
      `This would exceed the available budget (${availability.available} available).`,
    );
  }

  private async decideOverBudget(
    tx: Prisma.TransactionClient,
    auth: AuthContext,
    propertyId: string,
    overrideReason: string | undefined,
    message: string,
  ): Promise<{ overBudgetWarning: boolean }> {
    const configuration = await tx.financialConfiguration.findUnique({ where: { propertyId } });
    const mode = configuration?.budgetControlMode ?? 'RESTRICT';
    if (mode === 'WARN') {
      return { overBudgetWarning: true };
    }
    // RESTRICT: only an explicit, reasoned override from a financials.
    // approve holder lets this through — "do not silently allow an
    // over-budget commitment" (client's M2 §5).
    if (!overrideReason || !overrideReason.trim()) {
      throw new ConflictError(
        `${message} Provide an authorised override reason to proceed.`,
        undefined,
        GovernanceErrorCode.BUDGET_OVERRIDE_REASON_REQUIRED,
      );
    }
    const canApprove = await this.authz.can(auth, 'financials.approve', propertyId);
    if (!canApprove) {
      throw new ForbiddenError(
        'Overriding a budget restriction requires financials.approve.',
        undefined,
        GovernanceErrorCode.BUDGET_OVERRIDE_REQUIRES_APPROVAL,
      );
    }
    return { overBudgetWarning: true };
  }

  async createCommitment(
    organisationId: string,
    auth: AuthContext,
    input: CreatePurchaseCommitmentInput,
  ): Promise<PurchaseCommitmentView> {
    const { commitmentId, overBudgetWarning } = await this.prisma.$transaction(async (tx) => {
      // §20.2 — manual creation is refused for a maintenance-linked work
      // order; issuance (createCommitmentWithinTransaction, called directly)
      // is the only creator for those.
      const workOrder = await tx.workOrder.findFirst({
        where: { id: input.workOrderId, organisationId },
        select: { maintenanceRequestId: true },
      });
      if (!workOrder) throw new NotFoundError('Work order not found');
      if (workOrder.maintenanceRequestId) {
        throw new ConflictError(MANUAL_REFUSAL.create, undefined, GovernanceErrorCode.COMMITMENT_LIFECYCLE_MANAGED);
      }
      return this.createCommitmentWithinTransaction(tx, organisationId, auth, input);
    });

    const commitment = await this.prisma.purchaseCommitment.findFirst({
      where: { id: commitmentId, organisationId },
      include: COMMITMENT_INCLUDE,
    });
    if (!commitment) throw new NotFoundError('Purchase commitment not found');
    return toView(commitment, overBudgetWarning);
  }

  /**
   * Tx-composable sibling of createCommitment — see maintenance-m6
   * architecture design doc §9.1. Callers that already hold an open
   * transaction (e.g. WorkOrdersService.issueWorkOrder, which must create
   * the commitment atomically with issuance itself) pass their own `tx`
   * here instead of going through the public method's own
   * `this.prisma.$transaction`, so a failure anywhere in the outer
   * transaction rolls back the commitment too. All reads/writes below use
   * `tx` exclusively — never `this.prisma` — so nothing here reads outside
   * the caller's transaction snapshot or locks.
   */
  async createCommitmentWithinTransaction(
    tx: Prisma.TransactionClient,
    organisationId: string,
    auth: AuthContext,
    input: CreatePurchaseCommitmentInput,
    options: CommitmentWriteOptions = {},
  ): Promise<{ commitmentId: string; overBudgetWarning: boolean }> {
    const workOrder = await tx.workOrder.findFirst({ where: { id: input.workOrderId, organisationId } });
    if (!workOrder) throw new NotFoundError('Work order not found');
    // M3 (design doc §10 chokepoint #8) — a commitment represents a real
    // commercial exposure; a DRAFT work order has not yet cleared its own
    // Approval & Acceptance (or committee) gate to reach READY/ISSUED, so
    // no encumbrance should exist against the budget for it yet. A
    // CANCELLED work order never gets a new commitment either.
    if (workOrder.status === 'DRAFT' || workOrder.status === 'CANCELLED') {
      throw new ConflictError(
        `Cannot create a purchase commitment while the work order is ${workOrder.status.toLowerCase()} — it must first reach Ready.`,
      );
    }
    const existing = await tx.purchaseCommitment.findUnique({ where: { workOrderId: input.workOrderId } });
    if (existing) {
      throw new ConflictError(
        'This work order already has a purchase commitment — adjust, release, or cancel the existing one instead of creating a second.',
      );
    }
    const amount = new Prisma.Decimal(input.amount);
    if (amount.lessThanOrEqualTo(0)) {
      throw new ValidationError('A commitment amount must be positive.');
    }

    const configuration = await tx.financialConfiguration.findUnique({ where: { propertyId: workOrder.propertyId } });
    if (!configuration) {
      throw new ConflictError('Start financial setup for this property before creating a purchase commitment.');
    }
    await tx.$queryRaw`SELECT id FROM "financial_configurations" WHERE id = ${configuration.id} FOR UPDATE`;

    const { financialFundId, financialBudgetLineId } = await this.resolveFundAndBudgetLine(
      tx,
      organisationId,
      workOrder.propertyId,
      input,
    );

    const { overBudgetWarning } = await this.authorizeAgainstBudget(
      tx,
      auth,
      organisationId,
      workOrder.propertyId,
      financialBudgetLineId,
      amount,
      input.overrideReason,
      undefined,
      options.beforeOverBudgetDecision,
    );

    const origin = options.origin ?? 'MANUAL';
    const source = options.source ?? { sourceType: 'MANUAL', sourceId: randomUUID() };

    const commitment = await withPublicReference('PCOM', (publicReference) =>
      tx.purchaseCommitment.create({
        data: {
          publicReference,
          organisationId,
          propertyId: workOrder.propertyId,
          financialConfigurationId: configuration.id,
          financialFundId,
          financialBudgetLineId,
          workOrderId: workOrder.id,
          originalCommittedAmount: amount,
          committedAmount: amount,
          currencyCode: workOrder.currencyCode,
          origin,
        },
      }),
    );

    await tx.purchaseCommitmentEvent.create({
      data: {
        purchaseCommitmentId: commitment.id,
        organisationId,
        propertyId: workOrder.propertyId,
        eventType: 'CREATED',
        amount,
        reason: overBudgetWarning ? (input.overrideReason ?? null) : null,
        performedByUserId: auth.userId,
        sourceType: source.sourceType,
        sourceId: source.sourceId,
      },
    });
    if (overBudgetWarning && input.overrideReason) {
      await tx.purchaseCommitmentEvent.create({
        data: {
          purchaseCommitmentId: commitment.id,
          organisationId,
          propertyId: workOrder.propertyId,
          eventType: 'OVERRIDE_APPLIED',
          amount,
          reason: input.overrideReason,
          performedByUserId: auth.userId,
          sourceType: source.sourceType,
          // Distinct key from the CREATED event above (same source).
          sourceId: `${source.sourceId}:override`,
        },
      });
    }

    await recordActivity(tx, {
      organisationId,
      propertyId: workOrder.propertyId,
      actorUserId: auth.userId,
      eventType: 'PURCHASE_COMMITMENT_CREATED',
      entityType: 'PurchaseCommitment',
      entityId: commitment.id,
      title: `Purchase commitment created: ${commitment.publicReference} (${amount.toFixed(2)})`,
    });

    return { commitmentId: commitment.id, overBudgetWarning };
  }

  async adjustCommitment(
    organisationId: string,
    auth: AuthContext,
    id: string,
    input: AdjustPurchaseCommitmentInput,
  ): Promise<PurchaseCommitmentView> {
    if (!input.reason.trim()) {
      throw new ValidationError('An adjustment requires a reason.');
    }
    const deltaAmount = new Prisma.Decimal(input.deltaAmount);
    if (deltaAmount.isZero()) {
      throw new ValidationError('An adjustment must be non-zero.');
    }

    const overBudgetWarning = await this.prisma.$transaction(async (tx) => {
      await this.assertManualMutationAllowed(tx, organisationId, id, 'adjust');
      return this.adjustCommitmentWithinTransaction(tx, organisationId, auth, id, input);
    });

    const commitment = await this.prisma.purchaseCommitment.findFirst({
      where: { id, organisationId },
      include: COMMITMENT_INCLUDE,
    });
    if (!commitment) throw new NotFoundError('Purchase commitment not found');
    return toView(commitment, overBudgetWarning);
  }

  /** Tx-composable sibling of adjustCommitment — see createCommitmentWithinTransaction's doc comment. */
  async adjustCommitmentWithinTransaction(
    tx: Prisma.TransactionClient,
    organisationId: string,
    auth: AuthContext,
    id: string,
    input: AdjustPurchaseCommitmentInput,
    options: Pick<CommitmentWriteOptions, 'source' | 'beforeOverBudgetDecision'> = {},
  ): Promise<boolean> {
    if (!input.reason.trim()) {
      throw new ValidationError('An adjustment requires a reason.');
    }
    const deltaAmount = new Prisma.Decimal(input.deltaAmount);
    if (deltaAmount.isZero()) {
      throw new ValidationError('An adjustment must be non-zero.');
    }
    const source = options.source ?? { sourceType: 'MANUAL', sourceId: randomUUID() };

    const commitment = await tx.purchaseCommitment.findFirst({ where: { id, organisationId } });
    if (!commitment) throw new NotFoundError('Purchase commitment not found');
    if (commitment.status !== 'OPEN') {
      throw new ConflictError(`This commitment is ${commitment.status} and can no longer be adjusted.`);
    }
    await tx.$queryRaw`SELECT id FROM "purchase_commitments" WHERE id = ${commitment.id} FOR UPDATE`;

    const configuration = await tx.financialConfiguration.findUnique({ where: { propertyId: commitment.propertyId } });
    if (configuration) {
      await tx.$queryRaw`SELECT id FROM "financial_configurations" WHERE id = ${configuration.id} FOR UPDATE`;
    }

    const newOutstanding = outstandingOf(commitment).plus(deltaAmount);
    if (newOutstanding.lessThan(0)) {
      throw new ValidationError('This adjustment would make the outstanding commitment negative.');
    }

    let overBudgetWarning = false;
    if (deltaAmount.greaterThan(0)) {
      // excludeCommitmentId makes `available` exclude this commitment's
      // entire existing exposure, not just the delta — so what must fit
      // within that headroom is the new TOTAL outstanding, not the delta
      // alone, or an already-over-budget commitment could be bumped up
      // further without ever re-triggering the check.
      ({ overBudgetWarning } = await this.authorizeAgainstBudget(
        tx,
        auth,
        organisationId,
        commitment.propertyId,
        commitment.financialBudgetLineId,
        newOutstanding,
        input.overrideReason,
        commitment.id,
        options.beforeOverBudgetDecision,
      ));
    }

    await tx.purchaseCommitment.update({
      where: { id: commitment.id },
      data: {
        committedAmount: commitment.committedAmount.plus(deltaAmount),
        status: newOutstanding.lessThanOrEqualTo(0) ? 'CLOSED' : 'OPEN',
      },
    });

    await tx.purchaseCommitmentEvent.create({
      data: {
        purchaseCommitmentId: commitment.id,
        organisationId,
        propertyId: commitment.propertyId,
        eventType: 'ADJUSTED',
        amount: deltaAmount,
        reason: input.reason,
        performedByUserId: auth.userId,
        sourceType: source.sourceType,
        sourceId: source.sourceId,
      },
    });
    if (overBudgetWarning && input.overrideReason) {
      await tx.purchaseCommitmentEvent.create({
        data: {
          purchaseCommitmentId: commitment.id,
          organisationId,
          propertyId: commitment.propertyId,
          eventType: 'OVERRIDE_APPLIED',
          amount: deltaAmount,
          reason: input.overrideReason,
          performedByUserId: auth.userId,
          sourceType: source.sourceType,
          sourceId: `${source.sourceId}:override`,
        },
      });
    }

    await recordActivity(tx, {
      organisationId,
      propertyId: commitment.propertyId,
      actorUserId: auth.userId,
      eventType: 'PURCHASE_COMMITMENT_ADJUSTED',
      entityType: 'PurchaseCommitment',
      entityId: commitment.id,
      title: `Purchase commitment adjusted: ${commitment.publicReference} (${deltaAmount.toFixed(2)})`,
    });

    return overBudgetWarning;
  }

  async consumeCommitment(
    organisationId: string,
    actorUserId: string | null,
    id: string,
    input: ConsumePurchaseCommitmentInput,
  ): Promise<PurchaseCommitmentView> {
    const amount = new Prisma.Decimal(input.amount);
    if (amount.lessThanOrEqualTo(0)) {
      throw new ValidationError('A consumption amount must be positive.');
    }
    const sourceType = input.sourceType ?? 'MANUAL';
    const sourceId = input.sourceId ?? randomUUID();
    const sourceEventVersion = input.sourceEventVersion ?? 1;

    await this.prisma.$transaction(async (tx) => {
      await this.assertManualMutationAllowed(tx, organisationId, id, 'consume');
      const commitment = await tx.purchaseCommitment.findFirst({ where: { id, organisationId } });
      if (!commitment) throw new NotFoundError('Purchase commitment not found');
      await tx.$queryRaw`SELECT id FROM "purchase_commitments" WHERE id = ${commitment.id} FOR UPDATE`;

      const existingEvent = await tx.purchaseCommitmentEvent.findUnique({
        where: {
          purchaseCommitmentId_sourceType_sourceId_sourceEventVersion: {
            purchaseCommitmentId: commitment.id,
            sourceType,
            sourceId,
            sourceEventVersion,
          },
        },
      });
      if (existingEvent) return; // already applied — idempotent no-op

      if (commitment.status !== 'OPEN') {
        throw new ConflictError(`This commitment is ${commitment.status} and can no longer be consumed.`);
      }
      const outstanding = outstandingOf(commitment);
      if (amount.greaterThan(outstanding)) {
        throw new ValidationError(`This would consume more than the outstanding commitment (${outstanding.toFixed(2)}).`);
      }

      const newConsumed = commitment.consumedAmount.plus(amount);
      const newOutstanding = outstanding.minus(amount);

      await tx.purchaseCommitment.update({
        where: { id: commitment.id },
        data: { consumedAmount: newConsumed, status: newOutstanding.lessThanOrEqualTo(0) ? 'CLOSED' : 'OPEN' },
      });

      await tx.purchaseCommitmentEvent.create({
        data: {
          purchaseCommitmentId: commitment.id,
          organisationId,
          propertyId: commitment.propertyId,
          eventType: 'CONSUMED',
          amount: amount.negated(),
          performedByUserId: actorUserId,
          sourceType,
          sourceId,
          sourceEventVersion,
        },
      });

      await recordActivity(tx, {
        organisationId,
        propertyId: commitment.propertyId,
        actorUserId,
        eventType: 'PURCHASE_COMMITMENT_CONSUMED',
        entityType: 'PurchaseCommitment',
        entityId: commitment.id,
        title: `Purchase commitment consumed: ${commitment.publicReference} (${amount.toFixed(2)})`,
      });
    });

    return this.get(organisationId, id);
  }

  /**
   * M6 (design doc §11) — applies a commitment-amount change that a
   * SEPARATE approval workflow has already authorised (a Work Order
   * variation reaching APPROVED — see WorkOrderVariationsService's
   * recordAuthorised, this method's only caller). Deliberately never
   * re-runs authorizeAgainstBudget/decideOverBudget: that interactive
   * gate exists for a manually-initiated adjustCommitment call with a
   * live user able to supply an override reason, which a variation's own
   * workflow completion (sometimes system-triggered — e.g. a committee
   * decision or a WaslSign signature webhook, with no live actor at all)
   * can never provide. The variation's own resolveVariationApprovalRequirement
   * already re-evaluates over-budget-triggered committee escalation
   * against the correct revised total before it can ever reach APPROVED
   * (see that method's own doc comment) — re-gating the same expenditure
   * a second time here, through a differently-scoped financials.approve
   * check, would block an already-authorised variation on a redundant
   * permission a committee decision has no way to satisfy. Never blocks
   * on insufficient budget; the only hard guard kept is the structural
   * one (never a negative outstanding amount) every other adjustment path
   * also enforces.
   */
  async applyAuthorisedAdjustmentWithinTransaction(
    tx: Prisma.TransactionClient,
    organisationId: string,
    commitmentId: string,
    deltaAmount: Prisma.Decimal,
    reason: string,
    performedByUserId: string | null,
    /** The variation's own id — a deterministic idempotency key, not a
     * fresh randomUUID() per call. recordAuthorised's own caller
     * (approve()/approveViaCommitteeDecision()) checks
     * `approvalStatus !== 'PENDING'` using an object read before its own
     * transaction opens, with no row lock — a pre-existing race in this
     * codebase (QuotesService.approve() has the same shape), out of scope
     * to fix here, but one a concurrent duplicate call through this method
     * must never be allowed to double-apply. Exactly one ADJUSTED event
     * should ever exist per variation-approval, so (sourceType, sourceId,
     * sourceEventVersion) = ('WORK_ORDER_VARIATION', variation.id, 1) is
     * the correct compound key — same pattern consumeCommitment already
     * uses for its own idempotency.
     */
    sourceId: string,
  ): Promise<void> {
    const commitment = await tx.purchaseCommitment.findFirst({ where: { id: commitmentId, organisationId } });
    if (!commitment) throw new NotFoundError('Purchase commitment not found');
    await tx.$queryRaw`SELECT id FROM "purchase_commitments" WHERE id = ${commitment.id} FOR UPDATE`;

    const sourceType = 'WORK_ORDER_VARIATION';
    const sourceEventVersion = 1;
    const existingEvent = await tx.purchaseCommitmentEvent.findUnique({
      where: {
        purchaseCommitmentId_sourceType_sourceId_sourceEventVersion: {
          purchaseCommitmentId: commitment.id,
          sourceType,
          sourceId,
          sourceEventVersion,
        },
      },
    });
    if (existingEvent) return; // already applied — idempotent no-op

    if (commitment.status !== 'OPEN') {
      throw new ConflictError(`This commitment is ${commitment.status} and can no longer be adjusted.`);
    }

    const newOutstanding = outstandingOf(commitment).plus(deltaAmount);
    if (newOutstanding.lessThan(0)) {
      throw new ValidationError('This adjustment would make the outstanding commitment negative.');
    }

    await tx.purchaseCommitment.update({
      where: { id: commitment.id },
      data: {
        committedAmount: commitment.committedAmount.plus(deltaAmount),
        status: newOutstanding.lessThanOrEqualTo(0) ? 'CLOSED' : 'OPEN',
      },
    });

    await tx.purchaseCommitmentEvent.create({
      data: {
        purchaseCommitmentId: commitment.id,
        organisationId,
        propertyId: commitment.propertyId,
        eventType: 'ADJUSTED',
        amount: deltaAmount,
        reason,
        performedByUserId,
        sourceType,
        sourceId,
        sourceEventVersion,
      },
    });

    await recordActivity(tx, {
      organisationId,
      propertyId: commitment.propertyId,
      actorUserId: performedByUserId,
      eventType: 'PURCHASE_COMMITMENT_ADJUSTED',
      entityType: 'PurchaseCommitment',
      entityId: commitment.id,
      title: `Purchase commitment adjusted: ${commitment.publicReference} (${deltaAmount.toFixed(2)})`,
      description: reason,
    });
  }

  async releaseCommitment(
    organisationId: string,
    auth: AuthContext,
    id: string,
    input: ReleaseOrCancelPurchaseCommitmentInput,
  ): Promise<PurchaseCommitmentView> {
    await this.prisma.$transaction(async (tx) => {
      await this.assertManualMutationAllowed(tx, organisationId, id, 'release');
      await this.releaseCommitmentWithinTransaction(tx, organisationId, auth, id, input);
    });
    return this.get(organisationId, id);
  }

  /** Tx-composable sibling of releaseCommitment — see createCommitmentWithinTransaction's doc comment. */
  async releaseCommitmentWithinTransaction(
    tx: Prisma.TransactionClient,
    organisationId: string,
    auth: AuthContext,
    id: string,
    input: ReleaseOrCancelPurchaseCommitmentInput,
    options: Pick<CommitmentWriteOptions, 'source'> = {},
  ): Promise<void> {
    if (!input.reason.trim()) {
      throw new ValidationError('A release requires a reason.');
    }
    const source = options.source ?? { sourceType: 'MANUAL', sourceId: randomUUID() };

    const commitment = await tx.purchaseCommitment.findFirst({ where: { id, organisationId } });
    if (!commitment) throw new NotFoundError('Purchase commitment not found');
    if (commitment.status !== 'OPEN') {
      throw new ConflictError(`This commitment is ${commitment.status} and can no longer be released.`);
    }
    await tx.$queryRaw`SELECT id FROM "purchase_commitments" WHERE id = ${commitment.id} FOR UPDATE`;

    const outstanding = outstandingOf(commitment);
    const amount = input.amount ? new Prisma.Decimal(input.amount) : outstanding;
    if (amount.lessThanOrEqualTo(0)) {
      throw new ValidationError('A release amount must be positive.');
    }
    if (amount.greaterThan(outstanding)) {
      throw new ValidationError(`This would release more than the outstanding commitment (${outstanding.toFixed(2)}).`);
    }

    const newReleased = commitment.releasedAmount.plus(amount);
    const newOutstanding = outstanding.minus(amount);

    await tx.purchaseCommitment.update({
      where: { id: commitment.id },
      data: { releasedAmount: newReleased, status: newOutstanding.lessThanOrEqualTo(0) ? 'CLOSED' : 'OPEN' },
    });

    await tx.purchaseCommitmentEvent.create({
      data: {
        purchaseCommitmentId: commitment.id,
        organisationId,
        propertyId: commitment.propertyId,
        eventType: 'RELEASED',
        amount: amount.negated(),
        reason: input.reason,
        performedByUserId: auth.userId,
        sourceType: source.sourceType,
        sourceId: source.sourceId,
      },
    });

    await recordActivity(tx, {
      organisationId,
      propertyId: commitment.propertyId,
      actorUserId: auth.userId,
      eventType: 'PURCHASE_COMMITMENT_RELEASED',
      entityType: 'PurchaseCommitment',
      entityId: commitment.id,
      title: `Purchase commitment released: ${commitment.publicReference} (${amount.toFixed(2)})`,
    });
  }

  async cancelCommitment(
    organisationId: string,
    auth: AuthContext,
    id: string,
    input: ReleaseOrCancelPurchaseCommitmentInput,
  ): Promise<PurchaseCommitmentView> {
    await this.prisma.$transaction(async (tx) => {
      await this.assertManualMutationAllowed(tx, organisationId, id, 'cancel');
      await this.cancelCommitmentWithinTransaction(tx, organisationId, auth, id, input);
    });
    return this.get(organisationId, id);
  }

  /** Tx-composable sibling of cancelCommitment — see createCommitmentWithinTransaction's doc comment. */
  async cancelCommitmentWithinTransaction(
    tx: Prisma.TransactionClient,
    organisationId: string,
    auth: AuthContext,
    id: string,
    input: ReleaseOrCancelPurchaseCommitmentInput,
  ): Promise<void> {
    if (!input.reason.trim()) {
      throw new ValidationError('A cancellation requires a reason.');
    }

    const commitment = await tx.purchaseCommitment.findFirst({ where: { id, organisationId } });
    if (!commitment) throw new NotFoundError('Purchase commitment not found');
    if (commitment.status !== 'OPEN') {
      throw new ConflictError(`This commitment is already ${commitment.status}.`);
    }
    await tx.$queryRaw`SELECT id FROM "purchase_commitments" WHERE id = ${commitment.id} FOR UPDATE`;

    const outstanding = outstandingOf(commitment);

    await tx.purchaseCommitment.update({
      where: { id: commitment.id },
      data: { releasedAmount: commitment.releasedAmount.plus(outstanding), status: 'CANCELLED' },
    });

    await tx.purchaseCommitmentEvent.create({
      data: {
        purchaseCommitmentId: commitment.id,
        organisationId,
        propertyId: commitment.propertyId,
        eventType: 'CANCELLED',
        amount: outstanding.negated(),
        reason: input.reason,
        performedByUserId: auth.userId,
        sourceType: 'MANUAL',
        sourceId: randomUUID(),
      },
    });

    await recordActivity(tx, {
      organisationId,
      propertyId: commitment.propertyId,
      actorUserId: auth.userId,
      eventType: 'PURCHASE_COMMITMENT_CANCELLED',
      entityType: 'PurchaseCommitment',
      entityId: commitment.id,
      title: `Purchase commitment cancelled: ${commitment.publicReference}`,
    });
  }
}
