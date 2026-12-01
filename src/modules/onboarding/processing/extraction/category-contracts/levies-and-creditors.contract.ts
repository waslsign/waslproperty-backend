import { z } from 'zod';
import type { CategoryExtractionContract } from '../extraction.types.js';
import { rowWithPage, wrappedField } from '../extraction.types.js';

const PROMPT_PREAMBLE =
  'This is a strata/property scheme financial document. Extract every row of any table exactly as it appears — do not total, net, or merge rows yourself.';

// --- APPROVED_BUDGET_OR_LEVY_SCHEDULE ---

const budgetAndLevyScheduleSchema = z.object({
  financialYearStart: wrappedField(z.string()),
  financialYearEnd: wrappedField(z.string()),
  budgetLines: z.array(
    rowWithPage({ fundName: z.string().nullable(), category: z.string(), plannedAmount: z.number().nullable() }),
  ),
  totalBudget: wrappedField(z.number()),
  levyInstallments: z.array(
    rowWithPage({ dueDate: z.string().nullable(), amount: z.number().nullable(), fundName: z.string().nullable() }),
  ),
});

export const budgetAndLevyScheduleContract: CategoryExtractionContract = {
  category: 'APPROVED_BUDGET_OR_LEVY_SCHEDULE',
  aiInterpreter: {
    rawSchema: budgetAndLevyScheduleSchema,
    promptHints: `${PROMPT_PREAMBLE}\nThis is specifically an approved Budget and/or Levy Schedule: budget line items (by fund/category/planned amount) and the resulting levy instalments (due date + amount) owners are charged. A document may contain one or both — leave an array empty, never invented, if its section isn't present.`,
    schemaInstruction: `Respond with EXACTLY this JSON shape:
{
  "financialYearStart": {"value": string|null, "pageNumber": number|null},
  "financialYearEnd": {"value": string|null, "pageNumber": number|null},
  "budgetLines": [{"fundName": string|null, "category": string, "plannedAmount": number|null, "pageNumber": number|null}],
  "totalBudget": {"value": number|null, "pageNumber": number|null},
  "levyInstallments": [{"dueDate": string|null, "amount": number|null, "fundName": string|null, "pageNumber": number|null}]
}`,
  },
};

// --- LEVY_AND_ARREARS_REPORT ---

const levyAndArrearsSchema = z.object({
  asOfDate: wrappedField(z.string()),
  lotCharges: z.array(
    rowWithPage({
      lotNumber: z.string(),
      principalOutstanding: z.number().nullable(),
      interestOutstanding: z.number().nullable(),
      totalOutstanding: z.number().nullable(),
    }),
  ),
  totalArrears: wrappedField(z.number()),
});

export const levyAndArrearsContract: CategoryExtractionContract = {
  category: 'LEVY_AND_ARREARS_REPORT',
  aiInterpreter: {
    rawSchema: levyAndArrearsSchema,
    promptHints: `${PROMPT_PREAMBLE}\nThis is specifically a Levy & Arrears (Position) Report: per-lot outstanding levy amounts as at the document's own date. Principal and interest are DIFFERENT figures — extract each separately wherever the document distinguishes them; if a document reports only one combined figure, put it in totalOutstanding and leave principalOutstanding/interestOutstanding null rather than guessing a split.`,
    schemaInstruction: `Respond with EXACTLY this JSON shape:
{
  "asOfDate": {"value": string|null, "pageNumber": number|null},
  "lotCharges": [{"lotNumber": string, "principalOutstanding": number|null, "interestOutstanding": number|null, "totalOutstanding": number|null, "pageNumber": number|null}],
  "totalArrears": {"value": number|null, "pageNumber": number|null}
}`,
  },
};

// --- CREDITORS_AND_AGED_PAYABLES ---

const creditorsSchema = z.object({
  asOfDate: wrappedField(z.string()),
  creditors: z.array(
    rowWithPage({
      creditorName: z.string(),
      invoiceReference: z.string().nullable(),
      amount: z.number().nullable(),
      agingBucket: z.string().nullable(),
    }),
  ),
  totalPayable: wrappedField(z.number()),
});

export const creditorsContract: CategoryExtractionContract = {
  category: 'CREDITORS_AND_AGED_PAYABLES',
  aiInterpreter: {
    rawSchema: creditorsSchema,
    promptHints: `${PROMPT_PREAMBLE}\nThis is specifically a Creditors / Aged Payables report: amounts the scheme owes to suppliers/contractors, as at the document's own date, typically grouped into aging buckets (e.g. "Current", "30 days", "60 days"). Extract agingBucket exactly as labelled — never invent a bucket the document doesn't show.`,
    schemaInstruction: `Respond with EXACTLY this JSON shape:
{
  "asOfDate": {"value": string|null, "pageNumber": number|null},
  "creditors": [{"creditorName": string, "invoiceReference": string|null, "amount": number|null, "agingBucket": string|null, "pageNumber": number|null}],
  "totalPayable": {"value": number|null, "pageNumber": number|null}
}`,
  },
};
