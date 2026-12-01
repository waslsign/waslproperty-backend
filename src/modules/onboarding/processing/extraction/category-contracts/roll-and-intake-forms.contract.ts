import { z } from 'zod';
import type { CategoryExtractionContract } from '../extraction.types.js';
import { rowWithPage, wrappedField } from '../extraction.types.js';

const PROMPT_PREAMBLE =
  'This is a strata/property scheme document. Extract every row of any table exactly as it appears — do not merge or invent rows.';

// --- STRATA_ROLL_OR_LOT_ROLL ---

const strataRollSchema = z.object({
  lots: z.array(
    rowWithPage({
      lotNumber: z.string(),
      ownerName: z.string().nullable(),
      contactEmail: z.string().nullable(),
      contactPhone: z.string().nullable(),
      mailingAddress: z.string().nullable(),
    }),
  ),
});

export const strataRollContract: CategoryExtractionContract = {
  category: 'STRATA_ROLL_OR_LOT_ROLL',
  aiInterpreter: {
    rawSchema: strataRollSchema,
    promptHints: `${PROMPT_PREAMBLE}\nThis is specifically a Strata Roll or Lot Roll: one row per lot, naming its owner(s) and their contact details. A lot with more than one owner may appear as one row with a combined name, or as multiple rows — extract exactly what the document shows, never split or combine owners yourself.`,
    schemaInstruction: `Respond with EXACTLY this JSON shape:
{
  "lots": [{"lotNumber": string, "ownerName": string|null, "contactEmail": string|null, "contactPhone": string|null, "mailingAddress": string|null, "pageNumber": number|null}]
}`,
  },
};

// --- NON_FINANCIAL_INTAKE_FORM / FINANCIAL_INTAKE_FORM ---
// These are WaslProp/management-agent intake forms, not standardised
// third-party reports, so their exact fields vary more per customer. A
// handful of commonly-present fields are modelled explicitly (for
// validation/UI to key off), plus an open-ended formFields capture for
// anything else on the form — never invented, never assumed from one
// customer's specific layout.

const intakeFormSchema = z.object({
  schemeName: wrappedField(z.string()),
  address: wrappedField(z.string()),
  previousManagingAgent: wrappedField(z.string()),
  numberOfLots: wrappedField(z.number()),
  currentCashAtBank: wrappedField(z.number()),
  formFields: z.array(rowWithPage({ label: z.string(), value: z.string().nullable() })),
});

export const nonFinancialIntakeFormContract: CategoryExtractionContract = {
  category: 'NON_FINANCIAL_INTAKE_FORM',
  aiInterpreter: {
    rawSchema: intakeFormSchema,
    promptHints: `${PROMPT_PREAMBLE}\nThis is specifically a Non-Financial Intake Form (scheme/building setup details, managing company details) — populate the named fields where present, and put every OTHER labelled field on the form into formFields as {label, value} so nothing on the form is lost just because it isn't one of the named fields.`,
    schemaInstruction: `Respond with EXACTLY this JSON shape:
{
  "schemeName": {"value": string|null, "pageNumber": number|null},
  "address": {"value": string|null, "pageNumber": number|null},
  "previousManagingAgent": {"value": string|null, "pageNumber": number|null},
  "numberOfLots": {"value": number|null, "pageNumber": number|null},
  "currentCashAtBank": {"value": null, "pageNumber": null},
  "formFields": [{"label": string, "value": string|null, "pageNumber": number|null}]
}`,
    // The open-ended formFields catch-all can genuinely need more than
    // the M15-shared default — see extraction.types.ts's own doc comment
    // on maxOutputTokens for the real failure this was raised to fix.
    maxOutputTokens: 6000,
  },
};

export const financialIntakeFormContract: CategoryExtractionContract = {
  category: 'FINANCIAL_INTAKE_FORM',
  aiInterpreter: {
    rawSchema: intakeFormSchema,
    promptHints: `${PROMPT_PREAMBLE}\nThis is specifically a Financial Intake Form ("submitting financials for setup") — populate currentCashAtBank and any other named field where present, and put every OTHER labelled field on the form into formFields as {label, value}.`,
    schemaInstruction: `Respond with EXACTLY this JSON shape:
{
  "schemeName": {"value": null, "pageNumber": null},
  "address": {"value": null, "pageNumber": null},
  "previousManagingAgent": {"value": null, "pageNumber": null},
  "numberOfLots": {"value": null, "pageNumber": null},
  "currentCashAtBank": {"value": number|null, "pageNumber": number|null},
  "formFields": [{"label": string, "value": string|null, "pageNumber": number|null}]
}`,
    maxOutputTokens: 6000,
  },
};
