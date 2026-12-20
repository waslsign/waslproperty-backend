import type { CreateAccountTemplateInput } from './accounts.schemas.js';

/**
 * ADR-034 — Automatic Chart of Accounts & Posting Profile Provisioning.
 *
 * The shared (fund-agnostic) half of a standard Australian strata chart of
 * accounts — everything that is NOT one-per-fund (see
 * financial-provisioning.service.ts for the fund-specific half: Cash,
 * Lot Levy Receivable, Levy Income, generated once per actual
 * FinancialFund since no fixed set of funds exists until a scheme creates
 * them). Every code/role here mirrors the exact (role -> shared account)
 * convention already established by this codebase's own integration test
 * fixtures (see financial-accounts-payable.test.ts/financial-ledger.test.ts's
 * setupOpeningProfile helpers — OPENING_BALANCE_EQUITY, UNAPPLIED_CASH,
 * ACCOUNTS_PAYABLE and GST_RECEIVABLE are always configured WITHOUT a
 * financialFundId, never per fund).
 *
 * This is a plain data constant, never read live after a property
 * provisions from it (AccountTemplateService.provision() copies lines into
 * independent AccountingAccount rows, same as any other template) — so
 * changing this constant only affects properties provisioned after the
 * change, exactly like updating any other AccountTemplate.
 */
export const DEFAULT_ACCOUNT_TEMPLATE_NAME = 'WaslProp Standard — Australian Strata';

export const DEFAULT_ACCOUNT_TEMPLATE_LINES: CreateAccountTemplateInput['lines'] = [
  { code: '2000', name: 'GST Receivable', classification: 'ASSET' },
  { code: '2100', name: 'Accounts Payable', classification: 'LIABILITY' },
  { code: '2200', name: 'Unapplied Owner Cash', classification: 'LIABILITY' },
  { code: '2300', name: 'GST Payable', classification: 'LIABILITY' },
  { code: '2400', name: 'Inter-Fund Clearing', classification: 'LIABILITY' },
  { code: '2900', name: 'Suspense', classification: 'LIABILITY' },
  { code: '3000', name: 'Opening Balance Equity', classification: 'EQUITY' },
  { code: '4900', name: 'Other Income', classification: 'INCOME' },
  { code: '5000', name: 'Repairs & Maintenance', classification: 'EXPENSE' },
  { code: '5010', name: 'Insurance', classification: 'EXPENSE' },
  { code: '5020', name: 'Utilities', classification: 'EXPENSE' },
  { code: '5030', name: 'Cleaning', classification: 'EXPENSE' },
  { code: '5040', name: 'Management Fees', classification: 'EXPENSE' },
  { code: '5050', name: 'Bank Fees', classification: 'EXPENSE' },
  { code: '5900', name: 'Administration Expenses — General', classification: 'EXPENSE' },
];

/** Maps each shared template line to the PostingRole it backs — read by
 * FinancialProvisioningService.ensureSharedChartOfAccounts() to configure
 * the posting profile once the accounts themselves exist. Not every
 * shared account backs a role still resolved by a real producer today
 * (GST_PAYABLE, SUSPENSE, INTER_FUND_TRANSFER are reserved — see
 * ADR-032's note on LEVY_INCOME being "reserved since schema inception");
 * they are provisioned anyway so the gap this ADR closes never reopens the
 * moment one gets its first producer. */
export const SHARED_ROLE_BY_CODE: Record<string, string> = {
  '2000': 'GST_RECEIVABLE',
  '2100': 'ACCOUNTS_PAYABLE',
  '2200': 'UNAPPLIED_CASH',
  '2300': 'GST_PAYABLE',
  '2400': 'INTER_FUND_TRANSFER',
  '2900': 'SUSPENSE',
  '3000': 'OPENING_BALANCE_EQUITY',
};
