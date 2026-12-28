import { Prisma, type PrismaClient, type PurchaseCommitmentValuationBasis } from '@prisma/client';
import { resolveGstStatus, type ResolvedGstStatus } from '../financials/gst-registration.service.js';

/**
 * M6 final remediation (design doc §20.5) — financial allocation
 * enforcement at formal issuance.
 *
 * Applicability is M2's own test, reused rather than invented: a work
 * order is FINANCIALLY MANAGED when its property's FinancialConfiguration
 * is ACTIVE — the same condition under which the M2 allocation UI
 * (FinancialAllocationSection) is shown, budgets can be created
 * (BudgetsService) and financial reports run. Applicability is never
 * inferred from whether allocation fields happen to be populated.
 *
 * For a financially managed work order with a positive authorised total,
 * issuance requires every item below; each missing one is listed (never
 * just the first). A non-financial property, a configuration that is not
 * ACTIVE, or a zero-cost job is a legitimate non-financial workflow and is
 * reported as `applicable: false`.
 */

export type AllocationRequirementCode =
  | 'FUND'
  | 'EXPENSE_ACCOUNT'
  | 'BUDGET_LINE'
  | 'CURRENCY'
  | 'ACCOUNTING_PERIOD'
  /** M7 (ADR-035 §4) — GST-registered scheme, but the governing quote or an
   * approved variation has no GST breakout. */
  | 'GST_BREAKOUT';

/** M7 (design §13.4) — informational, never blocks issuance. */
export interface AllocationWarning {
  code: 'GST_REGISTRATION_NOT_DECLARED';
  message: string;
}

export interface AllocationRequirementIssue {
  code: AllocationRequirementCode;
  message: string;
}

export interface MaintenanceAllocation {
  financialFundId: string | null;
  expenseAccountId: string | null;
  financialBudgetLineId: string | null;
}

export interface IssuanceFinancialAllocation {
  /** FinancialConfiguration.status === 'ACTIVE' for the work order's property. */
  financiallyManaged: boolean;
  /** financiallyManaged AND authorised total > 0 — a commitment is
   * mandatory exactly when this is true. */
  applicable: boolean;
  /** Plain-language explanation of applicability, for the preview checklist. */
  reason: string;
  /** True when nothing is missing (always true when not applicable). */
  complete: boolean;
  missing: AllocationRequirementIssue[];
  /** True when an APPROVED/ACTIVE budget covers the issuance date, so a
   * budget line is mandatory. False means M2's "no approved budget yet"
   * case: fund + account + period suffice, and the commitment goes
   * through decideOverBudget's no-approved-budget rule. */
  budgetLineRequired: boolean;
  configurationCurrencyCode: string | null;
  /** M7 (ADR-035 §4) — the scheme's GST status on the issuance date. */
  gstRegistrationStatus: ResolvedGstStatus;
  /** M7 (ADR-035 §4) — REGISTERED → GST_EXCLUSIVE, anything else →
   * GST_INCLUSIVE (the M6 behaviour). */
  valuationBasis: PurchaseCommitmentValuationBasis;
  warnings: AllocationWarning[];
}

/** Date-only (UTC midnight) — accounting periods and budget years are
 * @db.Date columns; comparing them against a full timestamp would wrongly
 * exclude the last day of a period. */
export function toDateOnly(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

export async function assessIssuanceFinancialAllocation(
  client: PrismaClient | Prisma.TransactionClient,
  params: {
    organisationId: string;
    propertyId: string;
    workOrderCurrencyCode: string;
    authorisedTotal: Prisma.Decimal;
    issuanceDate: Date;
    /** Null when the work order has no maintenance request at all. */
    allocation: MaintenanceAllocation | null;
    /** M7 — the commercial summary's ex-GST authorised total (null when a
     * component lacks a GST breakout); only consulted for GST_EXCLUSIVE. */
    authorisedTotalExclGst?: string | null;
  },
): Promise<IssuanceFinancialAllocation> {
  const configuration = await client.financialConfiguration.findUnique({
    where: { propertyId: params.propertyId },
    select: { status: true, currencyCode: true },
  });
  const financiallyManaged = configuration?.status === 'ACTIVE';
  const gstRegistrationStatus = await resolveGstStatus(client, params.propertyId, params.issuanceDate);
  const valuationBasis: PurchaseCommitmentValuationBasis =
    gstRegistrationStatus === 'REGISTERED' ? 'GST_EXCLUSIVE' : 'GST_INCLUSIVE';
  const notApplicable = (reason: string): IssuanceFinancialAllocation => ({
    financiallyManaged,
    applicable: false,
    reason,
    complete: true,
    missing: [],
    budgetLineRequired: false,
    configurationCurrencyCode: configuration?.currencyCode ?? null,
    gstRegistrationStatus,
    valuationBasis,
    warnings: [],
  });
  if (!financiallyManaged) {
    return notApplicable(
      'Financial management is not active for this property — the work order is issued without a purchase commitment.',
    );
  }
  if (params.authorisedTotal.lessThanOrEqualTo(0)) {
    return notApplicable('The authorised total is zero — no purchase commitment is required.');
  }

  const day = toDateOnly(params.issuanceDate);
  const dayLabel = day.toISOString().slice(0, 10);
  const allocation = params.allocation ?? { financialFundId: null, expenseAccountId: null, financialBudgetLineId: null };
  const missing: AllocationRequirementIssue[] = [];

  if (!allocation.financialFundId) {
    missing.push({ code: 'FUND', message: 'No fund is allocated on the maintenance request.' });
  }

  if (!allocation.expenseAccountId) {
    missing.push({ code: 'EXPENSE_ACCOUNT', message: 'No expense (GL) account is allocated on the maintenance request.' });
  } else {
    const account = await client.accountingAccount.findFirst({
      where: { id: allocation.expenseAccountId, organisationId: params.organisationId, propertyId: params.propertyId },
      select: { code: true, name: true, isActive: true, classification: true },
    });
    if (!account) {
      missing.push({ code: 'EXPENSE_ACCOUNT', message: 'The allocated expense account no longer exists on this property.' });
    } else if (!account.isActive || account.classification !== 'EXPENSE') {
      missing.push({
        code: 'EXPENSE_ACCOUNT',
        message: `The allocated account ${account.code} — ${account.name} is ${account.isActive ? 'not an EXPENSE account' : 'deactivated'}.`,
      });
    }
  }

  const coveringBudgets = await client.financialBudget.findMany({
    where: {
      propertyId: params.propertyId,
      status: { in: ['APPROVED', 'ACTIVE'] },
      financialYearStartDate: { lte: day },
      financialYearEndDate: { gte: day },
    },
    select: { id: true },
  });
  const budgetLineRequired = coveringBudgets.length > 0;
  if (budgetLineRequired) {
    if (!allocation.financialBudgetLineId) {
      missing.push({
        code: 'BUDGET_LINE',
        message: `An approved budget covers ${dayLabel}, but no budget line is allocated on the maintenance request.`,
      });
    } else {
      const line = await client.financialBudgetLine.findFirst({
        where: { id: allocation.financialBudgetLineId, organisationId: params.organisationId, propertyId: params.propertyId },
        select: { budgetId: true },
      });
      if (!line || !coveringBudgets.some((b) => b.id === line.budgetId)) {
        missing.push({
          code: 'BUDGET_LINE',
          message: `The allocated budget line is not part of the approved budget covering ${dayLabel}.`,
        });
      }
    }
  }

  if (!configuration?.currencyCode) {
    missing.push({ code: 'CURRENCY', message: 'The property’s financial configuration has no currency set.' });
  } else if (configuration.currencyCode !== params.workOrderCurrencyCode) {
    missing.push({
      code: 'CURRENCY',
      message: `The work order is in ${params.workOrderCurrencyCode}, but this property’s financial configuration is in ${configuration.currencyCode}.`,
    });
  }

  const period = await client.accountingPeriod.findFirst({
    where: { propertyId: params.propertyId, startDate: { lte: day }, endDate: { gte: day } },
    select: { status: true },
  });
  if (!period) {
    missing.push({ code: 'ACCOUNTING_PERIOD', message: `No accounting period covers the issuance date ${dayLabel}.` });
  } else if (period.status !== 'OPEN') {
    missing.push({ code: 'ACCOUNTING_PERIOD', message: `The accounting period covering ${dayLabel} is closed.` });
  }

  if (valuationBasis === 'GST_EXCLUSIVE' && params.authorisedTotalExclGst == null) {
    missing.push({
      code: 'GST_BREAKOUT',
      message:
        'This scheme is GST-registered, so the commitment is valued excluding GST — the governing quotation and every approved variation need an ex-GST amount and GST breakout.',
    });
  }
  const warnings: AllocationWarning[] = [];
  if (gstRegistrationStatus === 'NOT_DECLARED') {
    warnings.push({
      code: 'GST_REGISTRATION_NOT_DECLARED',
      message:
        'This scheme has not declared its GST registration — the commitment is valued including GST. Declare it in the general ledger settings before invoices with GST are approved against this work order.',
    });
  }

  return {
    financiallyManaged,
    applicable: true,
    reason: 'Financial management is active and the authorised total is above zero — a purchase commitment is created at issuance.',
    complete: missing.length === 0,
    missing,
    budgetLineRequired,
    configurationCurrencyCode: configuration?.currencyCode ?? null,
    gstRegistrationStatus,
    valuationBasis,
    warnings,
  };
}
