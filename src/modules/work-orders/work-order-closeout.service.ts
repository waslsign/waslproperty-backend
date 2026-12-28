import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient, type PurchaseCommitment, type WorkOrder } from '@prisma/client';
import { ConflictError, ForbiddenError, GovernanceErrorCode, NotFoundError, ValidationError } from '../../errors/AppError.js';
import type { AuthContext } from '../../middlewares/auth.middleware.js';
import { recordActivity } from '../activity/activity.js';
import { AuthorizationService } from '../authorization/authorization.service.js';
import { PurchaseCommitmentService } from '../financials/purchase-commitment.service.js';
import { notifyOrgStaff } from '../notifications/notifications.js';
import { evaluateCompletionRequirements } from './completion-requirements.js';
import { lockWorkOrder } from './work-order-attachments.service.js';
import { computeWorkOrderFinancialStatus, type WorkOrderFinancialStatus } from './work-order-financial-status.js';
import { revokeWorkOrderSubmissionTokens } from './work-order-submission-links.service.js';
import type { FinancialCloseoutInput } from './work-order-invoices.schemas.js';

/**
 * M7 — maintenance-m7-architecture-design.md §16 (client §12), ADR-036 §5.
 * Financial closeout is separate from operational completion: COMPLETED
 * never releases anything. Closeout is an explicit, audited human action
 * (financials.manage + financials.approve, 403
 * CLOSEOUT_REQUIRES_FINANCIAL_APPROVAL) that:
 *   1. re-checks every closeout requirement under the work order → commitment
 *      row locks (lock-then-read, §7.1);
 *   2. refuses when the outstanding commitment differs from the amount the
 *      approver saw (409 CLOSEOUT_RELEASE_AMOUNT_CHANGED);
 *   3. releases the unused commitment and sets it CLOSED through
 *      PurchaseCommitmentService.closeLifecycleCommitmentWithinTransaction
 *      (source WORK_ORDER_FINANCIAL_CLOSEOUT/closeoutId — idempotent);
 *   4. records the insert-only WorkOrderFinancialCloseout row, revokes every
 *      contractor submission link, records activity and notifies staff.
 * It never creates, edits or reverses a journal. "Financially closed" is
 * derived (work-order-financial-status.ts): closeout AND fully paid.
 */

type Client = PrismaClient | Prisma.TransactionClient;

export type CloseoutCheckCode =
  | 'COMPLETION_ACCEPTED'
  | 'EVIDENCE_SATISFIED'
  | 'NO_DRAFT_INVOICES'
  | 'NO_UNPROCESSED_INVOICE_SUBMISSIONS'
  | 'NO_PENDING_VARIATIONS'
  | 'OBLIGATIONS_CONFIRMED';

export interface CloseoutCheck {
  code: CloseoutCheckCode;
  satisfied: boolean;
  message: string;
  data: Record<string, unknown>;
}

const ZERO = new Prisma.Decimal(0);

function outstandingOf(commitment: PurchaseCommitment | null): Prisma.Decimal {
  if (!commitment || commitment.status !== 'OPEN') return ZERO;
  return commitment.committedAmount.minus(commitment.consumedAmount).minus(commitment.releasedAmount);
}

/** The structural (record-derived) closeout checks. Pure reads. */
async function structuralChecks(client: Client, workOrder: WorkOrder, commitment: PurchaseCommitment | null): Promise<CloseoutCheck[]> {
  const cancelled = workOrder.status === 'CANCELLED';
  const [assessment, draftInvoices, receivedSubmissions, pendingVariations] = await Promise.all([
    client.workOrderCancellationAssessment.findUnique({ where: { workOrderId: workOrder.id }, select: { id: true } }),
    client.workOrderInvoiceMatch.findMany({
      where: { workOrderId: workOrder.id, status: 'DRAFT', supplierInvoice: { status: 'DRAFT' } },
      select: { supplierInvoiceId: true, supplierInvoice: { select: { invoiceNumber: true } } },
    }),
    client.workOrderSubmission.findMany({
      where: { workOrderId: workOrder.id, kind: 'INVOICE', status: 'RECEIVED' },
      select: { id: true, declaredInvoiceNumber: true },
    }),
    client.workOrderVariation.findMany({ where: { workOrderId: workOrder.id, status: 'PENDING_APPROVAL' }, select: { id: true } }),
  ]);

  const checks: CloseoutCheck[] = [];
  if (cancelled) {
    const ok = assessment !== null || commitment === null;
    checks.push({
      code: 'COMPLETION_ACCEPTED',
      satisfied: ok,
      message: ok
        ? 'The work order was cancelled and its remaining obligations were assessed.'
        : 'The cancelled work order has a commitment but no obligation assessment.',
      data: { cancelled: true, assessmentId: assessment?.id ?? null },
    });
    checks.push({
      code: 'EVIDENCE_SATISFIED',
      satisfied: true,
      message: 'Completion evidence does not apply to a cancelled work order.',
      data: { applicable: false, missing: [] },
    });
  } else {
    const accepted = workOrder.status === 'COMPLETED';
    checks.push({
      code: 'COMPLETION_ACCEPTED',
      satisfied: accepted,
      message: accepted ? 'Completion has been verified and accepted.' : 'A manager must verify and accept completion first.',
      data: { status: workOrder.status },
    });
    const evaluation = await evaluateCompletionRequirements(client, workOrder);
    checks.push({
      code: 'EVIDENCE_SATISFIED',
      satisfied: evaluation.allMandatorySatisfied,
      message: evaluation.allMandatorySatisfied
        ? 'Every applicable mandatory completion requirement is satisfied or excepted.'
        : `Missing mandatory evidence: ${evaluation.missing.map((m) => m.label).join(', ')}.`,
      data: { applicable: true, missing: evaluation.missing },
    });
  }
  checks.push({
    code: 'NO_DRAFT_INVOICES',
    satisfied: draftInvoices.length === 0,
    message:
      draftInvoices.length === 0
        ? 'No invoice is awaiting review.'
        : `${draftInvoices.length} invoice(s) still awaiting review — approve, reject or unlink them.`,
    data: { invoices: draftInvoices.map((d) => ({ invoiceId: d.supplierInvoiceId, invoiceNumber: d.supplierInvoice.invoiceNumber })) },
  });
  checks.push({
    code: 'NO_UNPROCESSED_INVOICE_SUBMISSIONS',
    satisfied: receivedSubmissions.length === 0,
    message:
      receivedSubmissions.length === 0
        ? 'No contractor invoice submission is waiting to be processed.'
        : `${receivedSubmissions.length} contractor invoice submission(s) must be converted or rejected.`,
    data: { submissions: receivedSubmissions.map((s) => ({ submissionId: s.id, invoiceNumber: s.declaredInvoiceNumber })) },
  });
  checks.push({
    code: 'NO_PENDING_VARIATIONS',
    satisfied: pendingVariations.length === 0,
    message:
      pendingVariations.length === 0
        ? 'No variation is pending approval.'
        : `${pendingVariations.length} variation(s) are pending approval — decide them first.`,
    data: { variationIds: pendingVariations.map((v) => v.id) },
  });
  return checks;
}

export interface CloseoutReadiness {
  workOrderId: string;
  applicable: boolean;
  alreadyClosed: boolean;
  closeout: CloseoutView | null;
  checks: CloseoutCheck[];
  requiredConfirmations: Array<'noFurtherObligationsConfirmed' | 'noFurtherInvoicesExpected'>;
  releasableAmount: string;
  commitment: WorkOrderFinancialStatus['commitment'];
  canClose: boolean;
  viewer: { canRecordCloseout: boolean };
}

export interface CloseoutView {
  id: string;
  workOrderId: string;
  purchaseCommitmentId: string | null;
  releasedAmount: string;
  releaseEventId: string | null;
  noFurtherObligationsConfirmed: boolean;
  noFurtherInvoicesExpected: boolean;
  checklistSnapshot: unknown;
  notes: string | null;
  closedBy: { id: string; firstName: string; lastName: string };
  closedAt: string;
}

const closeoutInclude = { closedBy: { select: { id: true, firstName: true, lastName: true } } } satisfies Prisma.WorkOrderFinancialCloseoutInclude;

function closeoutView(row: Prisma.WorkOrderFinancialCloseoutGetPayload<{ include: typeof closeoutInclude }>): CloseoutView {
  return {
    id: row.id,
    workOrderId: row.workOrderId,
    purchaseCommitmentId: row.purchaseCommitmentId,
    releasedAmount: row.releasedAmount.toFixed(2),
    releaseEventId: row.releaseEventId,
    noFurtherObligationsConfirmed: row.noFurtherObligationsConfirmed,
    noFurtherInvoicesExpected: row.noFurtherInvoicesExpected,
    checklistSnapshot: row.checklistSnapshot,
    notes: row.notes,
    closedBy: row.closedBy,
    closedAt: row.closedAt.toISOString(),
  };
}

export class WorkOrderCloseoutService {
  private readonly authz: AuthorizationService;
  private readonly commitments: PurchaseCommitmentService;

  constructor(private readonly prisma: PrismaClient) {
    this.authz = new AuthorizationService(prisma);
    this.commitments = new PurchaseCommitmentService(prisma);
  }

  private async hasCloseoutAuthority(auth: AuthContext, propertyId: string): Promise<boolean> {
    return (await this.authz.can(auth, 'financials.manage', propertyId)) && (await this.authz.can(auth, 'financials.approve', propertyId));
  }

  /** GET /work-orders/:id/financial-status (§3.3). */
  async financialStatus(organisationId: string, workOrderId: string): Promise<WorkOrderFinancialStatus> {
    return computeWorkOrderFinancialStatus(this.prisma, organisationId, workOrderId);
  }

  /** GET /work-orders/:id/financial-closeout — readiness (no writes). */
  async readiness(organisationId: string, auth: AuthContext, workOrderId: string): Promise<CloseoutReadiness> {
    const workOrder = await this.prisma.workOrder.findFirst({ where: { id: workOrderId, organisationId } });
    if (!workOrder) throw new NotFoundError('Work order not found');
    const [commitment, linkedInvoices, closeout, status, canRecord] = await Promise.all([
      this.prisma.purchaseCommitment.findUnique({ where: { workOrderId } }),
      this.prisma.workOrderInvoiceMatch.count({ where: { workOrderId, status: { not: 'UNLINKED' } } }),
      this.prisma.workOrderFinancialCloseout.findUnique({ where: { workOrderId }, include: closeoutInclude }),
      computeWorkOrderFinancialStatus(this.prisma, organisationId, workOrderId),
      this.hasCloseoutAuthority(auth, workOrder.propertyId),
    ]);
    const applicable = commitment !== null || linkedInvoices > 0;
    const checks = applicable ? await structuralChecks(this.prisma, workOrder, commitment) : [];
    return {
      workOrderId,
      applicable,
      alreadyClosed: closeout !== null,
      closeout: closeout ? closeoutView(closeout) : null,
      checks,
      requiredConfirmations: ['noFurtherObligationsConfirmed', 'noFurtherInvoicesExpected'],
      releasableAmount: outstandingOf(commitment).toFixed(2),
      commitment: status.commitment,
      canClose: applicable && closeout === null && checks.every((c) => c.satisfied),
      viewer: { canRecordCloseout: canRecord },
    };
  }

  /** POST /work-orders/:id/financial-closeout. Lock order: WO → commitment. */
  async closeOut(organisationId: string, auth: AuthContext, workOrderId: string, input: FinancialCloseoutInput) {
    const owned = await this.prisma.workOrder.findFirst({ where: { id: workOrderId, organisationId }, select: { id: true, propertyId: true } });
    if (!owned) throw new NotFoundError('Work order not found');
    if (!(await this.hasCloseoutAuthority(auth, owned.propertyId))) {
      throw new ForbiddenError(
        'Financial closeout releases the unused commitment and needs both financials.manage and financials.approve.',
        undefined,
        GovernanceErrorCode.CLOSEOUT_REQUIRES_FINANCIAL_APPROVAL,
      );
    }
    const expected = new Prisma.Decimal(input.expectedReleaseAmount);

    const closeoutId = await this.prisma.$transaction(async (tx) => {
      const workOrder = await lockWorkOrder(tx, workOrderId);
      if (await tx.workOrderFinancialCloseout.findUnique({ where: { workOrderId }, select: { id: true } })) {
        throw new ConflictError('This work order has already been financially closed out.', undefined, GovernanceErrorCode.CLOSEOUT_ALREADY_RECORDED);
      }
      const candidate = await tx.purchaseCommitment.findUnique({ where: { workOrderId }, select: { id: true } });
      let commitment: PurchaseCommitment | null = null;
      if (candidate) {
        await tx.$queryRaw`SELECT id FROM "purchase_commitments" WHERE id = ${candidate.id} FOR UPDATE`;
        commitment = await tx.purchaseCommitment.findUniqueOrThrow({ where: { id: candidate.id } });
      }
      const linkedInvoices = await tx.workOrderInvoiceMatch.count({ where: { workOrderId, status: { not: 'UNLINKED' } } });
      if (!commitment && linkedInvoices === 0) {
        throw new ConflictError(
          'This work order has no purchase commitment and no linked invoices — there is nothing to close out.',
          undefined,
          GovernanceErrorCode.CLOSEOUT_NOT_APPLICABLE,
        );
      }

      const checks = await structuralChecks(tx, workOrder, commitment);
      const confirmed = input.noFurtherObligationsConfirmed && input.noFurtherInvoicesExpected;
      checks.push({
        code: 'OBLIGATIONS_CONFIRMED',
        satisfied: confirmed,
        message: confirmed
          ? 'No further contractual obligations or invoices are expected.'
          : 'Confirm that no further obligations remain and no further invoices are expected.',
        data: { noFurtherObligationsConfirmed: input.noFurtherObligationsConfirmed, noFurtherInvoicesExpected: input.noFurtherInvoicesExpected },
      });
      const failed = checks.filter((c) => !c.satisfied);
      if (failed.length > 0) {
        throw new ValidationError(
          `Financial closeout is blocked: ${failed.map((c) => c.message).join(' ')}`,
          { checks },
          GovernanceErrorCode.FINANCIAL_CLOSEOUT_BLOCKED,
        );
      }

      const outstanding = outstandingOf(commitment);
      if (!outstanding.equals(expected)) {
        throw new ConflictError(
          `The unused commitment is now ${outstanding.toFixed(2)}, not ${expected.toFixed(2)}. Review the current figures and confirm again.`,
          { expectedReleaseAmount: expected.toFixed(2), currentReleaseAmount: outstanding.toFixed(2) },
          GovernanceErrorCode.CLOSEOUT_RELEASE_AMOUNT_CHANGED,
        );
      }

      const id = randomUUID();
      let releasedAmount = ZERO;
      let releaseEventId: string | null = null;
      if (commitment && commitment.status !== 'CANCELLED') {
        const reason = `Financial closeout of work order ${workOrder.publicReference}: no further obligations${input.notes ? ` — ${input.notes}` : ''}`;
        const released = await this.commitments.closeLifecycleCommitmentWithinTransaction(tx, organisationId, auth, commitment.id, id, reason);
        releasedAmount = released.releasedAmount;
        releaseEventId = released.releaseEventId;
      }

      await tx.workOrderFinancialCloseout.create({
        data: {
          id,
          organisationId,
          propertyId: workOrder.propertyId,
          workOrderId,
          purchaseCommitmentId: commitment?.id ?? null,
          releasedAmount,
          releaseEventId,
          noFurtherObligationsConfirmed: input.noFurtherObligationsConfirmed,
          noFurtherInvoicesExpected: input.noFurtherInvoicesExpected,
          checklistSnapshot: {
            checks: checks.map((c) => ({ code: c.code, satisfied: c.satisfied, message: c.message })),
            workOrderStatus: workOrder.status,
            outstandingBeforeRelease: outstanding.toFixed(2),
            commitmentStatusBefore: commitment?.status ?? null,
          } as Prisma.InputJsonValue,
          notes: input.notes ?? null,
          closedByUserId: auth.userId,
        },
      });

      await revokeWorkOrderSubmissionTokens(tx, workOrderId, 'FINANCIALLY_CLOSED', auth.userId);

      await recordActivity(tx, {
        organisationId,
        propertyId: workOrder.propertyId,
        spaceId: workOrder.spaceId,
        actorUserId: auth.userId,
        eventType: 'WORK_ORDER_FINANCIAL_CLOSEOUT',
        entityType: 'WorkOrder',
        entityId: workOrderId,
        title: `Financial closeout recorded: ${workOrder.title}`,
        description: releasedAmount.greaterThan(0) ? `Unused commitment released: ${releasedAmount.toFixed(2)}` : 'No unused commitment to release.',
        metadata: {
          closeoutId: id,
          commitmentId: commitment?.id ?? null,
          releasedAmount: releasedAmount.toFixed(2),
          releaseEventId,
        },
      });
      await notifyOrgStaff(
        tx,
        organisationId,
        {
          title: `Financial closeout recorded: ${workOrder.title}`,
          body: `Unused commitment released: ${releasedAmount.toFixed(2)} ${commitment?.currencyCode ?? workOrder.currencyCode}.`,
          entityType: 'WorkOrder',
          entityId: workOrderId,
        },
        { excludeUserId: auth.userId },
      );
      return id;
    });

    const [closeout, financialStatus] = await Promise.all([
      this.prisma.workOrderFinancialCloseout.findUniqueOrThrow({ where: { id: closeoutId }, include: closeoutInclude }),
      computeWorkOrderFinancialStatus(this.prisma, organisationId, workOrderId),
    ]);
    return { closeout: closeoutView(closeout), financialStatus };
  }
}
