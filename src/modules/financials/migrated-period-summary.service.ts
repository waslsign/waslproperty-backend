import { Prisma, type PrismaClient } from '@prisma/client';
import { ConflictError, NotFoundError } from '../../errors/AppError.js';
import { withPublicReference } from '../../lib/public-reference.js';
import { recordActivity } from '../activity/activity.js';
import type { BulkSetMigratedPeriodSummaryLinesInput } from './migrated-period-summary.schemas.js';
import { invalidateFinancialApprovalForProperty } from '../onboarding/onboarding-financial-approval.js';

/**
 * Phase 4B — Financial Onboarding migration posting. The pre-cutover
 * current-financial-year activity staging table — gated by the SAME
 * FinancialConfiguration/assertMutable freeze as LotOpeningPosition/
 * SupplierOpeningPosition (editable only pre-ACTIVE, frozen once
 * activated). Replace-all on bulkSet, same rationale as
 * SupplierOpeningPositionService.bulkSet: no natural per-row unique key,
 * so a resubmission is idempotent by construction rather than needing an
 * artificial one.
 */

export interface MigratedPeriodSummaryLineView {
  id: string;
  publicReference: string;
  financialFundId: string;
  fundName: string;
  lineType: 'LEVY_INCOME' | 'EXPENSE';
  expenseAccountId: string | null;
  expenseAccountCode: string | null;
  expenseAccountName: string | null;
  amount: string;
  referenceNote: string | null;
  createdByUserId: string | null;
  createdAt: string;
  updatedAt: string;
}

const LINE_INCLUDE = {
  fund: { select: { name: true } },
  expenseAccount: { select: { code: true, name: true } },
} satisfies Prisma.MigratedPeriodSummaryLineInclude;

type LineWithIncludes = Prisma.MigratedPeriodSummaryLineGetPayload<{ include: typeof LINE_INCLUDE }>;

function toView(line: LineWithIncludes): MigratedPeriodSummaryLineView {
  return {
    id: line.id,
    publicReference: line.publicReference,
    financialFundId: line.financialFundId,
    fundName: line.fund.name,
    lineType: line.lineType,
    expenseAccountId: line.expenseAccountId,
    expenseAccountCode: line.expenseAccount?.code ?? null,
    expenseAccountName: line.expenseAccount?.name ?? null,
    amount: line.amount.toFixed(2),
    referenceNote: line.referenceNote,
    createdByUserId: line.createdByUserId,
    createdAt: line.createdAt.toISOString(),
    updatedAt: line.updatedAt.toISOString(),
  };
}

export class MigratedPeriodSummaryService {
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
    input: BulkSetMigratedPeriodSummaryLinesInput,
  ): Promise<MigratedPeriodSummaryLineView[]> {
    await this.getOwnedProperty(organisationId, propertyId);

    await this.prisma.$transaction(async (tx) => {
      const configuration = await tx.financialConfiguration.findUnique({ where: { propertyId } });
      if (!configuration) {
        throw new ConflictError('Start financial setup for this property before recording migrated period summary lines.');
      }
      if (configuration.status === 'ACTIVE') {
        throw new ConflictError(
          'This scheme’s financial opening position is already active and historically fixed. ' +
            'Corrections are made as a formal adjustment, not an edit to the migration setup.',
        );
      }

      for (const line of input.lines) {
        const fund = await tx.financialFund.findFirst({ where: { id: line.financialFundId, organisationId, propertyId } });
        if (!fund) throw new NotFoundError('Fund not found');
        if (line.lineType === 'EXPENSE') {
          const account = await tx.accountingAccount.findFirst({
            where: { id: line.expenseAccountId as string, organisationId, propertyId },
          });
          if (!account) throw new NotFoundError('Expense account not found');
          if (account.classification !== 'EXPENSE') {
            throw new ConflictError(`${account.code} — ${account.name} is not an EXPENSE-classified account.`);
          }
        }
      }

      await tx.migratedPeriodSummaryLine.deleteMany({ where: { financialConfigurationId: configuration.id } });

      for (const line of input.lines) {
        await withPublicReference('MPSL', (publicReference) =>
          tx.migratedPeriodSummaryLine.create({
            data: {
              publicReference,
              organisationId,
              propertyId,
              financialConfigurationId: configuration.id,
              financialFundId: line.financialFundId,
              lineType: line.lineType,
              expenseAccountId: line.lineType === 'EXPENSE' ? (line.expenseAccountId as string) : null,
              amount: line.amount,
              referenceNote: line.referenceNote ?? null,
              createdByUserId: actorUserId,
            },
          }),
        );
      }

      await recordActivity(tx, {
        organisationId,
        propertyId,
        actorUserId,
        eventType: 'MIGRATED_PERIOD_SUMMARY_RECORDED',
        entityType: 'Property',
        entityId: propertyId,
        title: `Migrated period summary lines recorded (${input.lines.length})`,
      });

      await invalidateFinancialApprovalForProperty(tx, propertyId);
    });

    return this.list(organisationId, propertyId);
  }

  async list(organisationId: string, propertyId: string): Promise<MigratedPeriodSummaryLineView[]> {
    await this.getOwnedProperty(organisationId, propertyId);
    const lines = await this.prisma.migratedPeriodSummaryLine.findMany({
      where: { organisationId, propertyId },
      include: LINE_INCLUDE,
      orderBy: { createdAt: 'asc' },
    });
    return lines.map(toView);
  }
}
