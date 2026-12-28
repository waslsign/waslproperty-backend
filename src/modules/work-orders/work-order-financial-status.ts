import { Prisma, type PrismaClient } from '@prisma/client';
import { NotFoundError } from '../../errors/AppError.js';

/**
 * M7 — maintenance-m7-architecture-design.md §3.3 (client §10, §12). The
 * work order's financial facets, DERIVED on every call from the underlying
 * records (WorkOrderInvoiceMatch + SupplierInvoice + APPLIED supplier
 * payment allocations + PurchaseCommitment + WorkOrderFinancialCloseout).
 * There is no stored, editable financial-status flag anywhere; nothing here
 * writes or caches.
 *
 * `financialStage` (first rule wins):
 *   NOT_APPLICABLE          no commitment and no linked invoice
 *   FINANCIALLY_CLOSED      closeout recorded AND no DRAFT linked invoice AND
 *                           paymentStatus ∈ {NONE, FULLY_PAID}
 *   INVOICE_REVIEW          a DRAFT linked invoice or a RECEIVED invoice submission
 *   PARTIALLY_PAID          paymentStatus = PARTIALLY_PAID
 *   OUTSTANDING_OBLIGATIONS paymentStatus = UNPAID
 *   AWAITING_INVOICES       commitment OPEN with outstanding > 0
 *   FULLY_PAID              paymentStatus = FULLY_PAID, nothing outstanding, no closeout
 *   WORK_IN_PROGRESS        otherwise
 *
 * A cancelled work order keeps status CANCELLED; only its financial stage
 * progresses (client §11).
 */

type Client = PrismaClient | Prisma.TransactionClient;

export type WorkOrderPaymentStatus = 'NONE' | 'UNPAID' | 'PARTIALLY_PAID' | 'FULLY_PAID';
export type WorkOrderFinancialStage =
  | 'NOT_APPLICABLE'
  | 'FINANCIALLY_CLOSED'
  | 'INVOICE_REVIEW'
  | 'PARTIALLY_PAID'
  | 'OUTSTANDING_OBLIGATIONS'
  | 'AWAITING_INVOICES'
  | 'FULLY_PAID'
  | 'WORK_IN_PROGRESS';

export interface WorkOrderFinancialStatus {
  workOrderId: string;
  workOrderStatus: string;
  applicable: boolean;
  invoiceCounts: {
    received: number;
    awaitingReview: number;
    approved: number;
    partPaid: number;
    paid: number;
    reversed: number;
    rejected: number;
  };
  /** Σ over approved (APPROVED/PART_PAID/PAID) linked invoices; 2-dp strings. */
  totals: { approvedGross: string; paid: string; outstandingLiability: string };
  paymentStatus: WorkOrderPaymentStatus;
  commitment: {
    id: string;
    status: string;
    valuationBasis: string;
    committed: string;
    consumed: string;
    released: string;
    outstanding: string;
  } | null;
  closeout: { id: string; closedAt: string; closedByUserId: string; releasedAmount: string } | null;
  /** A linked invoice was reversed after the closeout was recorded. */
  postCloseoutAdjustments: boolean;
  financialStage: WorkOrderFinancialStage;
  financiallyClosed: boolean;
}

const ZERO = new Prisma.Decimal(0);
const APPROVED_STATUSES = new Set(['APPROVED', 'PART_PAID', 'PAID']);

export async function computeWorkOrderFinancialStatus(
  client: Client,
  organisationId: string,
  workOrderId: string,
): Promise<WorkOrderFinancialStatus> {
  const workOrder = await client.workOrder.findFirst({
    where: { id: workOrderId, organisationId },
    select: { id: true, status: true },
  });
  if (!workOrder) throw new NotFoundError('Work order not found');

  const [matches, receivedSubmissions, commitment, closeout] = await Promise.all([
    client.workOrderInvoiceMatch.findMany({
      where: { workOrderId, organisationId, status: { not: 'UNLINKED' } },
      select: {
        status: true,
        reversedAt: true,
        supplierInvoice: {
          select: {
            id: true,
            status: true,
            totalAmount: true,
            reversedAt: true,
            allocations: { where: { status: 'APPLIED' }, select: { amount: true } },
          },
        },
      },
    }),
    client.workOrderSubmission.count({ where: { workOrderId, organisationId, kind: 'INVOICE', status: 'RECEIVED' } }),
    client.purchaseCommitment.findUnique({ where: { workOrderId } }),
    client.workOrderFinancialCloseout.findUnique({ where: { workOrderId } }),
  ]);

  const counts = { received: receivedSubmissions, awaitingReview: 0, approved: 0, partPaid: 0, paid: 0, reversed: 0, rejected: 0 };
  let approvedGross = ZERO;
  let paid = ZERO;
  let approvedCount = 0;
  let postCloseoutAdjustments = false;
  for (const match of matches) {
    const invoice = match.supplierInvoice;
    if (match.status === 'REJECTED') counts.rejected += 1;
    else if (match.status === 'DRAFT' && invoice.status === 'DRAFT') counts.awaitingReview += 1;
    if (invoice.status === 'APPROVED') counts.approved += 1;
    if (invoice.status === 'PART_PAID') counts.partPaid += 1;
    if (invoice.status === 'PAID') counts.paid += 1;
    if (invoice.status === 'REVERSED') {
      counts.reversed += 1;
      const reversedAt = invoice.reversedAt ?? match.reversedAt;
      if (closeout && reversedAt && reversedAt > closeout.closedAt) postCloseoutAdjustments = true;
    }
    if (APPROVED_STATUSES.has(invoice.status)) {
      approvedCount += 1;
      approvedGross = approvedGross.plus(invoice.totalAmount);
      paid = paid.plus(invoice.allocations.reduce((s, a) => s.plus(a.amount), ZERO));
    }
  }

  let paymentStatus: WorkOrderPaymentStatus;
  if (approvedCount === 0) paymentStatus = 'NONE';
  else if (paid.isZero()) paymentStatus = 'UNPAID';
  else if (paid.lessThan(approvedGross)) paymentStatus = 'PARTIALLY_PAID';
  else paymentStatus = 'FULLY_PAID';

  const outstanding = commitment ? commitment.committedAmount.minus(commitment.consumedAmount).minus(commitment.releasedAmount) : ZERO;
  const applicable = commitment !== null || matches.length > 0;
  const hasDraft = counts.awaitingReview > 0;

  let financialStage: WorkOrderFinancialStage;
  if (!applicable) financialStage = 'NOT_APPLICABLE';
  else if (closeout && !hasDraft && (paymentStatus === 'NONE' || paymentStatus === 'FULLY_PAID')) financialStage = 'FINANCIALLY_CLOSED';
  else if (hasDraft || counts.received > 0) financialStage = 'INVOICE_REVIEW';
  else if (paymentStatus === 'PARTIALLY_PAID') financialStage = 'PARTIALLY_PAID';
  else if (paymentStatus === 'UNPAID') financialStage = 'OUTSTANDING_OBLIGATIONS';
  else if (commitment?.status === 'OPEN' && outstanding.greaterThan(0)) financialStage = 'AWAITING_INVOICES';
  else if (paymentStatus === 'FULLY_PAID' && !closeout) financialStage = 'FULLY_PAID';
  else financialStage = 'WORK_IN_PROGRESS';

  return {
    workOrderId: workOrder.id,
    workOrderStatus: workOrder.status,
    applicable,
    invoiceCounts: counts,
    totals: {
      approvedGross: approvedGross.toFixed(2),
      paid: paid.toFixed(2),
      outstandingLiability: approvedGross.minus(paid).toFixed(2),
    },
    paymentStatus,
    commitment: commitment
      ? {
          id: commitment.id,
          status: commitment.status,
          valuationBasis: commitment.valuationBasis,
          committed: commitment.committedAmount.toFixed(2),
          consumed: commitment.consumedAmount.toFixed(2),
          released: commitment.releasedAmount.toFixed(2),
          outstanding: outstanding.toFixed(2),
        }
      : null,
    closeout: closeout
      ? {
          id: closeout.id,
          closedAt: closeout.closedAt.toISOString(),
          closedByUserId: closeout.closedByUserId,
          releasedAmount: closeout.releasedAmount.toFixed(2),
        }
      : null,
    postCloseoutAdjustments,
    financialStage,
    financiallyClosed: financialStage === 'FINANCIALLY_CLOSED',
  };
}
