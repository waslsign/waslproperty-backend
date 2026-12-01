import { z } from 'zod';
import type { CategoryExtractionContract, FlatExtractedValue } from '../extraction.types.js';
import { rowWithPage, wrappedField } from '../extraction.types.js';

const PROMPT_PREAMBLE =
  'This is a strata/property scheme financial document. Extract every row of any table exactly as it appears — do not total, net, or merge rows yourself.';

// --- BANK_STATEMENT_OR_RECONCILIATION (AI only — bank statement exports
// vary too widely in column layout for a safe generic deterministic
// parser within this phase's scope; documented as a known limitation). ---

const bankStatementSchema = z.object({
  accountName: wrappedField(z.string()),
  bankName: wrappedField(z.string()),
  statementPeriodStart: wrappedField(z.string()),
  statementPeriodEnd: wrappedField(z.string()),
  openingBalance: wrappedField(z.number()),
  closingBalance: wrappedField(z.number()),
  transactions: z.array(
    rowWithPage({ date: z.string().nullable(), description: z.string(), amount: z.number().nullable() }),
  ),
});

export const bankStatementContract: CategoryExtractionContract = {
  category: 'BANK_STATEMENT_OR_RECONCILIATION',
  aiInterpreter: {
    rawSchema: bankStatementSchema,
    promptHints: `${PROMPT_PREAMBLE}\nThis is specifically a Bank Statement or Bank Reconciliation for one account — extract the account/bank identity, the statement period, opening/closing balances, and every transaction line.`,
    schemaInstruction: `Respond with EXACTLY this JSON shape:
{
  "accountName": {"value": string|null, "pageNumber": number|null},
  "bankName": {"value": string|null, "pageNumber": number|null},
  "statementPeriodStart": {"value": string|null, "pageNumber": number|null},
  "statementPeriodEnd": {"value": string|null, "pageNumber": number|null},
  "openingBalance": {"value": number|null, "pageNumber": number|null},
  "closingBalance": {"value": number|null, "pageNumber": number|null},
  "transactions": [{"date": string|null, "description": string, "amount": number|null, "pageNumber": number|null}]
}`,
  },
};

// --- TRIAL_BALANCE_OR_GENERAL_LEDGER ---
// Accounting exports for this category are commonly CSV/XLSX (one row per
// account), so this also offers a deterministic parse path alongside the
// AI one for a scanned/PDF export.

function findColumn(headers: string[], pattern: RegExp): string | undefined {
  return headers.find((h) => pattern.test(h));
}

function toNumber(raw: string | undefined): number | null {
  if (!raw) return null;
  const parsed = Number(raw.replace(/[,$]/g, ''));
  return Number.isFinite(parsed) ? parsed : null;
}

function rowsToFlatValues(rows: Array<Record<string, string>>): FlatExtractedValue[] {
  if (rows.length === 0) return [];
  const headers = Object.keys(rows[0]!);
  const accountColumn = findColumn(headers, /account/);
  const debitColumn = findColumn(headers, /debit/);
  const creditColumn = findColumn(headers, /credit/);
  const balanceColumn = findColumn(headers, /balance/);

  const out: FlatExtractedValue[] = [];
  rows.forEach((row, index) => {
    if (accountColumn) {
      out.push({ fieldPath: `accounts[${index}].accountName`, value: row[accountColumn], pageNumber: null });
    }
    if (debitColumn) {
      out.push({ fieldPath: `accounts[${index}].debit`, value: toNumber(row[debitColumn]), pageNumber: null });
    }
    if (creditColumn) {
      out.push({ fieldPath: `accounts[${index}].credit`, value: toNumber(row[creditColumn]), pageNumber: null });
    }
    if (balanceColumn) {
      out.push({ fieldPath: `accounts[${index}].balance`, value: toNumber(row[balanceColumn]), pageNumber: null });
    }
  });
  return out;
}

const trialBalanceSchema = z.object({
  asOfDate: wrappedField(z.string()),
  accounts: z.array(
    rowWithPage({
      accountCode: z.string().nullable(),
      accountName: z.string(),
      debit: z.number().nullable(),
      credit: z.number().nullable(),
      balance: z.number().nullable(),
    }),
  ),
  totalDebits: wrappedField(z.number()),
  totalCredits: wrappedField(z.number()),
});

export const trialBalanceContract: CategoryExtractionContract = {
  category: 'TRIAL_BALANCE_OR_GENERAL_LEDGER',
  parseCsvRows: rowsToFlatValues,
  parseXlsxSheets: (sheets) => sheets.flatMap((sheet) => rowsToFlatValues(sheet.rows)),
  aiInterpreter: {
    rawSchema: trialBalanceSchema,
    promptHints: `${PROMPT_PREAMBLE}\nThis is specifically a Trial Balance or General Ledger export: one row per account with its debit/credit/balance. Extract every account row exactly as it appears.`,
    schemaInstruction: `Respond with EXACTLY this JSON shape:
{
  "asOfDate": {"value": string|null, "pageNumber": number|null},
  "accounts": [{"accountCode": string|null, "accountName": string, "debit": number|null, "credit": number|null, "balance": number|null, "pageNumber": number|null}],
  "totalDebits": {"value": number|null, "pageNumber": number|null},
  "totalCredits": {"value": number|null, "pageNumber": number|null}
}`,
  },
};
