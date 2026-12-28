import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient, type WorkOrderInvoiceMatch } from '@prisma/client';
import { AppError, ConflictError, GovernanceErrorCode, NotFoundError, ValidationError } from '../../errors/AppError.js';
import { formatDateOnly, parseDateOnly } from '../../lib/dateOnly.js';
import { isDevFaultActive } from '../../lib/devSafety.js';
import type { AuthContext } from '../../middlewares/auth.middleware.js';
import { recordActivity } from '../activity/activity.js';
import { GstRegistrationService } from '../financials/gst-registration.service.js';
import { PurchaseCommitmentService } from '../financials/purchase-commitment.service.js';
import {
  assertApprovalJournalReconciles,
  lockFinancialConfiguration,
  lockSupplierInvoice,
  normaliseInvoiceNumber,
  SUPPLIER_INVOICE_VIEW_INCLUDE,
  SupplierInvoiceService,
  toSupplierInvoiceView,
  type SupplierInvoiceView,
} from '../financials/supplier-invoices.service.js';
import { notifyOrgStaff } from '../notifications/notifications.js';
import { invalidateFinancialApprovalForProperty } from '../onboarding/onboarding-financial-approval.js';
import {
  buildAuthorisedExpenditureSummary,
  evaluateInvoiceMatch,
  type AuthorisedExpenditureSummary,
  type InvoiceMatchEvaluation,
  type MatchOverrides,
} from './invoice-matching.js';
import { lockWorkOrder } from './work-order-attachments.service.js';
import { renderSubmissionRejectedEmail, sendTruthfully, type EmailOutcome } from './work-order-submission.email.js';
import type {
  ApproveWorkOrderInvoiceInput,
  CreateWorkOrderInvoiceInput,
  LinkWorkOrderInvoiceInput,
  ObligationExceptionInput,
  ReverseWorkOrderInvoiceInput,
  UpdateWorkOrderInvoiceInput,
  ValuationBasisCorrectionInput,
} from './work-order-invoices.schemas.js';

/**
 * M7 — maintenance-m7-architecture-design.md §10 (intake), §11 (atomic
 * approval), §14 (reversal), §15 (cancelled work orders / obligation
 * exceptions), §13.5 (valuation-basis correction); ADR-035, ADR-036.
 *
 * Canonical lock order (§7.1), every path:
 *   work_orders → supplier_invoices → purchase_commitments → financial_configurations
 * Each lock is followed by a fresh read; nothing read before a lock is
 * used for a decision.
 *
 * This service never creates a parallel invoice or accounting engine: the
 * SupplierInvoice is created / posted / reversed through
 * SupplierInvoiceService and the commitment is consumed / restored through
 * PurchaseCommitmentService, inside the transaction this service owns.
 * No AI service, job or tool calls any of these methods (§17.3).
 */

type Tx = Prisma.TransactionClient;

const ZERO = new Prisma.Decimal(0);

const MATCH_INCLUDE = {
  supplierInvoice: { include: SUPPLIER_INVOICE_VIEW_INCLUDE },
  linkedBy: { select: { id: true, firstName: true, lastName: true } },
  approvedBy: { select: { id: true, firstName: true, lastName: true } },
} satisfies Prisma.WorkOrderInvoiceMatchInclude;
type MatchWithInvoice = Prisma.WorkOrderInvoiceMatchGetPayload<{ include: typeof MATCH_INCLUDE }>;

export interface WorkOrderInvoiceMatchView {
  id: string;
  workOrderId: string;
  supplierInvoiceId: string;
  invoiceKind: string;
  intakeChannel: string;
  status: string;
  declaredCurrencyCode: string;
  invoiceDocumentId: string | null;
  submissionId: string | null;
  lastEvaluatedAt: string | null;
  lastEvaluation: unknown;
  linkedBy: { id: string; firstName: string; lastName: string } | null;
  linkedAt: string;
  unlinkedAt: string | null;
  unlinkReason: string | null;
  approvedAt: string | null;
  approvedBy: { id: string; firstName: string; lastName: string } | null;
  approvedBasisAmount: string | null;
  approvedValuationBasis: string | null;
  commitmentConsumptionEventId: string | null;
  acknowledgedWarnings: unknown;
  acknowledgementNote: string | null;
  reversedAt: string | null;
  consumptionRestored: boolean | null;
  consumptionReversalEventId: string | null;
}

function matchView(match: MatchWithInvoice): WorkOrderInvoiceMatchView {
  return {
    id: match.id,
    workOrderId: match.workOrderId,
    supplierInvoiceId: match.supplierInvoiceId,
    invoiceKind: match.invoiceKind,
    intakeChannel: match.intakeChannel,
    status: match.status,
    declaredCurrencyCode: match.declaredCurrencyCode,
    invoiceDocumentId: match.invoiceDocumentId,
    submissionId: match.submissionId,
    lastEvaluatedAt: match.lastEvaluatedAt ? match.lastEvaluatedAt.toISOString() : null,
    lastEvaluation: match.lastEvaluation ?? null,
    linkedBy: match.linkedBy,
    linkedAt: match.linkedAt.toISOString(),
    unlinkedAt: match.unlinkedAt ? match.unlinkedAt.toISOString() : null,
    unlinkReason: match.unlinkReason,
    approvedAt: match.approvedAt ? match.approvedAt.toISOString() : null,
    approvedBy: match.approvedBy,
    approvedBasisAmount: match.approvedBasisAmount ? match.approvedBasisAmount.toFixed(2) : null,
    approvedValuationBasis: match.approvedValuationBasis,
    commitmentConsumptionEventId: match.commitmentConsumptionEventId,
    acknowledgedWarnings: match.acknowledgedWarnings ?? [],
    acknowledgementNote: match.acknowledgementNote,
    reversedAt: match.reversedAt ? match.reversedAt.toISOString() : null,
    consumptionRestored: match.consumptionRestored,
    consumptionReversalEventId: match.consumptionReversalEventId,
  };
}

export interface WorkOrderInvoiceEntry {
  invoice: SupplierInvoiceView;
  match: WorkOrderInvoiceMatchView;
}

function evaluationCache(evaluation: InvoiceMatchEvaluation): Prisma.InputJsonValue {
  return {
    status: evaluation.status,
    findings: evaluation.findings,
    basisAmount: evaluation.basisAmount,
    gstTreatment: evaluation.gstTreatment,
    gstRegistrationStatus: evaluation.gstRegistrationStatus,
    evaluatedAt: evaluation.evaluatedAt,
  } as unknown as Prisma.InputJsonValue;
}

export class WorkOrderInvoiceService {
  private readonly supplierInvoices: SupplierInvoiceService;
  private readonly commitments: PurchaseCommitmentService;
  private readonly gst: GstRegistrationService;

  constructor(private readonly prisma: PrismaClient) {
    this.supplierInvoices = new SupplierInvoiceService(prisma);
    this.commitments = new PurchaseCommitmentService(prisma);
    this.gst = new GstRegistrationService(prisma);
  }

  // ---------------------------------------------------------------------
  // helpers
  // ---------------------------------------------------------------------

  /** Organisation check (uniform 404), then the work order row lock — the
   * first lock of every work order invoice transaction. */
  private async lockOwnedWorkOrder(tx: Tx, organisationId: string, workOrderId: string) {
    const owned = await tx.workOrder.findFirst({ where: { id: workOrderId, organisationId }, select: { id: true } });
    if (!owned) throw new NotFoundError('Work order not found');
    return lockWorkOrder(tx, workOrderId);
  }

  private async assertNotFinanciallyClosed(tx: Tx, workOrderId: string) {
    if ((await tx.workOrderFinancialCloseout.count({ where: { workOrderId } })) > 0) {
      throw new ConflictError('This work order is financially closed.', undefined, GovernanceErrorCode.WORK_ORDER_FINANCIALLY_CLOSED);
    }
  }

  /** The DRAFT invoice + its match on this work order, invoice row locked. */
  private async lockLinkedInvoice(tx: Tx, organisationId: string, workOrderId: string, invoiceId: string) {
    const owned = await tx.supplierInvoice.findFirst({ where: { id: invoiceId, organisationId }, select: { id: true } });
    if (!owned) throw new NotFoundError('Work order invoice not found');
    const invoice = await lockSupplierInvoice(tx, organisationId, invoiceId);
    const match = await tx.workOrderInvoiceMatch.findFirst({ where: { supplierInvoiceId: invoiceId, workOrderId } });
    if (!match) throw new NotFoundError('Work order invoice not found');
    return { invoice, match };
  }

  private assertDraft(invoice: { status: string }, match: { status: string }) {
    if (invoice.status !== 'DRAFT' || match.status !== 'DRAFT') {
      throw new ConflictError(
        `Only a DRAFT work order invoice can be changed (invoice ${invoice.status}, match ${match.status}).`,
        undefined,
        GovernanceErrorCode.INVOICE_NOT_DRAFT,
      );
    }
  }

  private async assertNoDuplicateNumber(tx: Tx, propertyId: string, supplierId: string, invoiceNumber: string, excludeInvoiceId?: string) {
    const duplicate = await tx.supplierInvoice.findFirst({
      where: {
        propertyId,
        supplierId,
        invoiceNumberNormalised: normaliseInvoiceNumber(invoiceNumber),
        status: { notIn: ['VOID', 'REVERSED'] },
        ...(excludeInvoiceId ? { id: { not: excludeInvoiceId } } : {}),
      },
      select: { id: true, publicReference: true },
    });
    if (duplicate) {
      throw new ConflictError(
        `This supplier's invoice ${invoiceNumber} is already recorded as ${duplicate.publicReference}.`,
        { duplicateInvoiceId: duplicate.id, duplicatePublicReference: duplicate.publicReference },
        GovernanceErrorCode.DUPLICATE_INVOICE_NUMBER,
      );
    }
  }

  /** The invoice document must be an ACTIVE SUPPLIER_INVOICE attachment of
   * this work order, not already the document of another live invoice, and
   * not a byte-identical copy of an already-recorded invoice document. */
  private async assertInvoiceDocument(
    tx: Tx,
    organisationId: string,
    workOrderId: string,
    documentId: string,
    options: { excludeInvoiceId?: string; ownSubmissionId?: string | null } = {},
  ) {
    const document = await tx.workOrderAttachment.findFirst({ where: { id: documentId, workOrderId, organisationId } });
    if (!document || document.kind !== 'SUPPLIER_INVOICE' || document.status !== 'ACTIVE') {
      throw new ValidationError('invoiceDocumentId must be an active invoice document of this work order.', {
        problems: [`${documentId}: not an active invoice document of this work order`],
      });
    }
    const inUse = await tx.workOrderInvoiceMatch.findFirst({
      where: {
        invoiceDocumentId: documentId,
        status: { notIn: ['UNLINKED', 'REJECTED'] },
        ...(options.excludeInvoiceId ? { supplierInvoiceId: { not: options.excludeInvoiceId } } : {}),
      },
      select: { id: true },
    });
    if (inUse) {
      throw new ConflictError('This invoice document is already the source of another invoice.', undefined, GovernanceErrorCode.DUPLICATE_INVOICE_DOCUMENT);
    }
    const duplicate = await tx.workOrderAttachment.findFirst({
      where: {
        organisationId,
        kind: 'SUPPLIER_INVOICE',
        status: 'ACTIVE',
        sha256: document.sha256,
        id: { not: document.id },
        OR: [
          {
            invoiceMatches: {
              some: {
                supplierInvoice: { status: { not: 'VOID' } },
                ...(options.excludeInvoiceId ? { supplierInvoiceId: { not: options.excludeInvoiceId } } : {}),
              },
            },
          },
          { submission: { status: { not: 'REJECTED' }, ...(options.ownSubmissionId ? { id: { not: options.ownSubmissionId } } : {}) } },
        ],
      },
      select: { id: true },
    });
    if (duplicate) {
      throw new ConflictError('This invoice document has already been recorded.', undefined, GovernanceErrorCode.DUPLICATE_INVOICE_DOCUMENT);
    }
    return document;
  }

  /** Fresh evaluation stored on the match as an informational cache
   * (re-run under locks at approval), with activity. */
  private async evaluateAndStore(tx: Tx, organisationId: string, workOrder: { id: string; propertyId: string; spaceId: string | null }, invoiceId: string, actorUserId: string) {
    const evaluation = await evaluateInvoiceMatch(tx, { organisationId, workOrderId: workOrder.id, invoiceId });
    await tx.workOrderInvoiceMatch.update({
      where: { supplierInvoiceId: invoiceId },
      data: { lastEvaluatedAt: new Date(evaluation.evaluatedAt), lastEvaluation: evaluationCache(evaluation) },
    });
    await recordActivity(tx, {
      organisationId,
      propertyId: workOrder.propertyId,
      spaceId: workOrder.spaceId,
      actorUserId,
      eventType: 'WORK_ORDER_INVOICE_MATCH_EVALUATED',
      entityType: 'WorkOrder',
      entityId: workOrder.id,
      title: `Invoice match evaluated: ${evaluation.status.replace(/_/g, ' ').toLowerCase()}`,
      metadata: { invoiceId, status: evaluation.status, codes: evaluation.findings.map((f) => f.code) },
    });
    return evaluation;
  }

  private async notifyDiscrepancy(tx: Tx, organisationId: string, workOrder: { id: string; title: string }, invoiceNumber: string, evaluation: InvoiceMatchEvaluation) {
    if (evaluation.status !== 'BLOCKED') return;
    const blocking = evaluation.findings.filter((f) => f.severity === 'BLOCKING');
    await notifyOrgStaff(tx, organisationId, {
      title: `Invoice discrepancy requiring action: ${invoiceNumber} — ${workOrder.title}`,
      body: blocking.map((f) => `${f.code}: ${f.message}`).join('\n'),
      entityType: 'WorkOrder',
      entityId: workOrder.id,
    });
  }

  private async entry(organisationId: string, invoiceId: string): Promise<WorkOrderInvoiceEntry> {
    const match = await this.prisma.workOrderInvoiceMatch.findFirstOrThrow({ where: { supplierInvoiceId: invoiceId, organisationId }, include: MATCH_INCLUDE });
    return { invoice: toSupplierInvoiceView(match.supplierInvoice), match: matchView(match) };
  }

  // ---------------------------------------------------------------------
  // read models (§10.3)
  // ---------------------------------------------------------------------

  async list(organisationId: string, workOrderId: string) {
    const workOrder = await this.prisma.workOrder.findFirst({ where: { id: workOrderId, organisationId }, select: { id: true } });
    if (!workOrder) throw new NotFoundError('Work order not found');
    const [{ summary }, matches, pendingSubmissions] = await Promise.all([
      buildAuthorisedExpenditureSummary(this.prisma, organisationId, workOrderId),
      this.prisma.workOrderInvoiceMatch.findMany({ where: { workOrderId, organisationId }, include: MATCH_INCLUDE, orderBy: { createdAt: 'asc' } }),
      this.prisma.workOrderSubmission.findMany({
        where: { workOrderId, organisationId, kind: 'INVOICE', status: 'RECEIVED' },
        orderBy: { createdAt: 'asc' },
        include: { attachments: { where: { kind: 'SUPPLIER_INVOICE' }, select: { id: true, fileName: true } } },
      }),
    ]);
    return {
      summary,
      invoices: matches.map((m) => ({ invoice: toSupplierInvoiceView(m.supplierInvoice), match: matchView(m) })),
      pendingSubmissions: pendingSubmissions.map((s) => ({
        id: s.id,
        declaredInvoiceNumber: s.declaredInvoiceNumber,
        declaredInvoiceDate: s.declaredInvoiceDate ? formatDateOnly(s.declaredInvoiceDate) : null,
        declaredTotalAmount: s.declaredTotalAmount ? s.declaredTotalAmount.toFixed(2) : null,
        declaredGstAmount: s.declaredGstAmount ? s.declaredGstAmount.toFixed(2) : null,
        declaredCurrencyCode: s.declaredCurrencyCode,
        declaredInvoiceKind: s.declaredInvoiceKind,
        invoiceDocument: s.attachments[0] ?? null,
        createdAt: s.createdAt.toISOString(),
      })),
    };
  }

  /** GET …/match — a fresh evaluation (no writes). */
  async getMatch(organisationId: string, workOrderId: string, invoiceId: string, overrides?: MatchOverrides): Promise<InvoiceMatchEvaluation> {
    const workOrder = await this.prisma.workOrder.findFirst({ where: { id: workOrderId, organisationId }, select: { id: true } });
    if (!workOrder) throw new NotFoundError('Work order not found');
    return evaluateInvoiceMatch(this.prisma, { organisationId, workOrderId, invoiceId, overrides });
  }

  // ---------------------------------------------------------------------
  // intake (§10.1) — lock order work_orders → supplier_invoices
  // ---------------------------------------------------------------------

  async create(organisationId: string, auth: AuthContext, workOrderId: string, input: CreateWorkOrderInvoiceInput): Promise<WorkOrderInvoiceEntry & { evaluation: InvoiceMatchEvaluation }> {
    const { invoiceId, evaluation } = await this.prisma.$transaction(async (tx) => {
      const workOrder = await this.lockOwnedWorkOrder(tx, organisationId, workOrderId);
      await this.assertNotFinanciallyClosed(tx, workOrderId);

      let submission: Prisma.WorkOrderSubmissionGetPayload<{ include: { attachments: true } }> | null = null;
      if (input.fromSubmissionId) {
        submission = await tx.workOrderSubmission.findFirst({
          where: { id: input.fromSubmissionId, workOrderId, organisationId, kind: 'INVOICE' },
          include: { attachments: true },
        });
        if (!submission) throw new NotFoundError('Invoice submission not found');
        if (submission.status !== 'RECEIVED') {
          throw new ConflictError(`This invoice submission is already ${submission.status.toLowerCase()}.`);
        }
      }

      const mr = workOrder.maintenanceRequestId
        ? await tx.maintenanceRequest.findUnique({
            where: { id: workOrder.maintenanceRequestId },
            select: { financialFundId: true, expenseAccountId: true, financialBudgetLineId: true },
          })
        : null;
      let financialFundId = mr?.financialFundId ?? null;
      let expenseAccountId = mr?.expenseAccountId ?? null;
      if (!expenseAccountId && mr?.financialBudgetLineId) {
        expenseAccountId = (await tx.financialBudgetLine.findUnique({ where: { id: mr.financialBudgetLineId }, select: { accountId: true } }))?.accountId ?? null;
      }
      if (financialFundId && input.financialFundId && input.financialFundId !== financialFundId) {
        throw new ValidationError('The fund is taken from the work order allocation.', undefined, GovernanceErrorCode.ALLOCATION_MISMATCH);
      }
      if (expenseAccountId && input.expenseAccountId && input.expenseAccountId !== expenseAccountId) {
        throw new ValidationError('The expense account is taken from the work order allocation.', undefined, GovernanceErrorCode.ALLOCATION_MISMATCH);
      }
      financialFundId = financialFundId ?? input.financialFundId ?? null;
      expenseAccountId = expenseAccountId ?? input.expenseAccountId ?? null;
      if (!financialFundId || !expenseAccountId) {
        throw new ValidationError('This work order has no financial allocation — provide financialFundId and expenseAccountId.', {
          missing: [...(financialFundId ? [] : ['financialFundId']), ...(expenseAccountId ? [] : ['expenseAccountId'])],
        });
      }

      let supplierId = input.supplierId ?? null;
      if (!supplierId && workOrder.contractorId) {
        supplierId =
          (
            await tx.contractorSupplierLink.findFirst({
              where: { contractorId: workOrder.contractorId, propertyId: workOrder.propertyId, endedAt: null },
              select: { supplierId: true },
            })
          )?.supplierId ?? null;
      }
      if (!supplierId) {
        throw new ValidationError('Provide supplierId — the contractor has no active supplier link on this property.', { missing: ['supplierId'] });
      }

      const invoiceNumber = input.invoiceNumber ?? submission?.declaredInvoiceNumber ?? null;
      const invoiceDate = input.invoiceDate ?? (submission?.declaredInvoiceDate ? formatDateOnly(submission.declaredInvoiceDate) : null);
      const gstAmount = new Prisma.Decimal(input.gstAmount ?? submission?.declaredGstAmount ?? 0);
      const amount = input.amount
        ? new Prisma.Decimal(input.amount)
        : submission?.declaredTotalAmount
          ? submission.declaredTotalAmount.minus(gstAmount)
          : null;
      const invoiceKind = input.invoiceKind ?? submission?.declaredInvoiceKind ?? null;
      const declaredCurrencyCode = input.declaredCurrencyCode ?? submission?.declaredCurrencyCode?.toUpperCase() ?? workOrder.currencyCode;
      const invoiceDocumentId =
        input.invoiceDocumentId ?? submission?.attachments.find((a) => a.kind === 'SUPPLIER_INVOICE' && a.status === 'ACTIVE')?.id ?? null;
      if (!invoiceNumber || !invoiceDate || !amount || !invoiceKind) {
        throw new ValidationError('The invoice number, date, amount and kind are required.', {
          missing: [
            ...(invoiceNumber ? [] : ['invoiceNumber']),
            ...(invoiceDate ? [] : ['invoiceDate']),
            ...(amount ? [] : ['amount']),
            ...(invoiceKind ? [] : ['invoiceKind']),
          ],
        });
      }
      if (!amount.greaterThan(0)) throw new ValidationError('The ex-GST amount must be greater than zero.');

      await this.assertNoDuplicateNumber(tx, workOrder.propertyId, supplierId, invoiceNumber);
      if (invoiceDocumentId) {
        await this.assertInvoiceDocument(tx, organisationId, workOrderId, invoiceDocumentId, { ownSubmissionId: submission?.id ?? null });
      }

      const invoice = await this.supplierInvoices.createWithinTransaction(tx, organisationId, auth.userId, workOrder.propertyId, {
        supplierId,
        financialFundId,
        expenseAccountId,
        invoiceNumber,
        invoiceDate,
        dueDate: input.dueDate,
        amount: amount.toNumber(),
        gstAmount: gstAmount.toNumber(),
        description: input.description,
      });
      await tx.workOrderInvoiceMatch.create({
        data: {
          organisationId,
          propertyId: workOrder.propertyId,
          workOrderId,
          supplierInvoiceId: invoice.id,
          invoiceKind,
          intakeChannel: submission ? 'CONTRACTOR_SUBMISSION' : 'STAFF_ENTRY',
          submissionId: submission?.id ?? null,
          invoiceDocumentId,
          declaredCurrencyCode,
          linkedByUserId: auth.userId,
        },
      });
      if (submission) {
        const converted = await tx.workOrderSubmission.updateMany({
          where: { id: submission.id, status: 'RECEIVED' },
          data: { status: 'CONVERTED', convertedSupplierInvoiceId: invoice.id, reviewedByUserId: auth.userId, reviewedAt: new Date() },
        });
        if (converted.count === 0) throw new ConflictError('This invoice submission was reviewed concurrently.');
      }

      const total = invoice.totalAmount.toFixed(2);
      await recordActivity(tx, {
        organisationId,
        propertyId: workOrder.propertyId,
        spaceId: workOrder.spaceId,
        actorUserId: auth.userId,
        eventType: submission ? 'WORK_ORDER_INVOICE_LINKED' : 'WORK_ORDER_INVOICE_RECEIVED',
        entityType: 'WorkOrder',
        entityId: workOrderId,
        title: submission
          ? `Contractor invoice ${invoiceNumber} converted to ${invoice.publicReference} (${total})`
          : `Invoice ${invoiceNumber} recorded as ${invoice.publicReference} (${total})`,
        metadata: { invoiceId: invoice.id, invoiceKind, channel: submission ? 'CONTRACTOR_SUBMISSION' : 'STAFF_ENTRY', submissionId: submission?.id ?? null },
      });
      if (!submission) {
        await notifyOrgStaff(
          tx,
          organisationId,
          { title: `Invoice received: ${invoiceNumber} — ${workOrder.title}`, body: `${total} ${declaredCurrencyCode}; awaiting review.`, entityType: 'WorkOrder', entityId: workOrderId },
          { excludeUserId: auth.userId },
        );
      }
      const evaluation = await this.evaluateAndStore(tx, organisationId, workOrder, invoice.id, auth.userId);
      await this.notifyDiscrepancy(tx, organisationId, workOrder, invoiceNumber, evaluation);
      return { invoiceId: invoice.id, evaluation };
    });
    return { ...(await this.entry(organisationId, invoiceId)), evaluation };
  }

  /** §10.1 — link an existing DRAFT invoice (an approved one already
   * recognised actual without consumption: reverse and re-enter). */
  async link(organisationId: string, auth: AuthContext, workOrderId: string, input: LinkWorkOrderInvoiceInput) {
    const evaluation = await this.prisma.$transaction(async (tx) => {
      const workOrder = await this.lockOwnedWorkOrder(tx, organisationId, workOrderId);
      await this.assertNotFinanciallyClosed(tx, workOrderId);
      const owned = await tx.supplierInvoice.findFirst({ where: { id: input.supplierInvoiceId, organisationId, propertyId: workOrder.propertyId }, select: { id: true } });
      if (!owned) throw new NotFoundError('Supplier invoice not found');
      const invoice = await lockSupplierInvoice(tx, organisationId, input.supplierInvoiceId);
      if (invoice.status !== 'DRAFT') {
        throw new ConflictError(
          'Only a DRAFT invoice can be linked. An approved invoice already recognised actual expenditure — reverse it and re-enter it against the work order.',
          { status: invoice.status },
          GovernanceErrorCode.INVOICE_NOT_DRAFT,
        );
      }
      if ((await tx.workOrderInvoiceMatch.count({ where: { supplierInvoiceId: invoice.id } })) > 0) {
        throw new ConflictError('This invoice is already linked to a work order.', undefined, GovernanceErrorCode.INVOICE_LINK_CHANGED);
      }
      const mr = workOrder.maintenanceRequestId
        ? await tx.maintenanceRequest.findUnique({ where: { id: workOrder.maintenanceRequestId }, select: { financialFundId: true, expenseAccountId: true } })
        : null;
      const commitment = await tx.purchaseCommitment.findUnique({ where: { workOrderId }, select: { financialFundId: true } });
      const expectedFund = commitment?.financialFundId ?? mr?.financialFundId ?? null;
      const problems: string[] = [];
      if (expectedFund && invoice.financialFundId !== expectedFund) problems.push('fund');
      if (mr?.expenseAccountId && invoice.expenseAccountId !== mr.expenseAccountId) problems.push('expense account');
      if (problems.length > 0) {
        throw new ValidationError(
          `The invoice's ${problems.join(' and ')} must match the work order's financial allocation.`,
          { problems },
          GovernanceErrorCode.ALLOCATION_MISMATCH,
        );
      }
      await this.assertNoDuplicateNumber(tx, invoice.propertyId, invoice.supplierId, invoice.invoiceNumber, invoice.id);
      if (input.invoiceDocumentId) {
        await this.assertInvoiceDocument(tx, organisationId, workOrderId, input.invoiceDocumentId, { excludeInvoiceId: invoice.id });
      }
      if (!invoice.invoiceNumberNormalised) {
        await tx.supplierInvoice.update({ where: { id: invoice.id }, data: { invoiceNumberNormalised: normaliseInvoiceNumber(invoice.invoiceNumber) } });
      }
      await tx.workOrderInvoiceMatch.create({
        data: {
          organisationId,
          propertyId: workOrder.propertyId,
          workOrderId,
          supplierInvoiceId: invoice.id,
          invoiceKind: input.invoiceKind,
          intakeChannel: 'LINKED_EXISTING',
          invoiceDocumentId: input.invoiceDocumentId ?? null,
          declaredCurrencyCode: input.declaredCurrencyCode,
          linkedByUserId: auth.userId,
        },
      });
      await recordActivity(tx, {
        organisationId,
        propertyId: workOrder.propertyId,
        spaceId: workOrder.spaceId,
        actorUserId: auth.userId,
        eventType: 'WORK_ORDER_INVOICE_LINKED',
        entityType: 'WorkOrder',
        entityId: workOrderId,
        title: `Invoice ${invoice.invoiceNumber} (${invoice.publicReference}) linked`,
        metadata: { invoiceId: invoice.id, invoiceKind: input.invoiceKind, channel: 'LINKED_EXISTING' },
      });
      const evaluation = await this.evaluateAndStore(tx, organisationId, workOrder, invoice.id, auth.userId);
      await this.notifyDiscrepancy(tx, organisationId, workOrder, invoice.invoiceNumber, evaluation);
      return evaluation;
    });
    return { ...(await this.entry(organisationId, input.supplierInvoiceId)), evaluation };
  }

  /** §10.2 — edit a DRAFT invoice; matching re-runs. */
  async update(organisationId: string, auth: AuthContext, workOrderId: string, invoiceId: string, input: UpdateWorkOrderInvoiceInput) {
    const evaluation = await this.prisma.$transaction(async (tx) => {
      const workOrder = await this.lockOwnedWorkOrder(tx, organisationId, workOrderId);
      await this.assertNotFinanciallyClosed(tx, workOrderId);
      const { invoice, match } = await this.lockLinkedInvoice(tx, organisationId, workOrderId, invoiceId);
      this.assertDraft(invoice, match);

      const supplierId = input.supplierId ?? invoice.supplierId;
      if (input.supplierId && input.supplierId !== invoice.supplierId) {
        const supplier = await tx.supplier.findFirst({ where: { id: input.supplierId, organisationId, propertyId: invoice.propertyId } });
        if (!supplier) throw new NotFoundError('Supplier not found');
        if (supplier.status !== 'ACTIVE') throw new ConflictError(`${supplier.name} is inactive and can't receive a new invoice.`);
      }
      const invoiceNumber = input.invoiceNumber ?? invoice.invoiceNumber;
      if (input.invoiceNumber !== undefined || input.supplierId !== undefined) {
        await this.assertNoDuplicateNumber(tx, invoice.propertyId, supplierId, invoiceNumber, invoice.id);
      }
      if (input.invoiceDocumentId) {
        await this.assertInvoiceDocument(tx, organisationId, workOrderId, input.invoiceDocumentId, { excludeInvoiceId: invoice.id, ownSubmissionId: match.submissionId });
      }
      const amount = input.amount !== undefined ? new Prisma.Decimal(input.amount) : invoice.amount;
      const gstAmount = input.gstAmount !== undefined ? new Prisma.Decimal(input.gstAmount) : invoice.gstAmount;
      await tx.supplierInvoice.update({
        where: { id: invoice.id },
        data: {
          supplierId,
          invoiceNumber,
          invoiceNumberNormalised: normaliseInvoiceNumber(invoiceNumber),
          ...(input.invoiceDate ? { invoiceDate: parseDateOnly(input.invoiceDate) } : {}),
          ...(input.dueDate ? { dueDate: parseDateOnly(input.dueDate) } : {}),
          amount,
          gstAmount,
          totalAmount: amount.plus(gstAmount),
          ...(input.description !== undefined ? { description: input.description } : {}),
        },
      });
      await tx.workOrderInvoiceMatch.update({
        where: { id: match.id },
        data: {
          ...(input.invoiceKind ? { invoiceKind: input.invoiceKind } : {}),
          ...(input.declaredCurrencyCode ? { declaredCurrencyCode: input.declaredCurrencyCode } : {}),
          ...(input.invoiceDocumentId !== undefined ? { invoiceDocumentId: input.invoiceDocumentId } : {}),
        },
      });
      return this.evaluateAndStore(tx, organisationId, workOrder, invoice.id, auth.userId);
    });
    return { ...(await this.entry(organisationId, invoiceId)), evaluation };
  }

  /** §10.2 — unlink: invoice VOID + match UNLINKED, one transaction (a
   * previously linked invoice can never be approved through the generic path). */
  async unlink(organisationId: string, auth: AuthContext, workOrderId: string, invoiceId: string, reason: string) {
    await this.prisma.$transaction(async (tx) => {
      const workOrder = await this.lockOwnedWorkOrder(tx, organisationId, workOrderId);
      const { invoice, match } = await this.lockLinkedInvoice(tx, organisationId, workOrderId, invoiceId);
      this.assertDraft(invoice, match);
      await tx.supplierInvoice.update({ where: { id: invoice.id }, data: { status: 'VOID' } });
      await tx.workOrderInvoiceMatch.update({
        where: { id: match.id },
        data: { status: 'UNLINKED', unlinkedAt: new Date(), unlinkedByUserId: auth.userId, unlinkReason: reason },
      });
      await recordActivity(tx, {
        organisationId,
        propertyId: invoice.propertyId,
        actorUserId: auth.userId,
        eventType: 'SUPPLIER_INVOICE_VOIDED',
        entityType: 'SupplierInvoice',
        entityId: invoice.id,
        title: `Supplier invoice voided: ${invoice.invoiceNumber}`,
        description: reason,
      });
      await recordActivity(tx, {
        organisationId,
        propertyId: workOrder.propertyId,
        spaceId: workOrder.spaceId,
        actorUserId: auth.userId,
        eventType: 'WORK_ORDER_INVOICE_UNLINKED',
        entityType: 'WorkOrder',
        entityId: workOrderId,
        title: `Invoice ${invoice.invoiceNumber} unlinked and voided`,
        description: reason,
        metadata: { invoiceId: invoice.id },
      });
      await invalidateFinancialApprovalForProperty(tx, invoice.propertyId);
    });
    return this.entry(organisationId, invoiceId);
  }

  /** §10.2 — reject: invoice VOID + match REJECTED; a source submission
   * moves to REJECTED and the contractor is emailed the reason (after commit). */
  async reject(organisationId: string, auth: AuthContext, workOrderId: string, invoiceId: string, reason: string) {
    const submissionId = await this.prisma.$transaction(async (tx) => {
      const workOrder = await this.lockOwnedWorkOrder(tx, organisationId, workOrderId);
      const { invoice, match } = await this.lockLinkedInvoice(tx, organisationId, workOrderId, invoiceId);
      this.assertDraft(invoice, match);
      await tx.supplierInvoice.update({ where: { id: invoice.id }, data: { status: 'VOID' } });
      await tx.workOrderInvoiceMatch.update({ where: { id: match.id }, data: { status: 'REJECTED' } });
      if (match.submissionId) {
        await tx.workOrderSubmission.update({
          where: { id: match.submissionId },
          data: { status: 'REJECTED', reviewedByUserId: auth.userId, reviewedAt: new Date(), reviewNotes: reason },
        });
      }
      await recordActivity(tx, {
        organisationId,
        propertyId: invoice.propertyId,
        actorUserId: auth.userId,
        eventType: 'SUPPLIER_INVOICE_VOIDED',
        entityType: 'SupplierInvoice',
        entityId: invoice.id,
        title: `Supplier invoice voided: ${invoice.invoiceNumber}`,
        description: reason,
      });
      await recordActivity(tx, {
        organisationId,
        propertyId: workOrder.propertyId,
        spaceId: workOrder.spaceId,
        actorUserId: auth.userId,
        eventType: 'WORK_ORDER_INVOICE_REJECTED',
        entityType: 'WorkOrder',
        entityId: workOrderId,
        title: `Invoice ${invoice.invoiceNumber} rejected`,
        description: reason,
        metadata: { invoiceId: invoice.id, submissionId: match.submissionId },
      });
      await notifyOrgStaff(
        tx,
        organisationId,
        { title: `Invoice rejected: ${invoice.invoiceNumber} — ${workOrder.title}`, body: reason, entityType: 'WorkOrder', entityId: workOrderId },
        { excludeUserId: auth.userId },
      );
      await invalidateFinancialApprovalForProperty(tx, invoice.propertyId);
      return match.submissionId;
    });
    const contractorEmailStatus = submissionId ? await this.emailSubmissionRejected(submissionId, reason) : null;
    return { ...(await this.entry(organisationId, invoiceId)), contractorEmailStatus };
  }

  /** §8.3 — reject an unconverted contractor invoice submission. */
  async rejectSubmission(organisationId: string, auth: AuthContext, workOrderId: string, submissionId: string, reason: string) {
    await this.prisma.$transaction(async (tx) => {
      const workOrder = await this.lockOwnedWorkOrder(tx, organisationId, workOrderId);
      const submission = await tx.workOrderSubmission.findFirst({ where: { id: submissionId, workOrderId, organisationId, kind: 'INVOICE' } });
      if (!submission) throw new NotFoundError('Invoice submission not found');
      const updated = await tx.workOrderSubmission.updateMany({
        where: { id: submissionId, status: 'RECEIVED' },
        data: { status: 'REJECTED', reviewedByUserId: auth.userId, reviewedAt: new Date(), reviewNotes: reason },
      });
      if (updated.count === 0) throw new ConflictError(`This invoice submission is already ${submission.status.toLowerCase()}.`);
      await recordActivity(tx, {
        organisationId,
        propertyId: workOrder.propertyId,
        spaceId: workOrder.spaceId,
        actorUserId: auth.userId,
        eventType: 'WORK_ORDER_INVOICE_REJECTED',
        entityType: 'WorkOrder',
        entityId: workOrderId,
        title: `Contractor invoice ${submission.declaredInvoiceNumber ?? ''} rejected`.replace('  ', ' '),
        description: reason,
        metadata: { submissionId },
      });
    });
    const contractorEmailStatus = await this.emailSubmissionRejected(submissionId, reason);
    const submission = await this.prisma.workOrderSubmission.findUniqueOrThrow({ where: { id: submissionId } });
    return {
      submission: {
        id: submission.id,
        status: submission.status,
        reviewedAt: submission.reviewedAt ? submission.reviewedAt.toISOString() : null,
        reviewNotes: submission.reviewNotes,
      },
      contractorEmailStatus,
    };
  }

  /** Truthful email to the contractor of a link submission (never a staff-recorded one). */
  private async emailSubmissionRejected(submissionId: string, reason: string): Promise<EmailOutcome['status'] | null> {
    const submission = await this.prisma.workOrderSubmission.findUnique({
      where: { id: submissionId },
      select: {
        channel: true,
        contractor: { select: { name: true, email: true } },
        workOrder: { select: { publicReference: true, organisation: { select: { name: true } } } },
      },
    });
    if (!submission || submission.channel !== 'CONTRACTOR_LINK' || !submission.contractor?.email) return null;
    const rendered = renderSubmissionRejectedEmail({
      contractorName: submission.contractor.name,
      organisationName: submission.workOrder.organisation.name,
      workOrderReference: submission.workOrder.publicReference,
      reason,
    });
    const outcome = await sendTruthfully({ to: submission.contractor.email, ...rendered });
    return outcome.status;
  }

  // ---------------------------------------------------------------------
  // §11 — atomic approval: work_orders → supplier_invoices →
  // purchase_commitments → financial_configurations
  // ---------------------------------------------------------------------

  async approve(
    organisationId: string,
    auth: AuthContext,
    workOrderId: string,
    invoiceId: string,
    input: ApproveWorkOrderInvoiceInput,
    idempotencyKey?: string,
  ): Promise<WorkOrderInvoiceEntry & { summary: AuthorisedExpenditureSummary; replayed: boolean }> {
    let replayed = false;
    try {
      await this.prisma.$transaction(async (tx) => {
        // 1. Work order row lock + re-read (404 across organisations).
        const workOrder = await this.lockOwnedWorkOrder(tx, organisationId, workOrderId);
        // 2. Invoice row lock + re-read; the match must be on this work order.
        const { invoice, match } = await this.lockLinkedInvoice(tx, organisationId, workOrderId, invoiceId);
        if (invoice.status !== 'DRAFT' || match.status !== 'DRAFT') {
          if (idempotencyKey && match.approvalIdempotencyKey === idempotencyKey) {
            replayed = true; // same key: the stored result, nothing written
            return;
          }
          if (match.status === 'APPROVED') {
            throw new ConflictError('This invoice has already been approved.', { approvedAt: match.approvedAt }, GovernanceErrorCode.INVOICE_ALREADY_APPROVED);
          }
          throw new ConflictError(`Only a DRAFT invoice can be approved (it is ${invoice.status}).`, undefined, GovernanceErrorCode.INVOICE_NOT_DRAFT);
        }
        if (idempotencyKey && (await tx.workOrderInvoiceMatch.count({ where: { approvalIdempotencyKey: idempotencyKey } })) > 0) {
          throw new ConflictError('This Idempotency-Key was already used for another approval.', undefined, GovernanceErrorCode.IDEMPOTENCY_KEY_REUSED);
        }
        // 3. Commitment row lock (lock-then-read happens again inside the
        //    commitment service; re-locking in one transaction is a no-op).
        const commitment = await tx.purchaseCommitment.findUnique({ where: { workOrderId }, select: { id: true } });
        if (commitment) {
          await tx.$queryRaw`SELECT id FROM "purchase_commitments" WHERE id = ${commitment.id} FOR UPDATE`;
        }
        // 4. financial_configurations lock — before any period/budget/idempotency read.
        await lockFinancialConfiguration(tx, workOrder.propertyId);

        // 5. Revalidate matching, period, allocation, authority under the locks.
        const evaluation = await evaluateInvoiceMatch(tx, { organisationId, workOrderId, invoiceId });
        const blocking = evaluation.findings.filter((f) => f.severity === 'BLOCKING');
        if (blocking.length > 0) {
          throw new ConflictError(
            `This invoice cannot be approved: ${blocking.map((f) => f.code).join(', ')}.`,
            { status: evaluation.status, findings: evaluation.findings },
            GovernanceErrorCode.INVOICE_MATCH_BLOCKED,
          );
        }
        const acknowledged = new Set(input.acknowledgedWarningCodes);
        const warnings = evaluation.findings.filter((f) => f.severity === 'WARNING');
        const unacknowledged = warnings.filter((f) => !acknowledged.has(f.code));
        if (unacknowledged.length > 0) {
          throw new ConflictError(
            'Every matching warning must be acknowledged before approval.',
            { unacknowledged: unacknowledged.map((f) => ({ code: f.code, message: f.message })), findings: evaluation.findings },
            GovernanceErrorCode.MATCH_WARNINGS_NOT_ACKNOWLEDGED,
          );
        }

        // 6. GST treatment on the invoice date (ADR-035 §3); basis = recognised expense.
        const gst = await this.gst.resolveGstTreatment(tx, invoice.propertyId, invoice.invoiceDate, invoice.gstAmount);
        const basisAmount = gst.recognisedExpenseAmount(invoice);

        // 7–8. The existing SUPPLIER_INVOICE journal; assert it reconciles.
        const journal = await this.supplierInvoices.postApprovalWithinTransaction(tx, organisationId, auth.userId, invoice, gst.treatment);
        assertApprovalJournalReconciles(journal, invoice, basisAmount);

        // 9. Consume the commitment on the same basis, keyed by invoice id.
        let consumptionEventId: string | null = null;
        if (commitment) {
          if (isDevFaultActive('commitment-consumption')) {
            throw new AppError('DEV_FAULT_INJECTED', 'Simulated commitment consumption failure (dev fault commitment-consumption).', 500);
          }
          consumptionEventId = (
            await this.commitments.consumeForInvoiceWithinTransaction(tx, organisationId, commitment.id, basisAmount, invoice.id, auth.userId)
          ).eventId;
        }
        const commitmentAfter = commitment
          ? await tx.purchaseCommitment.findUniqueOrThrow({ where: { id: commitment.id }, select: { valuationBasis: true } })
          : null;

        // 10. Invoice → APPROVED with the ADR-035 treatment.
        const approvedAt = new Date();
        await tx.supplierInvoice.update({
          where: { id: invoice.id },
          data: {
            status: 'APPROVED',
            approvedByUserId: auth.userId,
            approvedAt,
            journalEntryId: journal.id,
            gstTreatment: gst.treatment,
            recognisedExpenseAmount: basisAmount,
          },
        });
        // 11. Match → APPROVED (write-once approval fields).
        await tx.workOrderInvoiceMatch.update({
          where: { id: match.id },
          data: {
            status: 'APPROVED',
            approvalIdempotencyKey: idempotencyKey ?? null,
            approvedAt,
            approvedByUserId: auth.userId,
            approvedBasisAmount: basisAmount,
            approvedValuationBasis: commitmentAfter?.valuationBasis ?? null,
            commitmentConsumptionEventId: consumptionEventId,
            acknowledgedWarnings: warnings.map((f) => ({ code: f.code, message: f.message })) as unknown as Prisma.InputJsonValue,
            acknowledgementNote: input.acknowledgementNote ?? null,
            lastEvaluatedAt: new Date(evaluation.evaluatedAt),
            lastEvaluation: evaluationCache(evaluation),
          },
        });
        const after = await buildAuthorisedExpenditureSummary(tx, organisationId, workOrderId, { gstRegistrationStatus: gst.status });
        await tx.workOrderInvoiceMatch.update({
          where: { id: match.id },
          data: {
            approvalSnapshot: {
              summaryBefore: evaluation.summary,
              summaryAfter: after.summary,
              findings: evaluation.findings,
              gstTreatment: gst.treatment,
              gstRegistrationStatus: gst.status,
              basisAmount: basisAmount.toFixed(2),
              journalEntryId: journal.id,
              journalPublicReference: journal.publicReference,
              consumption: consumptionEventId ? { eventId: consumptionEventId } : 'NOT_APPLICABLE',
            } as unknown as Prisma.InputJsonValue,
          },
        });

        // 12. Immutable audit + notifications (written after the status guard,
        //     so a replay never notifies twice).
        await recordActivity(tx, {
          organisationId,
          propertyId: invoice.propertyId,
          actorUserId: auth.userId,
          eventType: 'SUPPLIER_INVOICE_APPROVED',
          entityType: 'SupplierInvoice',
          entityId: invoice.id,
          title: `Supplier invoice approved: ${invoice.invoiceNumber} (${invoice.totalAmount.toFixed(2)})`,
        });
        await recordActivity(tx, {
          organisationId,
          propertyId: workOrder.propertyId,
          spaceId: workOrder.spaceId,
          actorUserId: auth.userId,
          eventType: 'WORK_ORDER_INVOICE_APPROVED',
          entityType: 'WorkOrder',
          entityId: workOrderId,
          title: `Invoice ${invoice.invoiceNumber} approved (${invoice.totalAmount.toFixed(2)})`,
          metadata: {
            invoiceId: invoice.id,
            journalEntryId: journal.id,
            commitmentEventId: consumptionEventId,
            basisAmount: basisAmount.toFixed(2),
            gstTreatment: gst.treatment,
          },
        });
        await notifyOrgStaff(
          tx,
          organisationId,
          {
            title: `Invoice approved: ${invoice.invoiceNumber} — ${workOrder.title}`,
            body: `${invoice.totalAmount.toFixed(2)} approved and posted to accounts payable.`,
            entityType: 'WorkOrder',
            entityId: workOrderId,
          },
          { excludeUserId: auth.userId },
        );
        // 13. Existing financial-approval invalidation.
        await invalidateFinancialApprovalForProperty(tx, invoice.propertyId);
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictError('This approval conflicts with a concurrent one — refresh and retry.', undefined, GovernanceErrorCode.IDEMPOTENCY_KEY_REUSED);
      }
      throw error;
    }
    const { summary } = await buildAuthorisedExpenditureSummary(this.prisma, organisationId, workOrderId);
    return { ...(await this.entry(organisationId, invoiceId)), summary, replayed };
  }

  // ---------------------------------------------------------------------
  // §14 / ADR-036 §5 — reversal: work_orders → supplier_invoices →
  // purchase_commitments → financial_configurations
  // ---------------------------------------------------------------------

  async reverse(organisationId: string, auth: AuthContext, workOrderId: string, invoiceId: string, input: ReverseWorkOrderInvoiceInput) {
    await this.prisma.$transaction(async (tx) => {
      const workOrder = await this.lockOwnedWorkOrder(tx, organisationId, workOrderId);
      const { invoice, match } = await this.lockLinkedInvoice(tx, organisationId, workOrderId, invoiceId);
      if (match.status !== 'APPROVED') {
        throw new ConflictError(`Only an approved work order invoice can be reversed (it is ${match.status}).`, undefined, GovernanceErrorCode.INVOICE_NOT_REVERSIBLE);
      }
      const commitment = await tx.purchaseCommitment.findUnique({ where: { workOrderId }, select: { id: true } });
      if (commitment) {
        await tx.$queryRaw`SELECT id FROM "purchase_commitments" WHERE id = ${commitment.id} FOR UPDATE`;
      }
      await lockFinancialConfiguration(tx, workOrder.propertyId);
      const closedOut = (await tx.workOrderFinancialCloseout.count({ where: { workOrderId } })) > 0;

      const { reversalJournal } = await this.supplierInvoices.reverseWithinTransaction(tx, organisationId, auth.userId, invoice, input);

      // Before closeout: restore the consumption (actual −X, outstanding +X,
      // available unchanged). After closeout: never restored (ADR-036 §5).
      let consumptionReversalEventId: string | null = null;
      let restored = false;
      if (!closedOut && commitment && match.commitmentConsumptionEventId && match.approvedBasisAmount?.greaterThan(0)) {
        const current = await tx.purchaseCommitment.findUniqueOrThrow({ where: { id: commitment.id }, select: { status: true } });
        if (current.status === 'OPEN') {
          consumptionReversalEventId = (
            await this.commitments.reverseInvoiceConsumptionWithinTransaction(tx, organisationId, commitment.id, match.approvedBasisAmount, invoice.id, auth.userId)
          ).eventId;
          restored = true;
        }
      }
      await tx.workOrderInvoiceMatch.update({
        where: { id: match.id },
        data: { status: 'REVERSED', reversedAt: new Date(), consumptionRestored: restored, consumptionReversalEventId },
      });
      await recordActivity(tx, {
        organisationId,
        propertyId: workOrder.propertyId,
        spaceId: workOrder.spaceId,
        actorUserId: auth.userId,
        eventType: 'WORK_ORDER_INVOICE_REVERSED',
        entityType: 'WorkOrder',
        entityId: workOrderId,
        title: `Invoice ${invoice.invoiceNumber} reversed${restored ? ' — commitment restored' : closedOut ? ' after financial closeout — commitment not restored' : ''}`,
        description: input.reason,
        metadata: {
          invoiceId: invoice.id,
          reversalJournalEntryId: reversalJournal.id,
          consumptionRestored: restored,
          consumptionReversalEventId,
          postCloseout: closedOut,
        },
      });
      await notifyOrgStaff(
        tx,
        organisationId,
        { title: `Invoice reversed: ${invoice.invoiceNumber} — ${workOrder.title}`, body: input.reason, entityType: 'WorkOrder', entityId: workOrderId },
        { excludeUserId: auth.userId },
      );
    });
    const { summary } = await buildAuthorisedExpenditureSummary(this.prisma, organisationId, workOrderId);
    return { ...(await this.entry(organisationId, invoiceId)), summary };
  }

  // ---------------------------------------------------------------------
  // §15 / ADR-036 §2 — obligation exception on a cancelled work order:
  // work_orders → supplier_invoices → purchase_commitments → financial_configurations
  // ---------------------------------------------------------------------

  async recordObligationException(organisationId: string, auth: AuthContext, workOrderId: string, input: ObligationExceptionInput) {
    const result = await this.prisma.$transaction(async (tx) => {
      const workOrder = await this.lockOwnedWorkOrder(tx, organisationId, workOrderId);
      if (workOrder.status !== 'CANCELLED') {
        throw new ConflictError(
          'Obligation exceptions apply only to cancelled work orders — authorise a variation instead.',
          undefined,
          GovernanceErrorCode.OBLIGATION_EXCEPTION_NOT_APPLICABLE,
        );
      }
      await this.assertNotFinanciallyClosed(tx, workOrderId);
      const { invoice, match } = await this.lockLinkedInvoice(tx, organisationId, workOrderId, input.supplierInvoiceId);
      if (invoice.status !== 'DRAFT' || match.status !== 'DRAFT') {
        throw new ConflictError('The invoice must be a DRAFT linked to this work order.', undefined, GovernanceErrorCode.OBLIGATION_EXCEPTION_NOT_APPLICABLE);
      }
      if (await tx.workOrderObligationException.findUnique({ where: { supplierInvoiceId: invoice.id }, select: { id: true } })) {
        throw new ConflictError('An obligation exception already exists for this invoice.', undefined, GovernanceErrorCode.OBLIGATION_EXCEPTION_NOT_APPLICABLE);
      }
      const commitmentRow = await tx.purchaseCommitment.findUnique({ where: { workOrderId }, select: { id: true } });
      if (!commitmentRow) {
        throw new ConflictError('This work order has no purchase commitment to record an obligation against.', undefined, GovernanceErrorCode.OBLIGATION_EXCEPTION_NOT_APPLICABLE);
      }
      await tx.$queryRaw`SELECT id FROM "purchase_commitments" WHERE id = ${commitmentRow.id} FOR UPDATE`;
      const commitment = await tx.purchaseCommitment.findUniqueOrThrow({ where: { id: commitmentRow.id } });
      if (commitment.status === 'CANCELLED') {
        throw new ConflictError('This commitment was cancelled.', undefined, GovernanceErrorCode.OBLIGATION_EXCEPTION_NOT_APPLICABLE);
      }
      await lockFinancialConfiguration(tx, workOrder.propertyId);

      const gst = await this.gst.resolveGstTreatment(tx, invoice.propertyId, invoice.invoiceDate, invoice.gstAmount);
      if (invoice.gstAmount.greaterThan(0) && gst.status === 'NOT_DECLARED') {
        throw new ConflictError(
          'Declare the scheme’s GST registration first — the invoice cannot be valued on a known basis.',
          undefined,
          GovernanceErrorCode.OBLIGATION_EXCEPTION_NOT_APPLICABLE,
        );
      }
      if (
        (gst.treatment === 'RECOVERABLE' && commitment.valuationBasis === 'GST_INCLUSIVE') ||
        (gst.treatment === 'NOT_RECOVERABLE' && commitment.valuationBasis === 'GST_EXCLUSIVE')
      ) {
        throw new ConflictError(
          'The invoice and the commitment are valued on different GST bases (COMMITMENT_VALUATION_BASIS_MISMATCH).',
          undefined,
          GovernanceErrorCode.OBLIGATION_EXCEPTION_NOT_APPLICABLE,
        );
      }
      const basisAmount = gst.recognisedExpenseAmount(invoice);
      const outstanding =
        commitment.status === 'OPEN' ? commitment.committedAmount.minus(commitment.consumedAmount).minus(commitment.releasedAmount) : ZERO;
      const shortfall = basisAmount.minus(outstanding);
      if (!shortfall.greaterThan(0)) {
        throw new ConflictError(
          `The invoice (${basisAmount.toFixed(2)}) fits within the retained obligation (${outstanding.toFixed(2)}); no exception is needed.`,
          { basisAmount: basisAmount.toFixed(2), retainedOutstanding: outstanding.toFixed(2) },
          GovernanceErrorCode.OBLIGATION_EXCEPTION_NOT_APPLICABLE,
        );
      }
      if (!shortfall.equals(new Prisma.Decimal(input.expectedAdditionalAmount))) {
        throw new ConflictError(
          `The additional obligation is now ${shortfall.toFixed(2)}, not ${new Prisma.Decimal(input.expectedAdditionalAmount).toFixed(2)}.`,
          { amount: shortfall.toFixed(2) },
          GovernanceErrorCode.OBLIGATION_EXCEPTION_AMOUNT_CHANGED,
        );
      }

      const exceptionId = randomUUID();
      const applied = await this.commitments.applyObligationExceptionWithinTransaction(
        tx,
        organisationId,
        auth,
        commitment.id,
        shortfall,
        exceptionId,
        input.reason,
        input.overrideReason,
      );
      const exception = await tx.workOrderObligationException.create({
        data: {
          id: exceptionId,
          organisationId,
          propertyId: workOrder.propertyId,
          workOrderId,
          supplierInvoiceId: invoice.id,
          amount: shortfall,
          reason: input.reason,
          overrideReason: input.overrideReason ?? null,
          approvedByUserId: auth.userId,
          commitmentEventId: applied.eventId,
        },
      });
      await recordActivity(tx, {
        organisationId,
        propertyId: workOrder.propertyId,
        spaceId: workOrder.spaceId,
        actorUserId: auth.userId,
        eventType: 'WORK_ORDER_OBLIGATION_EXCEPTION_APPROVED',
        entityType: 'WorkOrder',
        entityId: workOrderId,
        title: `Obligation exception approved for invoice ${invoice.invoiceNumber} (+${shortfall.toFixed(2)})`,
        description: input.reason,
        metadata: { exceptionId, invoiceId: invoice.id, amount: shortfall.toFixed(2), commitmentEventId: applied.eventId, reopened: applied.reopened },
      });
      await this.evaluateAndStore(tx, organisationId, workOrder, invoice.id, auth.userId);
      return { exception, commitmentId: commitment.id, overBudgetWarning: applied.overBudgetWarning, reopened: applied.reopened };
    });
    return {
      exception: {
        id: result.exception.id,
        workOrderId: result.exception.workOrderId,
        supplierInvoiceId: result.exception.supplierInvoiceId,
        amount: result.exception.amount.toFixed(2),
        reason: result.exception.reason,
        overrideReason: result.exception.overrideReason,
        approvedByUserId: result.exception.approvedByUserId,
        approvedAt: result.exception.approvedAt.toISOString(),
        commitmentEventId: result.exception.commitmentEventId,
      },
      commitment: await this.commitments.get(organisationId, result.commitmentId),
      overBudgetWarning: result.overBudgetWarning,
      reopened: result.reopened,
    };
  }

  // ---------------------------------------------------------------------
  // §13.5 / ADR-035 §5 — work_orders → purchase_commitments → financial_configurations
  // ---------------------------------------------------------------------

  async correctValuationBasis(organisationId: string, auth: AuthContext, workOrderId: string, input: ValuationBasisCorrectionInput) {
    const commitmentId = await this.prisma.$transaction(async (tx) => {
      await this.lockOwnedWorkOrder(tx, organisationId, workOrderId);
      await this.assertNotFinanciallyClosed(tx, workOrderId);
      const commitment = await tx.purchaseCommitment.findUnique({ where: { workOrderId }, select: { id: true } });
      if (!commitment) {
        throw new ConflictError('This work order has no purchase commitment.', undefined, GovernanceErrorCode.VALUATION_BASIS_CORRECTION_NOT_POSSIBLE);
      }
      await this.commitments.correctValuationBasisWithinTransaction(
        tx,
        organisationId,
        auth,
        commitment.id,
        new Prisma.Decimal(input.authorisedTotalExclGst),
        input.reason,
      );
      return commitment.id;
    });
    return this.commitments.get(organisationId, commitmentId);
  }
}

export { matchView as toWorkOrderInvoiceMatchView };
export type { WorkOrderInvoiceMatch };
