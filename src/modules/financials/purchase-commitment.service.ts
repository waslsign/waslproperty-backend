import { randomUUID } from 'node:crypto';
import {
  Prisma,
  type PrismaClient,
  type PurchaseCommitmentOrigin,
  type PurchaseCommitmentStatus,
  type PurchaseCommitmentValuationBasis,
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
 *
 * M7 (maintenance-m7-architecture-design.md §2.3 D1, §7; ADR-035; ADR-036):
 *  - every *WithinTransaction method is lock-then-read: `SELECT … FOR
 *    UPDATE` on the commitment row first, then a fresh read — a decision is
 *    never taken on a value read before the lock;
 *  - lifecycle-managed commitments are NOT closed by consumption or an
 *    adjustment reaching zero outstanding (financial closeout is the one
 *    event that closes them — ADR-036 §3); manual commitments keep the
 *    existing auto-close;
 *  - the invoice-driven methods (consumeForInvoice / reverseInvoiceConsumption
 *    / closeLifecycleCommitment / applyObligationException /
 *    correctValuationBasis) are tx-composable only — no public route calls
 *    them directly; the work order invoice/closeout services do, under the
 *    canonical lock order (work_orders → … → purchase_commitments →
 *    financial_configurations).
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
  /** M7 (ADR-035 §4) — the budget valuation basis of every amount above. */
  valuationBasis: PurchaseCommitmentValuationBasis;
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
  /** M7 (ADR-035 §4) — defaults to GST_INCLUSIVE (the M6 behaviour). Set by
   * issuance from the scheme's GST registration on the issuance date. */
  valuationBasis?: PurchaseCommitmentValuationBasis;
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

const LOCKED_COMMITMENT_INCLUDE = {
  workOrder: { select: { maintenanceRequestId: true } },
} satisfies Prisma.PurchaseCommitmentInclude;

type LockedCommitment = Prisma.PurchaseCommitmentGetPayload<{ include: typeof LOCKED_COMMITMENT_INCLUDE }>;

/** M7 — the event source keys of the invoice-driven methods (ADR-036). */
export const COMMITMENT_SOURCE = {
  SUPPLIER_INVOICE: 'SUPPLIER_INVOICE',
  SUPPLIER_INVOICE_REVERSAL: 'SUPPLIER_INVOICE_REVERSAL',
  WORK_ORDER_FINANCIAL_CLOSEOUT: 'WORK_ORDER_FINANCIAL_CLOSEOUT',
  OBLIGATION_EXCEPTION: 'OBLIGATION_EXCEPTION',
  VALUATION_BASIS_CORRECTION: 'VALUATION_BASIS_CORRECTION',
} as const;

/** ADR-036 §3 — a lifecycle-managed commitment stays OPEN at zero
 * outstanding until financial closeout; a manual one auto-closes. */
function statusAfterReduction(commitment: LockedCommitment, newOutstanding: Prisma.Decimal): PurchaseCommitmentStatus {
  if (isLifecycleManaged(commitment)) return 'OPEN';
  return newOutstanding.lessThanOrEqualTo(0) ? 'CLOSED' : 'OPEN';
}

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
    valuationBasis: commitment.valuationBasis,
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

  /**
   * M7 D1 — lock-then-read. Takes the commitment row lock FIRST, then reads
   * the row fresh (READ COMMITTED: the read sees every write committed
   * before the lock was granted). Callers must never decide on a value read
   * before this call.
   */
  private async lockCommitment(
    tx: Prisma.TransactionClient,
    organisationId: string,
    id: string,
  ): Promise<LockedCommitment> {
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM "purchase_commitments" WHERE id = ${id} AND "organisationId" = ${organisationId} FOR UPDATE`;
    if (locked.length === 0) throw new NotFoundError('Purchase commitment not found');
    return tx.purchaseCommitment.findUniqueOrThrow({ where: { id }, include: LOCKED_COMMITMENT_INCLUDE });
  }

  /** Canonical order: purchase_commitments → financial_configurations. */
  private async lockConfiguration(tx: Prisma.TransactionClient, propertyId: string): Promise<void> {
    const configuration = await tx.financialConfiguration.findUnique({ where: { propertyId }, select: { id: true } });
    if (configuration) {
      await tx.$queryRaw`SELECT id FROM "financial_configurations" WHERE id = ${configuration.id} FOR UPDATE`;
    }
  }

  private async findSourceEvent(
    tx: Prisma.TransactionClient,
    purchaseCommitmentId: string,
    sourceType: string,
    sourceId: string,
    sourceEventVersion = 1,
  ) {
    return tx.purchaseCommitmentEvent.findUnique({
      where: {
        purchaseCommitmentId_sourceType_sourceId_sourceEventVersion: {
          purchaseCommitmentId,
          sourceType,
          sourceId,
          sourceEventVersion,
        },
      },
    });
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
          valuationBasis: input.valuationBasis ?? 'GST_INCLUSIVE',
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

    // M7 D1 — lock first, then read; then the configuration lock (canonical order).
    const commitment = await this.lockCommitment(tx, organisationId, id);
    if (commitment.status !== 'OPEN') {
      throw new ConflictError(`This commitment is ${commitment.status} and can no longer be adjusted.`);
    }
    await this.lockConfiguration(tx, commitment.propertyId);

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
        status: statusAfterReduction(commitment, newOutstanding),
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
      // M7 D1 — lock first, then read.
      const commitment = await this.lockCommitment(tx, organisationId, id);

      const existingEvent = await this.findSourceEvent(tx, commitment.id, sourceType, sourceId, sourceEventVersion);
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
        data: { consumedAmount: newConsumed, status: statusAfterReduction(commitment, newOutstanding) },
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
    // M7 D1 — lock first, then read.
    const commitment = await this.lockCommitment(tx, organisationId, commitmentId);

    const sourceType = 'WORK_ORDER_VARIATION';
    const sourceEventVersion = 1;
    const existingEvent = await this.findSourceEvent(tx, commitment.id, sourceType, sourceId, sourceEventVersion);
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
        status: statusAfterReduction(commitment, newOutstanding),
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
    await this.releaseLockedWithinTransaction(tx, organisationId, auth, id, input, options);
  }

  /** releaseCommitmentWithinTransaction's body; returns the RELEASED event id. */
  private async releaseLockedWithinTransaction(
    tx: Prisma.TransactionClient,
    organisationId: string,
    auth: AuthContext,
    id: string,
    input: ReleaseOrCancelPurchaseCommitmentInput,
    options: Pick<CommitmentWriteOptions, 'source'> = {},
  ): Promise<{ eventId: string; amount: Prisma.Decimal }> {
    if (!input.reason.trim()) {
      throw new ValidationError('A release requires a reason.');
    }
    const source = options.source ?? { sourceType: 'MANUAL', sourceId: randomUUID() };

    // M7 D1 — lock first, then read.
    const commitment = await this.lockCommitment(tx, organisationId, id);
    if (commitment.status !== 'OPEN') {
      throw new ConflictError(`This commitment is ${commitment.status} and can no longer be released.`);
    }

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

    const event = await tx.purchaseCommitmentEvent.create({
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
    return { eventId: event.id, amount };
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

    // M7 D1 — lock first, then read.
    const commitment = await this.lockCommitment(tx, organisationId, id);
    if (commitment.status !== 'OPEN') {
      throw new ConflictError(`This commitment is already ${commitment.status}.`);
    }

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

  // ---------------------------------------------------------------------
  // M7 — invoice-driven, tx-composable methods (ADR-035, ADR-036). Callers
  // hold the work order row lock (and the invoice lock where relevant)
  // already; these take purchase_commitments → financial_configurations.
  // ---------------------------------------------------------------------

  /**
   * ADR-036 §1 — consumes `amount` (the invoice's budget-basis amount, i.e.
   * exactly what its approval debited to the expense account) in the SAME
   * transaction as the invoice journal. Idempotent on (commitmentId,
   * 'SUPPLIER_INVOICE', invoiceId, 1): a repeat returns the existing event.
   * Requires OPEN and amount ≤ outstanding. A lifecycle-managed commitment
   * stays OPEN at zero outstanding (closed only by financial closeout).
   */
  async consumeForInvoiceWithinTransaction(
    tx: Prisma.TransactionClient,
    organisationId: string,
    commitmentId: string,
    amount: Prisma.Decimal,
    invoiceId: string,
    actorUserId: string | null,
  ): Promise<{ eventId: string }> {
    if (amount.lessThanOrEqualTo(0)) {
      throw new ValidationError('A consumption amount must be positive.');
    }
    const commitment = await this.lockCommitment(tx, organisationId, commitmentId);
    const existing = await this.findSourceEvent(tx, commitment.id, COMMITMENT_SOURCE.SUPPLIER_INVOICE, invoiceId);
    if (existing) return { eventId: existing.id };

    if (commitment.status !== 'OPEN') {
      throw new ConflictError(`This commitment is ${commitment.status} and can no longer be consumed.`);
    }
    const outstanding = outstandingOf(commitment);
    if (amount.greaterThan(outstanding)) {
      throw new ConflictError(
        `This would consume more than the outstanding commitment (${outstanding.toFixed(2)}).`,
      );
    }
    const newOutstanding = outstanding.minus(amount);
    await tx.purchaseCommitment.update({
      where: { id: commitment.id },
      data: {
        consumedAmount: commitment.consumedAmount.plus(amount),
        status: statusAfterReduction(commitment, newOutstanding),
      },
    });
    const event = await tx.purchaseCommitmentEvent.create({
      data: {
        purchaseCommitmentId: commitment.id,
        organisationId,
        propertyId: commitment.propertyId,
        eventType: 'CONSUMED',
        amount: amount.negated(),
        performedByUserId: actorUserId,
        sourceType: COMMITMENT_SOURCE.SUPPLIER_INVOICE,
        sourceId: invoiceId,
        sourceEventVersion: 1,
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
    return { eventId: event.id };
  }

  /**
   * ADR-036 §5 — a work-order invoice reversed BEFORE financial closeout:
   * writes CONSUMPTION_REVERSED (+amount; source 'SUPPLIER_INVOICE_REVERSAL',
   * invoiceId, 1) and decrements consumedAmount, so outstanding rises by
   * exactly what actual falls by. Idempotent. Requires OPEN and amount ≤
   * consumed. Never called after closeout (no silent restore).
   */
  async reverseInvoiceConsumptionWithinTransaction(
    tx: Prisma.TransactionClient,
    organisationId: string,
    commitmentId: string,
    amount: Prisma.Decimal,
    invoiceId: string,
    actorUserId: string | null,
  ): Promise<{ eventId: string }> {
    if (amount.lessThanOrEqualTo(0)) {
      throw new ValidationError('A consumption reversal amount must be positive.');
    }
    const commitment = await this.lockCommitment(tx, organisationId, commitmentId);
    const existing = await this.findSourceEvent(
      tx,
      commitment.id,
      COMMITMENT_SOURCE.SUPPLIER_INVOICE_REVERSAL,
      invoiceId,
    );
    if (existing) return { eventId: existing.id };

    if (commitment.status !== 'OPEN') {
      throw new ConflictError(
        `This commitment is ${commitment.status}; a consumption cannot be restored to it.`,
      );
    }
    if (amount.greaterThan(commitment.consumedAmount)) {
      throw new ConflictError(
        `Cannot restore more than the consumed amount (${commitment.consumedAmount.toFixed(2)}).`,
      );
    }
    await tx.purchaseCommitment.update({
      where: { id: commitment.id },
      data: { consumedAmount: commitment.consumedAmount.minus(amount) },
    });
    const event = await tx.purchaseCommitmentEvent.create({
      data: {
        purchaseCommitmentId: commitment.id,
        organisationId,
        propertyId: commitment.propertyId,
        eventType: 'CONSUMPTION_REVERSED',
        amount,
        reason: 'Supplier invoice reversed before financial closeout',
        performedByUserId: actorUserId,
        sourceType: COMMITMENT_SOURCE.SUPPLIER_INVOICE_REVERSAL,
        sourceId: invoiceId,
        sourceEventVersion: 1,
      },
    });
    return { eventId: event.id };
  }

  /**
   * ADR-036 §6 — financial closeout: releases the remaining outstanding
   * (RELEASED, source 'WORK_ORDER_FINANCIAL_CLOSEOUT', closeoutId) and sets
   * the commitment CLOSED. A commitment already CLOSED with nothing
   * outstanding (e.g. an M6 cancellation that retained nothing) is a no-op
   * release. CANCELLED is refused.
   */
  async closeLifecycleCommitmentWithinTransaction(
    tx: Prisma.TransactionClient,
    organisationId: string,
    auth: AuthContext,
    commitmentId: string,
    closeoutId: string,
    reason: string,
  ): Promise<{ releasedAmount: Prisma.Decimal; releaseEventId: string | null }> {
    const commitment = await this.lockCommitment(tx, organisationId, commitmentId);
    if (commitment.status === 'CANCELLED') {
      throw new ConflictError('This commitment was cancelled and cannot be closed out.');
    }
    const existing = await this.findSourceEvent(
      tx,
      commitment.id,
      COMMITMENT_SOURCE.WORK_ORDER_FINANCIAL_CLOSEOUT,
      closeoutId,
    );
    if (existing) {
      return { releasedAmount: existing.amount.negated(), releaseEventId: existing.id };
    }
    const outstanding = outstandingOf(commitment);
    let releasedAmount = new Prisma.Decimal(0);
    let releaseEventId: string | null = null;
    if (outstanding.greaterThan(0)) {
      if (commitment.status !== 'OPEN') {
        throw new ConflictError(`This commitment is ${commitment.status} and can no longer be released.`);
      }
      const released = await this.releaseLockedWithinTransaction(
        tx,
        organisationId,
        auth,
        commitment.id,
        { amount: outstanding.toFixed(2), reason },
        { source: { sourceType: COMMITMENT_SOURCE.WORK_ORDER_FINANCIAL_CLOSEOUT, sourceId: closeoutId } },
      );
      releasedAmount = released.amount;
      releaseEventId = released.eventId;
    }
    await tx.purchaseCommitment.update({ where: { id: commitment.id }, data: { status: 'CLOSED' } });
    return { releasedAmount, releaseEventId };
  }

  /**
   * ADR-036 §2 — obligation exception on a cancelled work order: raises the
   * committed amount by `amount` (the server-computed shortfall) so the one
   * invoice it is tied to can be approved. Reopens a CLOSED commitment
   * (REOPENED event) first; refuses CANCELLED. Runs the M2 over-budget gate
   * (authorizeAgainstBudget → decideOverBudget; RESTRICT requires
   * overrideReason + financials.approve). Idempotent on (commitmentId,
   * 'OBLIGATION_EXCEPTION', exceptionId).
   */
  async applyObligationExceptionWithinTransaction(
    tx: Prisma.TransactionClient,
    organisationId: string,
    auth: AuthContext,
    commitmentId: string,
    amount: Prisma.Decimal,
    exceptionId: string,
    reason: string,
    overrideReason?: string,
  ): Promise<{ eventId: string; overBudgetWarning: boolean; reopened: boolean }> {
    if (!reason.trim()) {
      throw new ValidationError('An obligation exception requires a reason.');
    }
    if (amount.lessThanOrEqualTo(0)) {
      throw new ValidationError('An obligation exception amount must be positive.');
    }
    const commitment = await this.lockCommitment(tx, organisationId, commitmentId);
    const existing = await this.findSourceEvent(tx, commitment.id, COMMITMENT_SOURCE.OBLIGATION_EXCEPTION, exceptionId);
    if (existing) return { eventId: existing.id, overBudgetWarning: false, reopened: false };
    if (commitment.status === 'CANCELLED') {
      throw new ConflictError(
        'This commitment was cancelled; an obligation exception cannot apply to it.',
        undefined,
        GovernanceErrorCode.OBLIGATION_EXCEPTION_NOT_APPLICABLE,
      );
    }
    await this.lockConfiguration(tx, commitment.propertyId);

    const newOutstanding = outstandingOf(commitment).plus(amount);
    const { overBudgetWarning } = await this.authorizeAgainstBudget(
      tx,
      auth,
      organisationId,
      commitment.propertyId,
      commitment.financialBudgetLineId,
      newOutstanding,
      overrideReason,
      commitment.id,
    );

    const reopened = commitment.status === 'CLOSED';
    if (reopened) {
      await tx.purchaseCommitmentEvent.create({
        data: {
          purchaseCommitmentId: commitment.id,
          organisationId,
          propertyId: commitment.propertyId,
          eventType: 'REOPENED',
          amount: new Prisma.Decimal(0),
          reason,
          performedByUserId: auth.userId,
          sourceType: COMMITMENT_SOURCE.OBLIGATION_EXCEPTION,
          sourceId: `${exceptionId}:reopen`,
        },
      });
      await recordActivity(tx, {
        organisationId,
        propertyId: commitment.propertyId,
        actorUserId: auth.userId,
        eventType: 'PURCHASE_COMMITMENT_REOPENED',
        entityType: 'PurchaseCommitment',
        entityId: commitment.id,
        title: `Purchase commitment reopened: ${commitment.publicReference}`,
        description: reason,
      });
    }

    await tx.purchaseCommitment.update({
      where: { id: commitment.id },
      data: { committedAmount: commitment.committedAmount.plus(amount), status: 'OPEN' },
    });
    const event = await tx.purchaseCommitmentEvent.create({
      data: {
        purchaseCommitmentId: commitment.id,
        organisationId,
        propertyId: commitment.propertyId,
        eventType: 'ADJUSTED',
        amount,
        reason,
        performedByUserId: auth.userId,
        sourceType: COMMITMENT_SOURCE.OBLIGATION_EXCEPTION,
        sourceId: exceptionId,
      },
    });
    if (overBudgetWarning && overrideReason) {
      await tx.purchaseCommitmentEvent.create({
        data: {
          purchaseCommitmentId: commitment.id,
          organisationId,
          propertyId: commitment.propertyId,
          eventType: 'OVERRIDE_APPLIED',
          amount,
          reason: overrideReason,
          performedByUserId: auth.userId,
          sourceType: COMMITMENT_SOURCE.OBLIGATION_EXCEPTION,
          sourceId: `${exceptionId}:override`,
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
      title: `Purchase commitment adjusted: ${commitment.publicReference} (${amount.toFixed(2)})`,
      description: reason,
    });
    return { eventId: event.id, overBudgetWarning, reopened };
  }

  /**
   * ADR-035 §5 — explicit, audited correction of a GST_INCLUSIVE commitment
   * to GST_EXCLUSIVE: one ADJUSTED event (source 'VALUATION_BASIS_CORRECTION',
   * commitmentId) of authorisedTotalExclGst − committedAmount, and the basis
   * flips. Only while nothing is consumed; the value must lie in
   * [floor(committed / 1.1, cent), committed] (GST content ≤ 1/11).
   */
  async correctValuationBasisWithinTransaction(
    tx: Prisma.TransactionClient,
    organisationId: string,
    auth: AuthContext,
    commitmentId: string,
    authorisedTotalExclGst: Prisma.Decimal,
    reason: string,
  ): Promise<{ eventId: string; deltaAmount: Prisma.Decimal }> {
    if (!reason.trim()) {
      throw new ValidationError('A valuation basis correction requires a reason.');
    }
    const commitment = await this.lockCommitment(tx, organisationId, commitmentId);
    if (commitment.valuationBasis === 'GST_EXCLUSIVE') {
      throw new ConflictError(
        'This commitment is already valued GST-exclusive.',
        undefined,
        GovernanceErrorCode.VALUATION_BASIS_CORRECTION_NOT_POSSIBLE,
      );
    }
    if (commitment.consumedAmount.greaterThan(0)) {
      throw new ConflictError(
        'Invoices have already consumed this commitment on its GST-inclusive basis — refer the correction to the accountant.',
        undefined,
        GovernanceErrorCode.VALUATION_BASIS_CORRECTION_NOT_POSSIBLE,
      );
    }
    if (commitment.status !== 'OPEN') {
      throw new ConflictError(
        `This commitment is ${commitment.status} and can no longer be corrected.`,
        undefined,
        GovernanceErrorCode.VALUATION_BASIS_CORRECTION_NOT_POSSIBLE,
      );
    }
    await this.lockConfiguration(tx, commitment.propertyId);

    const gross = commitment.committedAmount;
    const floor = gross.dividedBy(new Prisma.Decimal('1.1')).toDecimalPlaces(2, Prisma.Decimal.ROUND_DOWN);
    if (authorisedTotalExclGst.lessThan(floor) || authorisedTotalExclGst.greaterThan(gross)) {
      throw new ValidationError(
        `The GST-exclusive authorised total must lie between ${floor.toFixed(2)} and ${gross.toFixed(2)}.`,
        { minimum: floor.toFixed(2), maximum: gross.toFixed(2) },
        GovernanceErrorCode.VALUATION_BASIS_CORRECTION_OUT_OF_RANGE,
      );
    }
    const deltaAmount = authorisedTotalExclGst.minus(gross);
    if (outstandingOf(commitment).plus(deltaAmount).lessThan(0)) {
      throw new ConflictError(
        'This correction would make the outstanding commitment negative.',
        undefined,
        GovernanceErrorCode.VALUATION_BASIS_CORRECTION_NOT_POSSIBLE,
      );
    }
    await tx.purchaseCommitment.update({
      where: { id: commitment.id },
      data: { committedAmount: gross.plus(deltaAmount), valuationBasis: 'GST_EXCLUSIVE' },
    });
    const event = await tx.purchaseCommitmentEvent.create({
      data: {
        purchaseCommitmentId: commitment.id,
        organisationId,
        propertyId: commitment.propertyId,
        eventType: 'ADJUSTED',
        amount: deltaAmount,
        reason,
        performedByUserId: auth.userId,
        sourceType: COMMITMENT_SOURCE.VALUATION_BASIS_CORRECTION,
        sourceId: commitment.id,
      },
    });
    await recordActivity(tx, {
      organisationId,
      propertyId: commitment.propertyId,
      actorUserId: auth.userId,
      eventType: 'PURCHASE_COMMITMENT_VALUATION_CORRECTED',
      entityType: 'PurchaseCommitment',
      entityId: commitment.id,
      title: `Purchase commitment valuation corrected to GST-exclusive: ${commitment.publicReference} (${deltaAmount.toFixed(2)})`,
      description: reason,
    });
    return { eventId: event.id, deltaAmount };
  }
}
