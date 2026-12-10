import { Prisma, type PrismaClient, type SupplierInvoiceSource, type SupplierInvoiceStatus } from '@prisma/client';
import { ConflictError, NotFoundError, ValidationError } from '../../errors/AppError.js';
import { formatDateOnly, parseDateOnly } from '../../lib/dateOnly.js';
import { withPublicReference } from '../../lib/public-reference.js';
import { recordActivity } from '../activity/activity.js';
import { LedgerPostingService } from './ledger-posting.service.js';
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
 */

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
}

const INVOICE_INCLUDE = {
  supplier: { select: { name: true } },
  fund: { select: { name: true } },
  expenseAccount: { select: { code: true, name: true } },
  allocations: { where: { status: 'APPLIED' as const }, select: { amount: true } },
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
  };
}

export class SupplierInvoiceService {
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

  async create(
    organisationId: string,
    actorUserId: string,
    propertyId: string,
    input: CreateSupplierInvoiceInput,
  ): Promise<SupplierInvoiceView> {
    await this.getOwnedProperty(organisationId, propertyId);

    const invoiceId = await this.prisma.$transaction(async (tx) => {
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

      return invoice.id;
    });

    return this.get(organisationId, propertyId, invoiceId);
  }

  /** The first real ACCOUNTS_PAYABLE producer. financials.approve only. */
  async approve(organisationId: string, actorUserId: string, propertyId: string, invoiceId: string): Promise<SupplierInvoiceView> {
    await this.getOwnedProperty(organisationId, propertyId);

    await this.prisma.$transaction(async (tx) => {
      const invoice = await tx.supplierInvoice.findFirst({ where: { id: invoiceId, organisationId, propertyId } });
      if (!invoice) throw new NotFoundError('Supplier invoice not found');
      if (invoice.status !== 'DRAFT') {
        throw new ConflictError('Only a DRAFT invoice can be approved.');
      }

      // The expense account is the invoice's own stored expenseAccountId —
      // never posting-profile-resolved (unlike ACCOUNTS_PAYABLE/
      // GST_RECEIVABLE, which are semantic roles resolved to a concrete
      // account; the expense side is already a concrete account choice
      // made at invoice creation).
      const payableAccountId = await this.profiles.resolve(tx, propertyId, 'ACCOUNTS_PAYABLE', invoice.financialFundId);

      const lines: { accountId: string; financialFundId: string; debit: number; credit: number; lineNarration?: string }[] = [
        { accountId: invoice.expenseAccountId, financialFundId: invoice.financialFundId, debit: invoice.amount.toNumber(), credit: 0 },
      ];
      if (invoice.gstAmount.greaterThan(0)) {
        const gstAccountId = await this.profiles.resolve(tx, propertyId, 'GST_RECEIVABLE', invoice.financialFundId);
        lines.push({ accountId: gstAccountId, financialFundId: invoice.financialFundId, debit: invoice.gstAmount.toNumber(), credit: 0 });
      }
      lines.push({
        accountId: payableAccountId,
        financialFundId: invoice.financialFundId,
        debit: 0,
        credit: invoice.totalAmount.toNumber(),
      });

      const journal = await this.posting.postWithinTransaction(tx, organisationId, actorUserId, propertyId, {
        effectiveDate: formatDateOnly(invoice.invoiceDate),
        sourceType: 'SUPPLIER_INVOICE',
        sourceId: invoice.id,
        narration: `Supplier invoice approved: ${invoice.invoiceNumber}`,
        lines,
      });

      await tx.supplierInvoice.update({
        where: { id: invoiceId },
        data: { status: 'APPROVED', approvedByUserId: actorUserId, approvedAt: new Date(), journalEntryId: journal.id },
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
