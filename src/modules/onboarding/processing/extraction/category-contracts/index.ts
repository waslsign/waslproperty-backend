import type { OnboardingDocumentCategory } from '@prisma/client';
import type { CategoryExtractionContract } from '../extraction.types.js';
import { lotEntitlementScheduleContract } from './lot-entitlement-schedule.contract.js';
import {
  balanceSheetContract,
  cashManagementReportContract,
  fundBalanceStatementContract,
  incomeAndExpenditureContract,
} from './financial-statements.contract.js';
import {
  budgetAndLevyScheduleContract,
  creditorsContract,
  levyAndArrearsContract,
} from './levies-and-creditors.contract.js';
import { bankStatementContract, trialBalanceContract } from './banking-and-ledger.contract.js';
import {
  financialIntakeFormContract,
  nonFinancialIntakeFormContract,
  strataRollContract,
} from './roll-and-intake-forms.contract.js';

/** Every category EXCEPT REGISTERED_STRATA_PLAN (special-cased onto the
 * existing nsw-strata-plan pipeline — see extract-document.ts) and
 * UNCLASSIFIED (no extraction is possible for a document whose type isn't
 * known — stays a visible, legitimate outcome needing human reclassification,
 * same design note as OnboardingDocumentCategory's own schema comment). */
export const CATEGORY_CONTRACTS: Partial<
  Record<OnboardingDocumentCategory, CategoryExtractionContract>
> = {
  LOT_ENTITLEMENT_SCHEDULE: lotEntitlementScheduleContract,
  STRATA_ROLL_OR_LOT_ROLL: strataRollContract,
  NON_FINANCIAL_INTAKE_FORM: nonFinancialIntakeFormContract,
  FINANCIAL_INTAKE_FORM: financialIntakeFormContract,
  BALANCE_SHEET: balanceSheetContract,
  INCOME_AND_EXPENDITURE_STATEMENT: incomeAndExpenditureContract,
  FUND_BALANCE_STATEMENT: fundBalanceStatementContract,
  CASH_MANAGEMENT_REPORT: cashManagementReportContract,
  APPROVED_BUDGET_OR_LEVY_SCHEDULE: budgetAndLevyScheduleContract,
  LEVY_AND_ARREARS_REPORT: levyAndArrearsContract,
  CREDITORS_AND_AGED_PAYABLES: creditorsContract,
  BANK_STATEMENT_OR_RECONCILIATION: bankStatementContract,
  TRIAL_BALANCE_OR_GENERAL_LEDGER: trialBalanceContract,
};
