import type { Prisma, PrismaClient } from '@prisma/client';
import { Prisma as PrismaNamespace } from '@prisma/client';

/**
 * Shared read-time aggregation over JournalLine, grouped by account —
 * extracted from FinancialReportsService (M2) so BudgetAvailabilityService
 * can reuse the exact same primitive rather than a second implementation.
 * Nothing is stored or cached: a property/account with no posted journals
 * in the window returns an empty map, never a fabricated zero row.
 */
export type AccountAggregate = {
  code: string;
  name: string;
  classification: string;
  debit: Prisma.Decimal;
  credit: Prisma.Decimal;
};

export async function aggregateJournalLinesInRange(
  prisma: PrismaClient | Prisma.TransactionClient,
  organisationId: string,
  propertyId: string,
  startDate: Date,
  endDate: Date,
  financialFundId: string | undefined,
  accountId: string | undefined = undefined,
): Promise<Map<string, AccountAggregate>> {
  const lines = await prisma.journalLine.findMany({
    where: {
      organisationId,
      propertyId,
      financialFundId,
      accountId,
      journalEntry: { effectiveDate: { gte: startDate, lte: endDate } },
    },
    include: { account: { select: { code: true, name: true, classification: true } } },
  });

  const byAccount = new Map<string, AccountAggregate>();
  for (const line of lines) {
    const bucket = byAccount.get(line.accountId) ?? {
      code: line.account.code,
      name: line.account.name,
      classification: line.account.classification,
      debit: new PrismaNamespace.Decimal(0),
      credit: new PrismaNamespace.Decimal(0),
    };
    bucket.debit = bucket.debit.plus(line.debit);
    bucket.credit = bucket.credit.plus(line.credit);
    byAccount.set(line.accountId, bucket);
  }
  return byAccount;
}

/** CREDIT_NORMAL classifications net as credit-minus-debit; every other
 * classification (ASSET/EXPENSE) nets as debit-minus-credit — same
 * convention as FinancialReportsService.accountNet. */
export const CREDIT_NORMAL_CLASSIFICATIONS = new Set(['LIABILITY', 'EQUITY', 'INCOME']);

export function netAccountAmount(
  classification: string,
  debit: Prisma.Decimal,
  credit: Prisma.Decimal,
): Prisma.Decimal {
  return CREDIT_NORMAL_CLASSIFICATIONS.has(classification) ? credit.minus(debit) : debit.minus(credit);
}
