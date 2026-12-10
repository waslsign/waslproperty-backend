import { Prisma, type PrismaClient } from '@prisma/client';
import { ConflictError, NotFoundError } from '../../errors/AppError.js';
import { formatDateOnly, parseDateOnly } from '../../lib/dateOnly.js';
import { withPublicReference } from '../../lib/public-reference.js';
import { recordActivity } from '../activity/activity.js';
import type { BulkSetSupplierOpeningPositionsInput } from './supplier-opening-positions.schemas.js';
import { invalidateFinancialApprovalForProperty } from '../onboarding/onboarding-financial-approval.js';

/**
 * M16.8+ — Accounts Payable Foundation (ADR-031). The AP-side mirror of
 * FinancialsService.bulkSetLotOpeningPositions — gated by the SAME
 * FinancialConfiguration/assertMutable freeze (no parallel state machine;
 * see this module's schema doc comment). Unlike LotOpeningPosition, there
 * is no natural per-row unique key here (supplierId may be null, and more
 * than one lump entry can legitimately exist), so a bulk-set call replaces
 * the whole table — the same "the UI naturally edits the whole list"
 * semantics as the lot-position editor, applied via replace-all instead of
 * per-row upsert, which keeps a resubmission idempotent (never
 * accumulating duplicates) without needing an artificial key.
 */

export interface SupplierOpeningPositionView {
  id: string;
  publicReference: string;
  supplierId: string | null;
  supplierName: string | null;
  expenseAccountId: string;
  expenseAccountCode: string;
  expenseAccountName: string;
  financialFundId: string;
  fundName: string;
  amount: string;
  asOfDate: string;
  currencyCode: string;
  referenceNote: string;
  createdByUserId: string | null;
  createdAt: string;
  updatedAt: string;
}

const POSITION_INCLUDE = {
  supplier: { select: { name: true } },
  expenseAccount: { select: { code: true, name: true } },
  fund: { select: { name: true } },
} satisfies Prisma.SupplierOpeningPositionInclude;

type PositionWithIncludes = Prisma.SupplierOpeningPositionGetPayload<{ include: typeof POSITION_INCLUDE }>;

function toView(p: PositionWithIncludes): SupplierOpeningPositionView {
  return {
    id: p.id,
    publicReference: p.publicReference,
    supplierId: p.supplierId,
    supplierName: p.supplier?.name ?? null,
    expenseAccountId: p.expenseAccountId,
    expenseAccountCode: p.expenseAccount.code,
    expenseAccountName: p.expenseAccount.name,
    financialFundId: p.financialFundId,
    fundName: p.fund.name,
    amount: p.amount.toFixed(2),
    asOfDate: formatDateOnly(p.asOfDate),
    currencyCode: p.currencyCode,
    referenceNote: p.referenceNote,
    createdByUserId: p.createdByUserId,
    createdAt: p.createdAt.toISOString(),
    updatedAt: p.updatedAt.toISOString(),
  };
}

export class SupplierOpeningPositionService {
  constructor(private readonly prisma: PrismaClient) {}

  private async getOwnedProperty(organisationId: string, propertyId: string) {
    const property = await this.prisma.property.findFirst({ where: { id: propertyId, organisationId } });
    if (!property) throw new NotFoundError('Property not found');
    return property;
  }

  async bulkSet(
    organisationId: string,
    actorUserId: string,
    propertyId: string,
    input: BulkSetSupplierOpeningPositionsInput,
  ): Promise<SupplierOpeningPositionView[]> {
    await this.getOwnedProperty(organisationId, propertyId);

    await this.prisma.$transaction(async (tx) => {
      const configuration = await tx.financialConfiguration.findUnique({ where: { propertyId } });
      if (!configuration) {
        throw new ConflictError('Start financial setup for this property before recording supplier opening positions.');
      }
      if (configuration.status === 'ACTIVE') {
        throw new ConflictError(
          'This scheme’s financial opening position is already active and historically fixed. ' +
            'Corrections are made as a formal adjustment, not an edit to the opening setup.',
        );
      }

      for (const entry of input.positions) {
        if (entry.supplierId) {
          const supplier = await tx.supplier.findFirst({ where: { id: entry.supplierId, organisationId, propertyId } });
          if (!supplier) throw new NotFoundError('Supplier not found');
          // Double-posting guard: this same creditor balance must not also
          // be represented by an individually-posted migrated invoice
          // (createMigrated) for the same supplier+fund — bulk-recorded
          // invoices (bulkRecordMigratedInvoices) are exempt, by design,
          // since they never post their own GL entry.
          const individuallyPosted = await tx.supplierInvoice.findFirst({
            where: {
              organisationId,
              propertyId,
              supplierId: entry.supplierId,
              financialFundId: entry.financialFundId,
              source: 'MIGRATED_OPENING_BALANCE',
              journalEntryId: { not: null },
            },
          });
          if (individuallyPosted) {
            throw new ConflictError(
              `${supplier.name} already has an individually-posted migrated invoice for this fund — ` +
                'represent it there instead of a second, lump opening-position balance.',
            );
          }
        }
        const account = await tx.accountingAccount.findFirst({ where: { id: entry.expenseAccountId, organisationId, propertyId } });
        if (!account) throw new NotFoundError('Expense account not found');
        if (account.classification !== 'EXPENSE') {
          throw new ConflictError(`${account.code} — ${account.name} is not an EXPENSE-classified account.`);
        }
        const fund = await tx.financialFund.findFirst({ where: { id: entry.financialFundId, organisationId, propertyId } });
        if (!fund) throw new NotFoundError('Fund not found');
      }

      await tx.supplierOpeningPosition.deleteMany({ where: { financialConfigurationId: configuration.id } });

      for (const entry of input.positions) {
        await withPublicReference('SOPB', (publicReference) =>
          tx.supplierOpeningPosition.create({
            data: {
              publicReference,
              organisationId,
              propertyId,
              financialConfigurationId: configuration.id,
              supplierId: entry.supplierId ?? null,
              expenseAccountId: entry.expenseAccountId,
              financialFundId: entry.financialFundId,
              invoiceLevel: false,
              amount: entry.amount,
              asOfDate: parseDateOnly(entry.asOfDate),
              currencyCode: configuration.currencyCode as string,
              referenceNote: entry.referenceNote,
              createdByUserId: actorUserId,
            },
          }),
        );
      }

      await recordActivity(tx, {
        organisationId,
        propertyId,
        actorUserId,
        eventType: 'SUPPLIER_OPENING_POSITION_RECORDED',
        entityType: 'Property',
        entityId: propertyId,
        title: `Supplier opening positions recorded (${input.positions.length})`,
      });

      await invalidateFinancialApprovalForProperty(tx, propertyId);
    });

    return this.list(organisationId, propertyId);
  }

  async list(organisationId: string, propertyId: string): Promise<SupplierOpeningPositionView[]> {
    await this.getOwnedProperty(organisationId, propertyId);
    const positions = await this.prisma.supplierOpeningPosition.findMany({
      where: { organisationId, propertyId },
      include: POSITION_INCLUDE,
      orderBy: { createdAt: 'asc' },
    });
    return positions.map(toView);
  }
}
