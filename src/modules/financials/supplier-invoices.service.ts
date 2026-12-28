import {
  Prisma,
  type PrismaClient,
  type SupplierInvoice,
  type SupplierInvoiceGstTreatment,
  type SupplierInvoiceSource,
  type SupplierInvoiceStatus,
} from '@prisma/client';
import { AppError, ConflictError, GovernanceErrorCode, NotFoundError, ValidationError } from '../../errors/AppError.js';
import { formatDateOnly, parseDateOnly } from '../../lib/dateOnly.js';
import { isDevFaultActive } from '../../lib/devSafety.js';
import { withPublicReference } from '../../lib/public-reference.js';
import type { AuthContext } from '../../middlewares/auth.middleware.js';
import { recordActivity } from '../activity/activity.js';
import { GstRegistrationService } from './gst-registration.service.js';
import { LedgerPostingService, type JournalEntryView } from './ledger-posting.service.js';
import { PostingProfileService } from './posting-profile.service.js';
import { invalidateFinancialApprovalForProperty } from '../onboarding/onboarding-financial-approval.js';
import type { CreateMigratedSupplierInvoiceInput, CreateSupplierInvoiceInput } from './supplier-invoices.schemas.js';

/**
 * M16.8+ — Accounts Payable Foundation (ADR-031). The first real producer of
 * PostingRole.ACCOUNTS_PAYABLE. Two posting paths, deliberately kept
 * mechanically separate (never just label-separate — see this module's
 * schema-level doc comment):
 *
 * - `approve()` (source=CREATED): a live, native invoice. Posts
 *   Dr expenseAccount (ex-GST) [+ Dr GST_RECEIVABLE if GST applies] /
 *   Cr ACCOUNTS_PAYABLE (total) — the ordinary "a real expense was just
 *   incurred" event.
 * - `createMigrated()` (source=MIGRATED_OPENING_BALANCE): a historical
 *   creditor balance captured from a scheme's own Creditors Report during
 *   onboarding, before WaslProp's own records begin. Posts
 *   Dr OPENING_BALANCE_EQUITY (total, no separate GST line — this is a
 *   balance migration, not a live GST-claim event, matching the ADR-031
 *   worked example) / Cr ACCOUNTS_PAYABLE (total), immediately at creation
 *   — never through the live approval workflow. Only creatable while
 *   FinancialConfiguration.status !== 'ACTIVE' (the same freeze
 *   FinancialsService.assertMutable enforces on LotOpeningPosition — see
 *   this module's schema doc comment on why AP hangs off that same gate).
 *
 * `invoiceNumber` is required even for a migrated invoice (ADR-031) — a
 * balance with no captured invoice number belongs in the aggregate
 * SupplierOpeningPosition instead, never a fabricated row here.
 *
 * M7 (maintenance-m7-architecture-design.md §10, §11, §14; ADR-035; ADR-036):
 *  - `createWithinTransaction` is the extracted create body (also sets
 *    `invoiceNumberNormalised`), reused by the work order invoice intake;
 *  - `postApprovalWithinTransaction` is the extracted approval posting,
 *    extended only by the ADR-035 §3 NOT_RECOVERABLE / NO_GST branch
 *    (Dr expense totalAmount / Cr AP totalAmount);
 *  - `approve()` locks the invoice row (D6); a work-order-linked invoice is
 *    DELEGATED to WorkOrderInvoiceService.approve (matching revalidation,
 *    commitment consumption — no bypass);
 *  - `reverse()` / `reverseWithinTransaction` are the minimum reusable AP
 *    reversal (ADR-036 §4): APPROVED with no APPLIED allocations only.
 */

/** M7 (design §4.2) — uppercased, non-alphanumerics stripped. Mirrors the
 * migration backfill `upper(regexp_replace("invoiceNumber", '[^A-Za-z0-9]', '', 'g'))`. */
export function normaliseInvoiceNumber(invoiceNumber: string): string {
  return invoiceNumber.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
}

/** Lock-then-read of one supplier invoice row (canonical order:
 * work_orders → supplier_invoices → … — design §7.1). */
export async function lockSupplierInvoice(
  tx: Prisma.TransactionClient,
  organisationId: string,
  invoiceId: string,
): Promise<SupplierInvoice> {
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM "supplier_invoices" WHERE id = ${invoiceId} AND "organisationId" = ${organisationId} FOR UPDATE`;
  if (locked.length === 0) throw new NotFoundError('Supplier invoice not found');
  return tx.supplierInvoice.findUniqueOrThrow({ where: { id: invoiceId } });
}

/** financial_configurations row lock for a property (last in the canonical order). */
export async function lockFinancialConfiguration(tx: Prisma.TransactionClient, propertyId: string): Promise<void> {
  const configuration = await tx.financialConfiguration.findUnique({ where: { propertyId }, select: { id: true } });
  if (configuration) {
    await tx.$queryRaw`SELECT id FROM "financial_configurations" WHERE id = ${configuration.id} FOR UPDATE`;
  }
}

/** ADR-035 §1 — the approval journal must debit exactly `recognisedExpenseAmount`
 * to the expense account and total exactly the gross invoice (gross liability =
 * expense + GST receivable). Throws (rolling the transaction back) otherwise. */
export function assertApprovalJournalReconciles(
  journal: JournalEntryView,
  invoice: { expenseAccountId: string; totalAmount: Prisma.Decimal },
  recognisedExpenseAmount: Prisma.Decimal,
): void {
  const expenseDebit = journal.lines
    .filter((l) => l.accountId === invoice.expenseAccountId)
    .reduce((sum, l) => sum.plus(l.debit), new Prisma.Decimal(0));
  const totalDebit = journal.lines.reduce((sum, l) => sum.plus(l.debit), new Prisma.Decimal(0));
  if (!expenseDebit.equals(recognisedExpenseAmount) || !totalDebit.equals(invoice.totalAmount)) {
    throw new AppError(
      'APPROVAL_JOURNAL_MISMATCH',
      `The approval journal does not reconcile: expense debit ${expenseDebit.toFixed(2)} vs recognised ${recognisedExpenseAmount.toFixed(2)}, ` +
        `total debit ${totalDebit.toFixed(2)} vs invoice total ${invoice.totalAmount.toFixed(2)}.`,
      500,
    );
  }
}

export interface ReverseSupplierInvoiceInput {
  reason: string;
  effectiveDate?: string;
}

export interface ApproveSupplierInvoiceOptions {
  acknowledgedWarningCodes?: string[];
  acknowledgementNote?: string;
  idempotencyKey?: string;
  /** Needed only for delegation to the work order approval path. */
  auth?: AuthContext;
}

export interface SupplierInvoiceView {
  id: string;
  publicReference: string;
  propertyId: string;
  supplierId: string;
  supplierName: string;
  financialFundId: string;
  fundName: string;
  expenseAccountId: string;
  expenseAccountCode: string;
  expenseAccountName: string;
  invoiceNumber: string;
  invoiceDate: string;
  dueDate: string;
  amount: string;
  gstAmount: string;
  totalAmount: string;
  /** SUM of APPLIED allocations against this invoice — derived, never stored. */
  paidAmount: string;
  outstandingAmount: string;
  status: SupplierInvoiceStatus;
  source: SupplierInvoiceSource;
  description: string | null;
  journalEntryId: string | null;
  createdByUserId: string | null;
  approvedByUserId: string | null;
  approvedAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** M7 (design §10.3) — the work order this invoice is linked to, if any. */
  workOrder: { id: string; publicReference: string } | null;
  /** M7 (ADR-035 §3) — set at approval; null before approval and for pre-M7 approvals. */
  gstTreatment: SupplierInvoiceGstTreatment | null;
  recognisedExpenseAmount: string | null;
  /** M7 (ADR-036 §4) — reversal. */
  reversalJournalEntryId: string | null;
  reversedAt: string | null;
  reversedByUserId: string | null;
  reversalReason: string | null;
}

const INVOICE_INCLUDE = {
  supplier: { select: { name: true } },
  fund: { select: { name: true } },
  expenseAccount: { select: { code: true, name: true } },
  allocations: { where: { status: 'APPLIED' as const }, select: { amount: true } },
  workOrderMatch: { select: { workOrder: { select: { id: true, publicReference: true } } } },
} satisfies Prisma.SupplierInvoiceInclude;

type InvoiceWithIncludes = Prisma.SupplierInvoiceGetPayload<{ include: typeof INVOICE_INCLUDE }>;

function toView(invoice: InvoiceWithIncludes): SupplierInvoiceView {
  const paid = invoice.allocations.reduce((sum, a) => sum.plus(a.amount), new Prisma.Decimal(0));
  return {
    id: invoice.id,
    publicReference: invoice.publicReference,
    propertyId: invoice.propertyId,
    supplierId: invoice.supplierId,
    supplierName: invoice.supplier.name,
    financialFundId: invoice.financialFundId,
    fundName: invoice.fund.name,
    expenseAccountId: invoice.expenseAccountId,
    expenseAccountCode: invoice.expenseAccount.code,
    expenseAccountName: invoice.expenseAccount.name,
    invoiceNumber: invoice.invoiceNumber,
    invoiceDate: formatDateOnly(invoice.invoiceDate),
    dueDate: formatDateOnly(invoice.dueDate),
    amount: invoice.amount.toFixed(2),
    gstAmount: invoice.gstAmount.toFixed(2),
    totalAmount: invoice.totalAmount.toFixed(2),
    paidAmount: paid.toFixed(2),
    outstandingAmount: invoice.totalAmount.minus(paid).toFixed(2),
    status: invoice.status,
    source: invoice.source,
    description: invoice.description,
    journalEntryId: invoice.journalEntryId,
    createdByUserId: invoice.createdByUserId,
    approvedByUserId: invoice.approvedByUserId,
    approvedAt: invoice.approvedAt ? invoice.approvedAt.toISOString() : null,
    createdAt: invoice.createdAt.toISOString(),
    updatedAt: invoice.updatedAt.toISOString(),
    workOrder: invoice.workOrderMatch ? invoice.workOrderMatch.workOrder : null,
    gstTreatment: invoice.gstTreatment,
    recognisedExpenseAmount: invoice.recognisedExpenseAmount ? invoice.recognisedExpenseAmount.toFixed(2) : null,
    reversalJournalEntryId: invoice.reversalJournalEntryId,
    reversedAt: invoice.reversedAt ? invoice.reversedAt.toISOString() : null,
    reversedByUserId: invoice.reversedByUserId,
    reversalReason: invoice.reversalReason,
  };
}

export { INVOICE_INCLUDE as SUPPLIER_INVOICE_VIEW_INCLUDE, toView as toSupplierInvoiceView };

export class SupplierInvoiceService {
  private readonly posting: LedgerPostingService;
  private readonly profiles: PostingProfileService;
  private readonly gstRegistration: GstRegistrationService;

  constructor(private readonly prisma: PrismaClient) {
    this.posting = new LedgerPostingService(prisma);
    this.profiles = new PostingProfileService(prisma);
    this.gstRegistration = new GstRegistrationService(prisma);
  }

  private async getOwnedProperty(organisationId: string, propertyId: string) {
    const property = await this.prisma.property.findFirst({ where: { id: propertyId, organisationId } });
    if (!property) throw new NotFoundError('Property not found');
    return property;
  }

  private async assertSupplierAndFundAndAccount(
    tx: Prisma.TransactionClient,
    organisationId: string,
    propertyId: string,
    input: { supplierId: string; financialFundId: string; expenseAccountId: string },
  ) {
    const supplier = await tx.supplier.findFirst({ where: { id: input.supplierId, organisationId, propertyId } });
    if (!supplier) throw new NotFoundError('Supplier not found');
    if (supplier.status !== 'ACTIVE') {
      throw new ConflictError(`${supplier.name} is inactive and can't receive a new invoice.`);
    }
    const fund = await tx.financialFund.findFirst({ where: { id: input.financialFundId, organisationId, propertyId } });
    if (!fund) throw new NotFoundError('Fund not found');
    const account = await tx.accountingAccount.findFirst({ where: { id: input.expenseAccountId, organisationId, propertyId } });
    if (!account) throw new NotFoundError('Expense account not found');
    if (account.classification !== 'EXPENSE') {
      throw new ConflictError(`${account.code} — ${account.name} is not an EXPENSE-classified account.`);
    }
    if (!account.isActive) {
      throw new ConflictError(`Account ${account.code} — ${account.name} is deactivated.`);
    }
    return { supplier, fund, account };
  }

  /** Closes the double-posting gap between the two migration mechanisms:
   * an individually-posted migrated invoice (this method, or createMigrated)
   * and a lump SupplierOpeningPosition row would otherwise be free to
   * represent the same real-world creditor balance twice, each posting its
   * own GL entry for it. bulkRecordMigratedInvoices is deliberately exempt
   * — it never posts its own GL entry, by construction (see that method). */
  private async assertNoLumpOpeningPosition(
    tx: Prisma.TransactionClient,
    propertyId: string,
    supplierId: string,
    financialFundId: string,
  ) {
    const existing = await tx.supplierOpeningPosition.findFirst({ where: { propertyId, supplierId, financialFundId } });
    if (existing) {
      throw new ConflictError(
        'This supplier already has a lump opening-position balance recorded for this fund — ' +
          'migrate it as part of that aggregate instead of a second, individually-posted invoice.',
      );
    }
  }

  async create(
    organisationId: string,
    actorUserId: string,
    propertyId: string,
    input: CreateSupplierInvoiceInput,
  ): Promise<SupplierInvoiceView> {
    await this.getOwnedProperty(organisationId, propertyId);

    const invoiceId = await this.prisma.$transaction(async (tx) => {
      const invoice = await this.createWithinTransaction(tx, organisationId, actorUserId, propertyId, input);
      return invoice.id;
    });

    return this.get(organisationId, propertyId, invoiceId);
  }

  /**
   * M7 (design §10.1) — the existing create body, extracted so the work
   * order invoice intake creates its DRAFT invoice through the same code
   * (validation, SINV reference, activity). Sets `invoiceNumberNormalised`.
   * The caller owns the transaction (and any work-order lock taken first).
   */
  async createWithinTransaction(
    tx: Prisma.TransactionClient,
    organisationId: string,
    actorUserId: string,
    propertyId: string,
    input: CreateSupplierInvoiceInput,
  ): Promise<SupplierInvoice> {
    const configuration = await tx.financialConfiguration.findUnique({ where: { propertyId } });
    if (!configuration) {
      throw new ConflictError('Start financial setup for this property before recording a supplier invoice.');
    }
    await this.assertSupplierAndFundAndAccount(tx, organisationId, propertyId, input);

    const amount = new Prisma.Decimal(input.amount);
    const gstAmount = new Prisma.Decimal(input.gstAmount);
    const totalAmount = amount.plus(gstAmount);

    const invoice = await withPublicReference('SINV', (publicReference) =>
      tx.supplierInvoice.create({
        data: {
          publicReference,
          organisationId,
          propertyId,
          financialConfigurationId: configuration.id,
          supplierId: input.supplierId,
          financialFundId: input.financialFundId,
          expenseAccountId: input.expenseAccountId,
          invoiceNumber: input.invoiceNumber,
          invoiceNumberNormalised: normaliseInvoiceNumber(input.invoiceNumber),
          invoiceDate: parseDateOnly(input.invoiceDate),
          dueDate: parseDateOnly(input.dueDate),
          amount,
          gstAmount,
          totalAmount,
          status: 'DRAFT',
          source: 'CREATED',
          description: input.description ?? null,
          createdByUserId: actorUserId,
        },
      }),
    );

    await recordActivity(tx, {
      organisationId,
      propertyId,
      actorUserId,
      eventType: 'SUPPLIER_INVOICE_CREATED',
      entityType: 'SupplierInvoice',
      entityId: invoice.id,
      title: `Supplier invoice drafted: ${invoice.invoiceNumber} (${totalAmount.toFixed(2)})`,
    });

    return invoice;
  }

  /**
   * M7 (design §11 step 7; ADR-035 §3) — the existing approval posting,
   * extracted. RECOVERABLE keeps today's lines exactly (Dr expense `amount`
   * [+ Dr GST_RECEIVABLE `gstAmount`] / Cr AP `totalAmount`);
   * NOT_RECOVERABLE and NO_GST expense the gross (Dr expense `totalAmount`
   * / Cr AP `totalAmount`, no GST line). Source ('SUPPLIER_INVOICE',
   * invoice.id, 1) — idempotent per ADR-021. Never updates the invoice row:
   * the caller does, in the same transaction.
   */
  async postApprovalWithinTransaction(
    tx: Prisma.TransactionClient,
    organisationId: string,
    actorUserId: string,
    invoice: SupplierInvoice,
    treatment: SupplierInvoiceGstTreatment,
  ): Promise<JournalEntryView> {
    if (isDevFaultActive('supplier-invoice-posting')) {
      throw new AppError('DEV_FAULT_INJECTED', 'Simulated supplier invoice posting failure (dev fault supplier-invoice-posting).', 500);
    }
    const propertyId = invoice.propertyId;
    // The expense account is the invoice's own stored expenseAccountId —
    // never posting-profile-resolved (unlike ACCOUNTS_PAYABLE/
    // GST_RECEIVABLE, which are semantic roles resolved to a concrete
    // account; the expense side is already a concrete account choice
    // made at invoice creation).
    const payableAccountId = await this.profiles.resolve(tx, propertyId, 'ACCOUNTS_PAYABLE', invoice.financialFundId);

    const lines: { accountId: string; financialFundId: string; debit: number; credit: number; lineNarration?: string }[] = [];
    if (treatment === 'RECOVERABLE') {
      lines.push({ accountId: invoice.expenseAccountId, financialFundId: invoice.financialFundId, debit: invoice.amount.toNumber(), credit: 0 });
      if (invoice.gstAmount.greaterThan(0)) {
        const gstAccountId = await this.profiles.resolve(tx, propertyId, 'GST_RECEIVABLE', invoice.financialFundId);
        lines.push({ accountId: gstAccountId, financialFundId: invoice.financialFundId, debit: invoice.gstAmount.toNumber(), credit: 0 });
      }
    } else {
      lines.push({
        accountId: invoice.expenseAccountId,
        financialFundId: invoice.financialFundId,
        debit: invoice.totalAmount.toNumber(),
        credit: 0,
        ...(treatment === 'NOT_RECOVERABLE' ? { lineNarration: 'Includes non-recoverable GST' } : {}),
      });
    }
    lines.push({
      accountId: payableAccountId,
      financialFundId: invoice.financialFundId,
      debit: 0,
      credit: invoice.totalAmount.toNumber(),
    });

    return this.posting.postWithinTransaction(tx, organisationId, actorUserId, propertyId, {
      effectiveDate: formatDateOnly(invoice.invoiceDate),
      sourceType: 'SUPPLIER_INVOICE',
      sourceId: invoice.id,
      narration: `Supplier invoice approved: ${invoice.invoiceNumber}`,
      lines,
    });
  }

  /**
   * The first real ACCOUNTS_PAYABLE producer. financials.approve only.
   *
   * M7 (design §7.2, §11 "Generic route"): a work-order-linked invoice is
   * DELEGATED to the work order approval (which locks the work order first,
   * revalidates matching, posts and consumes the commitment atomically) —
   * the generic endpoint can never bypass matching. An unlinked invoice
   * keeps today's path plus the invoice row lock (D6) and the ADR-035 GST
   * treatment (NOT_DECLARED → unchanged legacy posting). If the invoice was
   * linked between the unlocked read and the lock, 409 INVOICE_LINK_CHANGED
   * (the client retries and is then delegated).
   */
  async approve(
    organisationId: string,
    actorUserId: string,
    propertyId: string,
    invoiceId: string,
    options: ApproveSupplierInvoiceOptions = {},
  ): Promise<SupplierInvoiceView> {
    await this.getOwnedProperty(organisationId, propertyId);

    const linked = await this.prisma.workOrderInvoiceMatch.findFirst({
      where: { supplierInvoiceId: invoiceId, organisationId, propertyId },
      select: { workOrderId: true },
    });
    if (linked) {
      const { WorkOrderInvoiceService } = await import('../work-orders/work-order-invoices.service.js');
      const auth = options.auth ?? ({ userId: actorUserId, organisationId } as AuthContext);
      await new WorkOrderInvoiceService(this.prisma).approve(
        organisationId,
        auth,
        linked.workOrderId,
        invoiceId,
        { acknowledgedWarningCodes: options.acknowledgedWarningCodes ?? [], acknowledgementNote: options.acknowledgementNote },
        options.idempotencyKey,
      );
      return this.get(organisationId, propertyId, invoiceId);
    }

    await this.prisma.$transaction(async (tx) => {
      const exists = await tx.supplierInvoice.findFirst({ where: { id: invoiceId, organisationId, propertyId }, select: { id: true } });
      if (!exists) throw new NotFoundError('Supplier invoice not found');
      const invoice = await lockSupplierInvoice(tx, organisationId, invoiceId);
      if ((await tx.workOrderInvoiceMatch.count({ where: { supplierInvoiceId: invoiceId } })) > 0) {
        throw new ConflictError(
          'This invoice was linked to a work order while it was being approved — retry to approve it through the work order invoice matching.',
          undefined,
          GovernanceErrorCode.INVOICE_LINK_CHANGED,
        );
      }
      if (invoice.status !== 'DRAFT') {
        throw new ConflictError('Only a DRAFT invoice can be approved.');
      }
      await lockFinancialConfiguration(tx, propertyId);

      const gst = await this.gstRegistration.resolveGstTreatment(tx, propertyId, invoice.invoiceDate, invoice.gstAmount);
      const recognisedExpenseAmount = gst.recognisedExpenseAmount(invoice);
      const journal = await this.postApprovalWithinTransaction(tx, organisationId, actorUserId, invoice, gst.treatment);
      assertApprovalJournalReconciles(journal, invoice, recognisedExpenseAmount);

      await tx.supplierInvoice.update({
        where: { id: invoiceId },
        data: {
          status: 'APPROVED',
          approvedByUserId: actorUserId,
          approvedAt: new Date(),
          journalEntryId: journal.id,
          gstTreatment: gst.treatment,
          recognisedExpenseAmount,
        },
      });

      await recordActivity(tx, {
        organisationId,
        propertyId,
        actorUserId,
        eventType: 'SUPPLIER_INVOICE_APPROVED',
        entityType: 'SupplierInvoice',
        entityId: invoice.id,
        title: `Supplier invoice approved: ${invoice.invoiceNumber} (${invoice.totalAmount.toFixed(2)})`,
      });

      await invalidateFinancialApprovalForProperty(tx, propertyId);
    });

    return this.get(organisationId, propertyId, invoiceId);
  }

  /**
   * M7 (ADR-036 §4, design §14) — generic AP reversal. A work-order-linked
   * invoice is delegated to the work order reversal (which also restores
   * the commitment consumption before closeout). Unlinked: lock order
   * invoice → financial_configurations.
   */
  async reverse(
    organisationId: string,
    actorUserId: string,
    propertyId: string,
    invoiceId: string,
    input: ReverseSupplierInvoiceInput,
    auth?: AuthContext,
  ): Promise<SupplierInvoiceView> {
    await this.getOwnedProperty(organisationId, propertyId);

    const linked = await this.prisma.workOrderInvoiceMatch.findFirst({
      where: { supplierInvoiceId: invoiceId, organisationId, propertyId },
      select: { workOrderId: true },
    });
    if (linked) {
      const { WorkOrderInvoiceService } = await import('../work-orders/work-order-invoices.service.js');
      await new WorkOrderInvoiceService(this.prisma).reverse(
        organisationId,
        auth ?? ({ userId: actorUserId, organisationId } as AuthContext),
        linked.workOrderId,
        invoiceId,
        input,
      );
      return this.get(organisationId, propertyId, invoiceId);
    }

    await this.prisma.$transaction(async (tx) => {
      const exists = await tx.supplierInvoice.findFirst({ where: { id: invoiceId, organisationId, propertyId }, select: { id: true } });
      if (!exists) throw new NotFoundError('Supplier invoice not found');
      const invoice = await lockSupplierInvoice(tx, organisationId, invoiceId);
      if ((await tx.workOrderInvoiceMatch.count({ where: { supplierInvoiceId: invoiceId } })) > 0) {
        throw new ConflictError(
          'This invoice was linked to a work order while it was being reversed — retry.',
          undefined,
          GovernanceErrorCode.INVOICE_LINK_CHANGED,
        );
      }
      await this.reverseWithinTransaction(tx, organisationId, actorUserId, invoice, input);
    });

    return this.get(organisationId, propertyId, invoiceId);
  }

  /**
   * M7 (ADR-036 §4) — the minimum reusable AP reversal. The caller has
   * already locked the invoice row (and, on the work order path, the work
   * order before it). Refuses DRAFT/VOID/REVERSED/migrated invoices
   * (INVOICE_NOT_REVERSIBLE) and any invoice with an APPLIED payment
   * allocation (INVOICE_HAS_PAYMENTS — reverse the allocations first).
   * Reverses the approval journal through the ledger's subledger path
   * (effective date defaults to today and must fall in an OPEN period; the
   * original period is never reopened) and sets REVERSED.
   */
  async reverseWithinTransaction(
    tx: Prisma.TransactionClient,
    organisationId: string,
    actorUserId: string,
    invoice: SupplierInvoice,
    input: ReverseSupplierInvoiceInput,
  ): Promise<{ reversalJournal: JournalEntryView }> {
    if (invoice.source !== 'CREATED') {
      throw new ConflictError(
        'A migrated opening-balance invoice cannot be reversed here.',
        undefined,
        GovernanceErrorCode.INVOICE_NOT_REVERSIBLE,
      );
    }
    const applied = await tx.supplierPaymentAllocation.count({ where: { supplierInvoiceId: invoice.id, status: 'APPLIED' } });
    if (applied > 0) {
      throw new ConflictError(
        'This invoice has payments allocated to it. Reverse the payment allocations first.',
        { appliedAllocations: applied },
        GovernanceErrorCode.INVOICE_HAS_PAYMENTS,
      );
    }
    if (invoice.status !== 'APPROVED' || !invoice.journalEntryId) {
      throw new ConflictError(
        `Only an approved, unpaid invoice can be reversed (this one is ${invoice.status}).`,
        undefined,
        GovernanceErrorCode.INVOICE_NOT_REVERSIBLE,
      );
    }
    await lockFinancialConfiguration(tx, invoice.propertyId);

    const reversalJournal = await this.posting.reverseWithinTransaction(
      tx,
      organisationId,
      actorUserId,
      invoice.propertyId,
      invoice.journalEntryId,
      { reason: input.reason, effectiveDate: input.effectiveDate },
    );

    await tx.supplierInvoice.update({
      where: { id: invoice.id },
      data: {
        status: 'REVERSED',
        reversalJournalEntryId: reversalJournal.id,
        reversedAt: new Date(),
        reversedByUserId: actorUserId,
        reversalReason: input.reason,
      },
    });

    await recordActivity(tx, {
      organisationId,
      propertyId: invoice.propertyId,
      actorUserId,
      eventType: 'SUPPLIER_INVOICE_REVERSED',
      entityType: 'SupplierInvoice',
      entityId: invoice.id,
      title: `Supplier invoice reversed: ${invoice.invoiceNumber} (${invoice.totalAmount.toFixed(2)})`,
      description: input.reason,
      metadata: { journalEntryId: invoice.journalEntryId, reversalJournalEntryId: reversalJournal.id },
    });

    await invalidateFinancialApprovalForProperty(tx, invoice.propertyId);
    return { reversalJournal };
  }

  /** source=MIGRATED_OPENING_BALANCE. Only while FinancialConfiguration is
   * not yet ACTIVE — mirrors FinancialsService.assertMutable's own freeze
   * on LotOpeningPosition. Posts immediately, bypassing the DRAFT→APPROVED
   * workflow (see this module's doc comment). */
  async createMigrated(
    organisationId: string,
    actorUserId: string,
    propertyId: string,
    input: CreateMigratedSupplierInvoiceInput,
  ): Promise<SupplierInvoiceView> {
    await this.getOwnedProperty(organisationId, propertyId);

    const invoiceId = await this.prisma.$transaction(async (tx) => {
      const configuration = await tx.financialConfiguration.findUnique({ where: { propertyId } });
      if (!configuration) {
        throw new ConflictError('Start financial setup for this property before migrating a supplier invoice.');
      }
      if (configuration.status === 'ACTIVE') {
        throw new ConflictError(
          'This scheme’s financial opening position is already active and historically fixed. ' +
            'Corrections are made as a formal adjustment, not a new migrated invoice.',
        );
      }
      await this.assertSupplierAndFundAndAccount(tx, organisationId, propertyId, input);
      await this.assertNoLumpOpeningPosition(tx, propertyId, input.supplierId, input.financialFundId);

      const amount = new Prisma.Decimal(input.amount);
      const gstAmount = new Prisma.Decimal(input.gstAmount);
      const totalAmount = amount.plus(gstAmount);
      if (totalAmount.lessThanOrEqualTo(0)) {
        throw new ValidationError('A migrated invoice must have a positive total amount.');
      }

      const equityAccountId = await this.profiles.resolve(tx, propertyId, 'OPENING_BALANCE_EQUITY', input.financialFundId);
      const payableAccountId = await this.profiles.resolve(tx, propertyId, 'ACCOUNTS_PAYABLE', input.financialFundId);

      const invoice = await withPublicReference('SINV', (publicReference) =>
        tx.supplierInvoice.create({
          data: {
            publicReference,
            organisationId,
            propertyId,
            financialConfigurationId: configuration.id,
            supplierId: input.supplierId,
            financialFundId: input.financialFundId,
            expenseAccountId: input.expenseAccountId,
            invoiceNumber: input.invoiceNumber,
            invoiceDate: parseDateOnly(input.invoiceDate),
            dueDate: parseDateOnly(input.dueDate),
            amount,
            gstAmount,
            totalAmount,
            status: 'APPROVED',
            source: 'MIGRATED_OPENING_BALANCE',
            description: input.description ?? null,
            createdByUserId: actorUserId,
            approvedByUserId: actorUserId,
            approvedAt: new Date(),
          },
        }),
      );

      const journal = await this.posting.postWithinTransaction(tx, organisationId, actorUserId, propertyId, {
        effectiveDate: formatDateOnly(invoice.invoiceDate),
        sourceType: 'SUPPLIER_INVOICE',
        sourceId: invoice.id,
        narration: `Migrated opening-balance invoice: ${invoice.invoiceNumber} (${invoice.supplierId})`,
        lines: [
          { accountId: equityAccountId, financialFundId: input.financialFundId, debit: totalAmount.toNumber(), credit: 0 },
          { accountId: payableAccountId, financialFundId: input.financialFundId, debit: 0, credit: totalAmount.toNumber() },
        ],
      });

      await tx.supplierInvoice.update({ where: { id: invoice.id }, data: { journalEntryId: journal.id } });

      await recordActivity(tx, {
        organisationId,
        propertyId,
        actorUserId,
        eventType: 'SUPPLIER_INVOICE_CREATED',
        entityType: 'SupplierInvoice',
        entityId: invoice.id,
        title: `Migrated supplier invoice recorded: ${invoice.invoiceNumber} (${totalAmount.toFixed(2)})`,
      });

      await invalidateFinancialApprovalForProperty(tx, propertyId);

      return invoice.id;
    });

    return this.get(organisationId, propertyId, invoiceId);
  }

  /** Phase 4B — the "many invoices, one lump GL entry" migration path. For
   * a supplier with invoice-level evidence (e.g. a 51-invoice creditors
   * report) that should still land as ONE lump GL posting (via the
   * existing SupplierOpeningPositionService/generateSupplierOpeningJournal
   * aggregate mechanism) rather than 51 individual GL postings. Unlike
   * createMigrated(), this records each SupplierInvoice row for later
   * operational tracking/settlement but posts NO journal at all here — the
   * GL effect comes solely from the matching SupplierOpeningPosition lump
   * row, so this is deliberately exempt from the lump/individual
   * double-posting guard (it's designed to coexist with the lump row, not
   * conflict with it). Only while FinancialConfiguration is not yet ACTIVE. */
  async bulkRecordMigratedInvoices(
    organisationId: string,
    actorUserId: string,
    propertyId: string,
    input: { invoices: CreateMigratedSupplierInvoiceInput[] },
  ): Promise<SupplierInvoiceView[]> {
    await this.getOwnedProperty(organisationId, propertyId);

    const invoiceIds = await this.prisma.$transaction(async (tx) => {
      const configuration = await tx.financialConfiguration.findUnique({ where: { propertyId } });
      if (!configuration) {
        throw new ConflictError('Start financial setup for this property before migrating supplier invoices.');
      }
      if (configuration.status === 'ACTIVE') {
        throw new ConflictError(
          'This scheme’s financial opening position is already active and historically fixed. ' +
            'Corrections are made as a formal adjustment, not new migrated invoices.',
        );
      }

      const ids: string[] = [];
      for (const invoiceInput of input.invoices) {
        await this.assertSupplierAndFundAndAccount(tx, organisationId, propertyId, invoiceInput);

        const amount = new Prisma.Decimal(invoiceInput.amount);
        const gstAmount = new Prisma.Decimal(invoiceInput.gstAmount);
        const totalAmount = amount.plus(gstAmount);
        if (totalAmount.lessThanOrEqualTo(0)) {
          throw new ValidationError('A migrated invoice must have a positive total amount.');
        }

        const invoice = await withPublicReference('SINV', (publicReference) =>
          tx.supplierInvoice.create({
            data: {
              publicReference,
              organisationId,
              propertyId,
              financialConfigurationId: configuration.id,
              supplierId: invoiceInput.supplierId,
              financialFundId: invoiceInput.financialFundId,
              expenseAccountId: invoiceInput.expenseAccountId,
              invoiceNumber: invoiceInput.invoiceNumber,
              invoiceDate: parseDateOnly(invoiceInput.invoiceDate),
              dueDate: parseDateOnly(invoiceInput.dueDate),
              amount,
              gstAmount,
              totalAmount,
              status: 'APPROVED',
              source: 'MIGRATED_OPENING_BALANCE',
              description: invoiceInput.description ?? null,
              createdByUserId: actorUserId,
              approvedByUserId: actorUserId,
              approvedAt: new Date(),
              // journalEntryId deliberately left null — no GL posting here.
            },
          }),
        );
        ids.push(invoice.id);
      }

      await recordActivity(tx, {
        organisationId,
        propertyId,
        actorUserId,
        eventType: 'SUPPLIER_MIGRATED_INVOICES_BULK_RECORDED',
        entityType: 'Property',
        entityId: propertyId,
        title: `Migrated supplier invoices recorded in bulk (${input.invoices.length}, no individual GL posting)`,
      });

      await invalidateFinancialApprovalForProperty(tx, propertyId);

      return ids;
    });

    return Promise.all(invoiceIds.map((id) => this.get(organisationId, propertyId, id)));
  }

  /** Only a DRAFT invoice (never yet posted) can be voided — reversing an
   * already-APPROVED invoice's GL effect is out of scope for this
   * foundation milestone (no AP reversal mechanism exists yet, mirroring
   * how levies/receipts each got reversal as a separate, later addition). */
  async void(organisationId: string, actorUserId: string, propertyId: string, invoiceId: string): Promise<SupplierInvoiceView> {
    await this.getOwnedProperty(organisationId, propertyId);

    await this.prisma.$transaction(async (tx) => {
      const invoice = await tx.supplierInvoice.findFirst({ where: { id: invoiceId, organisationId, propertyId } });
      if (!invoice) throw new NotFoundError('Supplier invoice not found');
      if (invoice.status !== 'DRAFT') {
        throw new ConflictError('Only a DRAFT invoice (not yet approved/posted) can be voided.');
      }
      // M7 (design §10.2) — a work-order-linked invoice is voided only by
      // the work order unlink/reject actions, which also close its match.
      if ((await tx.workOrderInvoiceMatch.count({ where: { supplierInvoiceId: invoiceId } })) > 0) {
        throw new ConflictError(
          'This invoice is linked to a work order — unlink or reject it from the work order instead.',
          undefined,
          GovernanceErrorCode.INVOICE_LINK_CHANGED,
        );
      }

      await tx.supplierInvoice.update({ where: { id: invoiceId }, data: { status: 'VOID' } });

      await recordActivity(tx, {
        organisationId,
        propertyId,
        actorUserId,
        eventType: 'SUPPLIER_INVOICE_VOIDED',
        entityType: 'SupplierInvoice',
        entityId: invoice.id,
        title: `Supplier invoice voided: ${invoice.invoiceNumber}`,
      });

      await invalidateFinancialApprovalForProperty(tx, propertyId);
    });

    return this.get(organisationId, propertyId, invoiceId);
  }

  async list(
    organisationId: string,
    propertyId: string,
    filters: { supplierId?: string; status?: SupplierInvoiceStatus },
  ): Promise<SupplierInvoiceView[]> {
    await this.getOwnedProperty(organisationId, propertyId);
    const invoices = await this.prisma.supplierInvoice.findMany({
      where: { organisationId, propertyId, supplierId: filters.supplierId, status: filters.status },
      include: INVOICE_INCLUDE,
      orderBy: { createdAt: 'desc' },
    });
    return invoices.map(toView);
  }

  async get(organisationId: string, propertyId: string, invoiceId: string): Promise<SupplierInvoiceView> {
    await this.getOwnedProperty(organisationId, propertyId);
    const invoice = await this.prisma.supplierInvoice.findFirst({
      where: { id: invoiceId, organisationId, propertyId },
      include: INVOICE_INCLUDE,
    });
    if (!invoice) throw new NotFoundError('Supplier invoice not found');
    return toView(invoice);
  }
}
