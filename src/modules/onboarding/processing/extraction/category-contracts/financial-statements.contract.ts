import { z } from 'zod';
import type { CategoryExtractionContract } from '../extraction.types.js';
import { rowWithPage, wrappedField } from '../extraction.types.js';

const PROMPT_PREAMBLE =
  'This is a strata/property scheme financial document. Funds (e.g. "Administration Fund", "Capital Works Fund") are reported separately — never collapse two funds into one total unless the document itself does so. Cash-at-bank, owners\' equity/funds, and surplus/deficit are three DIFFERENT concepts — extract each only where the document itself actually labels it that way; never infer one from another.';

// --- BALANCE_SHEET ---

const balanceSheetSchema = z.object({
  asOfDate: wrappedField(z.string()),
  funds: z.array(
    rowWithPage({
      fundName: z.string(),
      cashAtBank: z.number().nullable(),
      otherAssets: z.number().nullable(),
      totalLiabilities: z.number().nullable(),
      netAssets: z.number().nullable(),
    }),
  ),
  totalCashAtBank: wrappedField(z.number()),
  totalAssets: wrappedField(z.number()),
  totalLiabilities: wrappedField(z.number()),
  ownersFundsOrEquity: wrappedField(z.number()),
  surplusOrDeficit: wrappedField(z.number()),
});

export const balanceSheetContract: CategoryExtractionContract = {
  category: 'BALANCE_SHEET',
  aiInterpreter: {
    rawSchema: balanceSheetSchema,
    promptHints: `${PROMPT_PREAMBLE}\nThis is specifically a Balance Sheet: it reports assets, liabilities, and owners' equity/funds AS AT one date — never a period. Distinguish cash-at-bank (an asset) from owners' funds/equity (a balancing figure) from surplus/deficit (a profit-and-loss-style figure that may also appear here as "current year earnings" or similar) — these three are commonly mislabelled against each other in real documents, so extract exactly what each line is actually called, never assume.`,
    schemaInstruction: `Respond with EXACTLY this JSON shape:
{
  "asOfDate": {"value": string|null, "pageNumber": number|null},
  "funds": [{"fundName": string, "cashAtBank": number|null, "otherAssets": number|null, "totalLiabilities": number|null, "netAssets": number|null, "pageNumber": number|null}],
  "totalCashAtBank": {"value": number|null, "pageNumber": number|null},
  "totalAssets": {"value": number|null, "pageNumber": number|null},
  "totalLiabilities": {"value": number|null, "pageNumber": number|null},
  "ownersFundsOrEquity": {"value": number|null, "pageNumber": number|null},
  "surplusOrDeficit": {"value": number|null, "pageNumber": number|null}
}`,
  },
};

// --- INCOME_AND_EXPENDITURE_STATEMENT ---

const incomeAndExpenditureSchema = z.object({
  periodStart: wrappedField(z.string()),
  periodEnd: wrappedField(z.string()),
  incomeLines: z.array(rowWithPage({ description: z.string(), amount: z.number().nullable() })),
  expenseLines: z.array(rowWithPage({ description: z.string(), amount: z.number().nullable() })),
  totalIncome: wrappedField(z.number()),
  totalExpenditure: wrappedField(z.number()),
  netSurplusOrDeficit: wrappedField(z.number()),
});

export const incomeAndExpenditureContract: CategoryExtractionContract = {
  category: 'INCOME_AND_EXPENDITURE_STATEMENT',
  aiInterpreter: {
    rawSchema: incomeAndExpenditureSchema,
    promptHints: `${PROMPT_PREAMBLE}\nThis is specifically an Income & Expenditure Statement: it reports income and expense line items OVER A PERIOD (never "as at" one date). Extract every income and expense line exactly as labelled — never net two lines together yourself.`,
    schemaInstruction: `Respond with EXACTLY this JSON shape:
{
  "periodStart": {"value": string|null, "pageNumber": number|null},
  "periodEnd": {"value": string|null, "pageNumber": number|null},
  "incomeLines": [{"description": string, "amount": number|null, "pageNumber": number|null}],
  "expenseLines": [{"description": string, "amount": number|null, "pageNumber": number|null}],
  "totalIncome": {"value": number|null, "pageNumber": number|null},
  "totalExpenditure": {"value": number|null, "pageNumber": number|null},
  "netSurplusOrDeficit": {"value": number|null, "pageNumber": number|null}
}`,
  },
};

// --- FUND_BALANCE_STATEMENT ---

const fundBalanceSchema = z.object({
  asOfDate: wrappedField(z.string()),
  funds: z.array(
    rowWithPage({
      fundName: z.string(),
      openingBalance: z.number().nullable(),
      closingBalance: z.number().nullable(),
    }),
  ),
});

export const fundBalanceStatementContract: CategoryExtractionContract = {
  category: 'FUND_BALANCE_STATEMENT',
  aiInterpreter: {
    rawSchema: fundBalanceSchema,
    promptHints: `${PROMPT_PREAMBLE}\nThis is specifically a Fund Balance Statement: for each fund, extract its opening and closing balance as at the document's own as-of date. Two different Fund Balance Statements for the same scheme reporting different closing balances for the same fund is a genuine discrepancy, not something to reconcile yourself — just extract what each document says.`,
    schemaInstruction: `Respond with EXACTLY this JSON shape:
{
  "asOfDate": {"value": string|null, "pageNumber": number|null},
  "funds": [{"fundName": string, "openingBalance": number|null, "closingBalance": number|null, "pageNumber": number|null}]
}`,
  },
};

// --- CASH_MANAGEMENT_REPORT ---

const cashManagementSchema = z.object({
  asOfDate: wrappedField(z.string()),
  bankAccounts: z.array(
    rowWithPage({ accountName: z.string(), bankName: z.string().nullable(), balance: z.number().nullable() }),
  ),
  totalCash: wrappedField(z.number()),
});

export const cashManagementReportContract: CategoryExtractionContract = {
  category: 'CASH_MANAGEMENT_REPORT',
  aiInterpreter: {
    rawSchema: cashManagementSchema,
    promptHints: `${PROMPT_PREAMBLE}\nThis is specifically a Cash Management Report: it lists the scheme's actual bank accounts and their balances as at the document's own date — extract each account exactly as listed, never assume accounts belong to a particular fund unless the document itself says so.`,
    schemaInstruction: `Respond with EXACTLY this JSON shape:
{
  "asOfDate": {"value": string|null, "pageNumber": number|null},
  "bankAccounts": [{"accountName": string, "bankName": string|null, "balance": number|null, "pageNumber": number|null}],
  "totalCash": {"value": number|null, "pageNumber": number|null}
}`,
  },
};
