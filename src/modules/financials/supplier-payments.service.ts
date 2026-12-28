import { Prisma, type PrismaClient } from '@prisma/client';
import { ConflictError, NotFoundError } from '../../errors/AppError.js';
import { formatDateOnly, parseDateOnly } from '../../lib/dateOnly.js';
import { withPublicReference } from '../../lib/public-reference.js';
import { recordActivity } from '../activity/activity.js';
import { generateManualSourceId, LedgerPostingService } from './ledger-posting.service.js';
import { PostingProfileService } from './posting-profile.service.js';
import { invalidateFinancialApprovalForProperty } from '../onboarding/onboarding-financial-approval.js';
import type { CreateSupplierPaymentAllocationInput, RecordSupplierPaymentInput } from './supplier-payments.schemas.js';

/**
 * M16.8+ — Accounts Payable Foundation (ADR-031). Mirrors
 * ReceiptsService's allocation mechanics on the payable side: a
 * SupplierPayment records cash paid out (no posting of its own — a payment
 * only has a GL effect once allocated, since AP doesn't have a receipts-
 * style "unapplied cash" liability to post against; see this module's own
 * doc comment for why this differs from Receipt's unconditional Dr FUND_CASH
 * / Cr UNAPPLIED_CASH post). Each SupplierPaymentAllocation posts
 * Dr ACCOUNTS_PAYABLE / Cr FUND_CASH for its own amount — explicit-only,
 * no auto-allocation (ADR-031).
 */

export interface SupplierPaymentAllocationView {
  id: string;
  publicReference: string;
  supplierPaymentId: string;
  supplierInvoiceId: string;
  supplierInvoicePublicReference: string;
  amount: string;
  status: string;
  journalEntryId: string;
  reversedByUserId: string | null;
  reversedAt: string | null;
  reversalReason: string | null;
  createdByUserId: string;
  createdAt: string;
}

export interface SupplierPaymentView {
  id: string;
  publicReference: string;
  propertyId: string;
  supplierId: string;
  supplierName: string;
  financialFundId: string;
  fundName: string;
  sourceCashAccountId: string;
  amount: string;
  appliedAmount: string;
  unappliedAmount: string;
  paymentDate: string;
  paymentMethod: string;
  paymentReference: string | null;
  description: string | null;
  createdByUserId: string;
  createdAt: string;
  allocations: SupplierPaymentAllocationView[];
}

const PAYMENT_INCLUDE = {
  supplier: { select: { name: true } },
  fund: { select: { name: true } },
  allocations: { include: { invoice: { select: { publicReference: true } } }, orderBy: { createdAt: 'asc' as const } },
} satisfies Prisma.SupplierPaymentInclude;

type PaymentWithIncludes = Prisma.SupplierPaymentGetPayload<{ include: typeof PAYMENT_INCLUDE }>;

function toAllocationView(a: {
  id: string;
  publicReference: string;
  supplierPaymentId: string;
  supplierInvoiceId: string;
  invoice: { publicReference: string };
  amount: Prisma.Decimal;
  status: string;
  journalEntryId: string;
  reversedByUserId: string | null;
  reversedAt: Date | null;
  reversalReason: string | null;
  createdByUserId: string;
  createdAt: Date;
}): SupplierPaymentAllocationView {
  return {
    id: a.id,
    publicReference: a.publicReference,
    supplierPaymentId: a.supplierPaymentId,
    supplierInvoiceId: a.supplierInvoiceId,
    supplierInvoicePublicReference: a.invoice.publicReference,
    amount: a.amount.toFixed(2),
    status: a.status,
    journalEntryId: a.journalEntryId,
    reversedByUserId: a.reversedByUserId,
    reversedAt: a.reversedAt ? a.reversedAt.toISOString() : null,
    reversalReason: a.reversalReason,
    createdByUserId: a.createdByUserId,
    createdAt: a.createdAt.toISOString(),
  };
}

function toPaymentView(payment: PaymentWithIncludes): SupplierPaymentView {
  const applied = payment.allocations
    .filter((a) => a.status === 'APPLIED')
    .reduce((sum, a) => sum.plus(a.amount), new Prisma.Decimal(0));
  return {
    id: payment.id,
    publicReference: payment.publicReference,
    propertyId: payment.propertyId,
    supplierId: payment.supplierId,
    supplierName: payment.supplier.name,
    financialFundId: payment.financialFundId,
    fundName: payment.fund.name,
    sourceCashAccountId: payment.sourceCashAccountId,
    amount: payment.amount.toFixed(2),
    appliedAmount: applied.toFixed(2),
    unappliedAmount: payment.amount.minus(applied).toFixed(2),
    paymentDate: formatDateOnly(payment.paymentDate),
    paymentMethod: payment.paymentMethod,
    paymentReference: payment.paymentReference,
    description: payment.description,
    createdByUserId: payment.createdByUserId,
    createdAt: payment.createdAt.toISOString(),
    allocations: payment.allocations.map((a) => toAllocationView(a)),
  };
}

export class SupplierPaymentService {
  private readonly posting: LedgerPostingService;
  private readonly profiles: PostingProfileService;

  constructor(private readonly prisma: PrismaClient) {
    this.posting = new LedgerPostingService(prisma);
    this.profiles = new PostingProfileService(prisma);
  }

  private async getOwnedProperty(organisationId: string, propertyId: string) {
    const property = await this.prisma.property.findFirst({ where: { id: propertyId, organisationId } });
    if (!property) throw new NotFoundError('Property not found');
    return property;
  }

  private async invoiceOutstanding(
    tx: Prisma.TransactionClient,
    invoiceId: string,
  ): Promise<{ invoice: Prisma.SupplierInvoiceGetPayload<object>; outstanding: Prisma.Decimal }> {
    const invoice = await tx.supplierInvoice.findUniqueOrThrow({ where: { id: invoiceId } });
    const applied = await tx.supplierPaymentAllocation.aggregate({
      where: { supplierInvoiceId: invoiceId, status: 'APPLIED' },
      _sum: { amount: true },
    });
    const appliedAmount = new Prisma.Decimal(applied._sum.amount ?? 0);
    return { invoice, outstanding: invoice.totalAmount.minus(appliedAmount) };
  }

  private async paymentUnapplied(tx: Prisma.TransactionClient, paymentId: string): Promise<Prisma.Decimal> {
    const payment = await tx.supplierPayment.findUniqueOrThrow({ where: { id: paymentId } });
    const applied = await tx.supplierPaymentAllocation.aggregate({
      where: { supplierPaymentId: paymentId, status: 'APPLIED' },
      _sum: { amount: true },
    });
    return payment.amount.minus(applied._sum.amount ?? new Prisma.Decimal(0));
  }

  private async updateInvoiceStatus(tx: Prisma.TransactionClient, invoiceId: string): Promise<void> {
    const { invoice, outstanding } = await this.invoiceOutstanding(tx, invoiceId);
    // M7 — VOID and REVERSED are terminal; payments never change them.
    if (invoice.status === 'VOID' || invoice.status === 'REVERSED') return;
    let next = invoice.status;
    if (outstanding.lessThanOrEqualTo(0)) next = 'PAID';
    else if (outstanding.lessThan(invoice.totalAmount)) next = 'PART_PAID';
    else next = 'APPROVED';
    if (next !== invoice.status) {
      await tx.supplierInvoice.update({ where: { id: invoiceId }, data: { status: next } });
    }
  }

  /** M7 (design §2.3 D2, §7) — canonical lock order for payment paths:
   * supplier_invoices (ascending id) → supplier_payments →
   * financial_configurations (taken by the posting engine). Every
   * outstanding / unapplied figure is read AFTER these locks, so two
   * concurrent partial payments can never over-pay one invoice. Ids that
   * don't exist simply lock nothing (the later read raises 404). */
  private async lockInvoices(tx: Prisma.TransactionClient, invoiceIds: string[]): Promise<void> {
    const ids = [...new Set(invoiceIds)].sort();
    for (const id of ids) {
      await tx.$queryRaw`SELECT id FROM "supplier_invoices" WHERE id = ${id} FOR UPDATE`;
    }
  }

  private async lockPayment(tx: Prisma.TransactionClient, paymentId: string): Promise<void> {
    await tx.$queryRaw`SELECT id FROM "supplier_payments" WHERE id = ${paymentId} FOR UPDATE`;
  }

  /** The one place a supplier-payment allocation is actually posted — Dr
   * ACCOUNTS_PAYABLE (the liability shrinks) / Cr FUND_CASH (cash paid
   * out), the exact mirror of ReceiptsService's own Dr/Cr convention for
   * its UNAPPLIED_CASH/LOT_LEVY_RECEIVABLE pair. */
  private async applyAllocationWithinTransaction(
    tx: Prisma.TransactionClient,
    organisationId: string,
    actorUserId: string,
    propertyId: string,
    paymentId: string,
    supplierInvoiceId: string,
    amount: number,
  ) {
    // M7 D2 — lock-then-read (a re-lock of an invoice already locked by
    // record()'s ascending pre-lock is a no-op).
    await this.lockInvoices(tx, [supplierInvoiceId]);
    await this.lockPayment(tx, paymentId);
    const payment = await tx.supplierPayment.findFirst({ where: { id: paymentId, organisationId, propertyId } });
    if (!payment) throw new NotFoundError('Supplier payment not found');

    const { invoice, outstanding } = await this.invoiceOutstanding(tx, supplierInvoiceId);
    if (invoice.organisationId !== organisationId || invoice.propertyId !== propertyId) {
      throw new NotFoundError('Supplier invoice not found');
    }
    if (invoice.status === 'VOID') {
      throw new ConflictError('This invoice has been voided and cannot be paid.');
    }
    if (invoice.status === 'DRAFT') {
      throw new ConflictError('This invoice has not been approved yet — approve it before paying it.');
    }
    // M7 (design §12, ADR-036 §4) — a reversed invoice is no longer a liability.
    if (invoice.status === 'REVERSED') {
      throw new ConflictError('This invoice has been reversed and cannot be paid.');
    }
    // Cross-fund allocation is deliberately not supported — mirrors
    // ReceiptsService's own cross-fund rejection exactly.
    if (invoice.financialFundId !== payment.financialFundId) {
      throw new ConflictError(
        'This payment was recorded against a different fund than this invoice — cross-fund allocation is not supported.',
      );
    }
    if (invoice.supplierId !== payment.supplierId) {
      throw new ConflictError('This invoice belongs to a different supplier than this payment.');
    }

    const amountDecimal = new Prisma.Decimal(amount);
    if (amountDecimal.greaterThan(outstanding)) {
      throw new ConflictError(`This would over-pay the invoice — only ${outstanding.toFixed(2)} is still outstanding on it.`);
    }
    const unapplied = await this.paymentUnapplied(tx, paymentId);
    if (amountDecimal.greaterThan(unapplied)) {
      throw new ConflictError(`This would allocate more than this payment has left unapplied (${unapplied.toFixed(2)} remaining).`);
    }

    const payableAccountId = await this.profiles.resolve(tx, propertyId, 'ACCOUNTS_PAYABLE', invoice.financialFundId);

    const journal = await this.posting.postWithinTransaction(tx, organisationId, actorUserId, propertyId, {
      effectiveDate: formatDateOnly(payment.paymentDate),
      sourceType: 'SUPPLIER_PAYMENT_ALLOCATION',
      // A random id per allocation attempt — never a deterministic
      // (paymentId, invoiceId) composite, since a single payment can
      // legitimately apply against the same invoice more than once (e.g.
      // a top-up allocation after a partial one) and each must be its own
      // posting, not treated as an idempotent retry of the first (mirrors
      // ReceiptsService.applyAllocationWithinTransaction's own reasoning).
      sourceId: generateManualSourceId(),
      narration: `Payment ${payment.publicReference} applied against invoice ${invoice.publicReference}`,
      lines: [
        { accountId: payableAccountId, financialFundId: invoice.financialFundId, debit: amount, credit: 0 },
        { accountId: payment.sourceCashAccountId, financialFundId: invoice.financialFundId, debit: 0, credit: amount },
      ],
    });

    const allocation = await withPublicReference('SPAL', (publicReference) =>
      tx.supplierPaymentAllocation.create({
        data: {
          publicReference,
          organisationId,
          propertyId,
          supplierPaymentId: paymentId,
          supplierInvoiceId,
          amount,
          journalEntryId: journal.id,
          createdByUserId: actorUserId,
        },
      }),
    );

    await this.updateInvoiceStatus(tx, supplierInvoiceId);

    await recordActivity(tx, {
      organisationId,
      propertyId,
      actorUserId,
      eventType: 'SUPPLIER_PAYMENT_ALLOCATION_CREATED',
      entityType: 'SupplierPaymentAllocation',
      entityId: allocation.id,
      title: `Allocated ${amountDecimal.toFixed(2)} from payment ${payment.publicReference} to invoice ${invoice.publicReference}`,
    });

    await invalidateFinancialApprovalForProperty(tx, propertyId);

    return allocation;
  }

  async record(
    organisationId: string,
    actorUserId: string,
    propertyId: string,
    input: RecordSupplierPaymentInput,
  ): Promise<SupplierPaymentView> {
    await this.getOwnedProperty(organisationId, propertyId);

    const paymentId = await this.prisma.$transaction(async (tx) => {
      // M7 D2 — every allocated invoice locked first, in ascending id order.
      await this.lockInvoices(tx, (input.allocations ?? []).map((a) => a.supplierInvoiceId));
      const configuration = await tx.financialConfiguration.findUnique({ where: { propertyId } });
      if (!configuration) {
        throw new ConflictError('Start financial setup for this property before recording a supplier payment.');
      }
      const supplier = await tx.supplier.findFirst({ where: { id: input.supplierId, organisationId, propertyId } });
      if (!supplier) throw new NotFoundError('Supplier not found');
      const fund = await tx.financialFund.findFirst({ where: { id: input.financialFundId, organisationId, propertyId } });
      if (!fund) throw new NotFoundError('Fund not found');

      const cashAccountId = await this.profiles.resolve(tx, propertyId, 'FUND_CASH', input.financialFundId);

      const payment = await withPublicReference('SPAY', (publicReference) =>
        tx.supplierPayment.create({
          data: {
            publicReference,
            organisationId,
            propertyId,
            financialConfigurationId: configuration.id,
            supplierId: input.supplierId,
            financialFundId: input.financialFundId,
            sourceCashAccountId: cashAccountId,
            amount: input.amount,
            paymentDate: parseDateOnly(input.paymentDate),
            paymentMethod: input.paymentMethod,
            paymentReference: input.paymentReference ?? null,
            description: input.description ?? null,
            createdByUserId: actorUserId,
          },
        }),
      );

      await recordActivity(tx, {
        organisationId,
        propertyId,
        actorUserId,
        eventType: 'SUPPLIER_PAYMENT_RECORDED',
        entityType: 'SupplierPayment',
        entityId: payment.id,
        title: `Supplier payment recorded: ${new Prisma.Decimal(input.amount).toFixed(2)} to ${supplier.name}`,
      });

      await invalidateFinancialApprovalForProperty(tx, propertyId);

      if (input.allocations?.length) {
        for (const alloc of input.allocations) {
          await this.applyAllocationWithinTransaction(
            tx,
            organisationId,
            actorUserId,
            propertyId,
            payment.id,
            alloc.supplierInvoiceId,
            alloc.amount,
          );
        }
      }

      return payment.id;
    });

    return this.get(organisationId, propertyId, paymentId);
  }

  /** financials.approve only — the standalone "allocate previously
   * unapplied payment" action. */
  async createAllocation(
    organisationId: string,
    actorUserId: string,
    propertyId: string,
    paymentId: string,
    input: CreateSupplierPaymentAllocationInput,
  ): Promise<SupplierPaymentAllocationView> {
    await this.getOwnedProperty(organisationId, propertyId);
    const allocation = await this.prisma.$transaction((tx) =>
      this.applyAllocationWithinTransaction(tx, organisationId, actorUserId, propertyId, paymentId, input.supplierInvoiceId, input.amount),
    );
    const full = await this.prisma.supplierPaymentAllocation.findUniqueOrThrow({
      where: { id: allocation.id },
      include: { invoice: { select: { publicReference: true } } },
    });
    return toAllocationView(full);
  }

  /** Never edits `amount` — posts the exact opposite journal (Dr FUND_CASH
   * / Cr ACCOUNTS_PAYABLE) and flips this row's own status, mirroring
   * ReceiptsService.reverseAllocation's reversal-in-place discipline. */
  async reverseAllocation(
    organisationId: string,
    actorUserId: string,
    propertyId: string,
    allocationId: string,
    reason: string,
  ): Promise<SupplierPaymentAllocationView> {
    await this.getOwnedProperty(organisationId, propertyId);

    await this.prisma.$transaction(async (tx) => {
      // M7 (design §7.2) — allocation reverse locks invoice → payment →
      // (config via posting); the ids are immutable, so they are read
      // first, then the status is re-read under the locks.
      const ref = await tx.supplierPaymentAllocation.findFirst({
        where: { id: allocationId, organisationId, propertyId },
        select: { supplierInvoiceId: true, supplierPaymentId: true },
      });
      if (!ref) throw new NotFoundError('Allocation not found');
      await this.lockInvoices(tx, [ref.supplierInvoiceId]);
      await this.lockPayment(tx, ref.supplierPaymentId);
      const allocation = await tx.supplierPaymentAllocation.findUniqueOrThrow({ where: { id: allocationId } });
      if (allocation.status !== 'APPLIED') {
        throw new ConflictError('This allocation has already been reversed.');
      }

      await this.posting.reverseWithinTransaction(tx, organisationId, actorUserId, propertyId, allocation.journalEntryId, { reason });

      await tx.supplierPaymentAllocation.update({
        where: { id: allocationId },
        data: { status: 'REVERSED', reversedByUserId: actorUserId, reversedAt: new Date(), reversalReason: reason },
      });

      await this.updateInvoiceStatus(tx, allocation.supplierInvoiceId);

      await recordActivity(tx, {
        organisationId,
        propertyId,
        actorUserId,
        eventType: 'SUPPLIER_PAYMENT_ALLOCATION_REVERSED',
        entityType: 'SupplierPaymentAllocation',
        entityId: allocation.id,
        title: `Supplier payment allocation reversed: ${allocation.publicReference}`,
      });

      await invalidateFinancialApprovalForProperty(tx, propertyId);
    });

    const full = await this.prisma.supplierPaymentAllocation.findUniqueOrThrow({
      where: { id: allocationId },
      include: { invoice: { select: { publicReference: true } } },
    });
    return toAllocationView(full);
  }

  async list(organisationId: string, propertyId: string, filters: { supplierId?: string }): Promise<SupplierPaymentView[]> {
    await this.getOwnedProperty(organisationId, propertyId);
    const payments = await this.prisma.supplierPayment.findMany({
      where: { organisationId, propertyId, supplierId: filters.supplierId },
      include: PAYMENT_INCLUDE,
      orderBy: { createdAt: 'desc' },
    });
    return payments.map(toPaymentView);
  }

  async get(organisationId: string, propertyId: string, paymentId: string): Promise<SupplierPaymentView> {
    await this.getOwnedProperty(organisationId, propertyId);
    const payment = await this.prisma.supplierPayment.findFirst({
      where: { id: paymentId, organisationId, propertyId },
      include: PAYMENT_INCLUDE,
    });
    if (!payment) throw new NotFoundError('Supplier payment not found');
    return toPaymentView(payment);
  }
}
