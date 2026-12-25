import { Prisma, type PrismaClient } from '@prisma/client';
import { NotFoundError } from '../../errors/AppError.js';
import { aggregateJournalLinesInRange } from './journal-aggregation.js';

/**
 * M2 (maintenance-financial integration) — see the "Maintenance-Financial
 * Integration: Purchase Commitments" section of prisma/schema.prisma for
 * the three load-bearing decisions this exists to uphold. This is the one
 * place `Available Budget = Approved Budget - Actual Recognised Expenses -
 * Outstanding Commitments` (ADR-018 D4, maintenance-workflow gap analysis
 * §6) is computed — never stored, always read-time.
 *
 * GST basis (flagged for accountant confirmation per ADR-018 D6 — see the
 * M2 completion report): `actual` is the net movement on the budget line's
 * own expenseAccountId only. SupplierInvoicesService.approve() posts GST to
 * a separate GST_RECEIVABLE account, never the expense account itself, so
 * this comparison is already ex-GST on both sides (plannedAmount is a
 * planning figure with no GST component either) without any special-casing
 * here. Available Budget is a budgeting figure, never a cash-balance one —
 * see BudgetAvailabilityView's own doc comment.
 */

export interface BudgetAvailabilityView {
  financialBudgetLineId: string;
  financialFundId: string;
  accountId: string | null;
  /** The budget line's own planned figure for its financial year. */
  plannedAmount: string;
  /** Net posted GL movement on this line's account for its budget's
   * financial-year window — accrual basis: an APPROVED (but unpaid)
   * SupplierInvoice already counts here (see SupplierInvoicesService.
   * approve posting at approval, not payment); a later payment never
   * posts a second expense line, so it can never double-count. */
  actual: string;
  /** SUM of (committedAmount - consumedAmount - releasedAmount) across
   * every OPEN PurchaseCommitment against this budget line — never
   * includes a CLOSED/CANCELLED commitment's already-resolved amount. */
  outstandingCommitments: string;
  /** plannedAmount - actual - outstandingCommitments. This is an
   * AVAILABLE BUDGET figure (a planning/control concept), never AVAILABLE
   * CASH (a bank-balance concept) — the two are never interchangeable; a
   * scheme can have positive available budget and zero cash, or the
   * reverse, and neither figure should ever be read as standing in for
   * the other. */
  available: string;
}

export type BudgetAvailabilityResult = BudgetAvailabilityView | { noApprovedBudget: true };

export class BudgetAvailabilityService {
  constructor(private readonly prisma: PrismaClient) {}

  /** Null only when the property has no approved budget at all — callers
   * must surface this explicitly (see this module's doc comment), never
   * default to treating it as $0 available. */
  async computeForBudgetLine(
    organisationId: string,
    propertyId: string,
    financialBudgetLineId: string,
    client: PrismaClient | Prisma.TransactionClient = this.prisma,
    /** Excludes one commitment's own current outstanding from the
     * `Committed` term — used by PurchaseCommitmentService.adjustCommitment
     * to ask "what would available budget be without this commitment's
     * existing exposure", inside the same lock, before applying its
     * proposed new exposure. */
    excludeCommitmentId?: string,
  ): Promise<BudgetAvailabilityResult> {
    const line = await client.financialBudgetLine.findFirst({
      where: { id: financialBudgetLineId, organisationId, propertyId },
      include: { budget: true },
    });
    if (!line) {
      throw new NotFoundError('Budget line not found');
    }
    if (line.budget.status !== 'APPROVED' && line.budget.status !== 'ACTIVE') {
      return { noApprovedBudget: true };
    }

    const byAccount = await aggregateJournalLinesInRange(
      client,
      organisationId,
      propertyId,
      line.budget.financialYearStartDate,
      line.budget.financialYearEndDate,
      line.financialFundId,
      line.accountId ?? undefined,
    );
    let actual = new Prisma.Decimal(0);
    if (line.accountId) {
      const bucket = byAccount.get(line.accountId);
      if (bucket) {
        // EXPENSE classification is debit-normal — see
        // journal-aggregation.ts's netAccountAmount for the general rule;
        // inlined here since this is always exactly one, already-known
        // classification.
        actual = bucket.debit.minus(bucket.credit);
      }
    }

    const outstanding = await this.outstandingCommitmentsForBudgetLine(
      financialBudgetLineId,
      client,
      excludeCommitmentId,
    );
    const available = line.plannedAmount.minus(actual).minus(outstanding);

    return {
      financialBudgetLineId: line.id,
      financialFundId: line.financialFundId,
      accountId: line.accountId,
      plannedAmount: line.plannedAmount.toFixed(2),
      actual: actual.toFixed(2),
      outstandingCommitments: outstanding.toFixed(2),
      available: available.toFixed(2),
    };
  }

  /** Sum of every OPEN commitment's own outstanding balance for one
   * budget line — the `Committed` term of ADR-018 D4's formula. Reused
   * by PurchaseCommitmentService inside the same lock/transaction when
   * deciding whether a new/adjusted commitment fits available budget. */
  async outstandingCommitmentsForBudgetLine(
    financialBudgetLineId: string,
    client: PrismaClient | Prisma.TransactionClient = this.prisma,
    excludeCommitmentId?: string,
  ): Promise<Prisma.Decimal> {
    const commitments = await client.purchaseCommitment.findMany({
      where: {
        financialBudgetLineId,
        status: 'OPEN',
        ...(excludeCommitmentId ? { id: { not: excludeCommitmentId } } : {}),
      },
      select: { committedAmount: true, consumedAmount: true, releasedAmount: true },
    });
    return commitments.reduce(
      (sum, c) => sum.plus(c.committedAmount).minus(c.consumedAmount).minus(c.releasedAmount),
      new Prisma.Decimal(0),
    );
  }
}
