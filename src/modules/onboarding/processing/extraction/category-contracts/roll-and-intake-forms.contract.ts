import { z } from 'zod';
import type { CategoryExtractionContract, FlatExtractedValue } from '../extraction.types.js';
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
      // A roll frequently also carries occupancy/tenancy columns (who
      // actually lives there, not just who owns it) — captured alongside
      // the owner fields above, from the same row, never inferred when
      // the document has no such column.
      occupancyType: z.string().nullable(),
      tenantName: z.string().nullable(),
      tenantContactEmail: z.string().nullable(),
      tenantContactPhone: z.string().nullable(),
      leaseStartDate: z.string().nullable(),
      leaseEndDate: z.string().nullable(),
    }),
  ),
});

/** Finds the first header matching a pattern — same loose matching
 * classify-document.ts's own structural classifier uses, so a contract and
 * the classifier that routed the document here agree on what "looks like"
 * a given column, without hardcoding one exact header spelling (never
 * SP98390-specific, see this file's own category-contracts convention). */
function findColumn(headers: string[], pattern: RegExp): string | undefined {
  return headers.find((h) => pattern.test(h));
}

function emptyToNull(value: string | undefined): string | null {
  const trimmed = (value ?? '').trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** A roll's owner/tenant columns have no fixed spelling across source
 * systems, so each is matched loosely (e.g. any "owner...email" column,
 * not literally "Owner Email") — same approach as
 * lot-entitlement-schedule.contract.ts's own findColumn. Rows with no
 * usable lot number at all (a blank trailing CSV/XLSX line) are skipped
 * rather than emitted with a null lotNumber. */
function strataRollRowsToFlatValues(rows: Array<Record<string, string>>): FlatExtractedValue[] {
  if (rows.length === 0) return [];
  const headers = Object.keys(rows[0]!);
  const lotColumn = findColumn(headers, /\b(lot|unit)\b/);
  if (!lotColumn) return [];

  const columns: Record<string, string | undefined> = {
    ownerName: findColumn(headers, /owner.*name/),
    contactEmail: findColumn(headers, /owner.*email/),
    contactPhone: findColumn(headers, /owner.*(contact|phone|mobile)/),
    mailingAddress: findColumn(headers, /owner.*address/),
    occupancyType: findColumn(headers, /occupancy\s*type/),
    tenantName: findColumn(headers, /tenant.*name/),
    tenantContactEmail: findColumn(headers, /tenant.*email/),
    tenantContactPhone: findColumn(headers, /tenant.*(contact|phone|mobile)/),
    leaseStartDate: findColumn(headers, /lease.*start/),
    leaseEndDate: findColumn(headers, /lease.*end/),
  };

  const out: FlatExtractedValue[] = [];
  let lotIndex = 0;
  rows.forEach((row) => {
    const lotNumber = emptyToNull(row[lotColumn]);
    if (!lotNumber) return;
    const index = lotIndex++;
    out.push({ fieldPath: `lots[${index}].lotNumber`, value: lotNumber, pageNumber: null });
    for (const [field, column] of Object.entries(columns)) {
      if (!column) continue;
      out.push({ fieldPath: `lots[${index}].${field}`, value: emptyToNull(row[column]), pageNumber: null });
    }
  });
  return out;
}

export const strataRollContract: CategoryExtractionContract = {
  category: 'STRATA_ROLL_OR_LOT_ROLL',
  parseCsvRows: strataRollRowsToFlatValues,
  parseXlsxSheets: (sheets) => sheets.flatMap((sheet) => strataRollRowsToFlatValues(sheet.rows)),
  aiInterpreter: {
    rawSchema: strataRollSchema,
    promptHints: `${PROMPT_PREAMBLE}\nThis is specifically a Strata Roll or Lot Roll: one row per lot, naming its owner(s) and their contact details. A lot with more than one owner may appear as one row with a combined name, or as multiple rows — extract exactly what the document shows, never split or combine owners yourself. Some rolls also carry an occupancy/tenancy section (an "Occupancy Type"/"Status" column such as Owner Occupied/Leased/Vacant, plus a tenant's name, contact details, and lease dates) — capture these on the same row as that lot's owner when present, and leave them null when the document has no such column; never invent a tenant for a lot the document doesn't name one for.`,
    schemaInstruction: `Respond with EXACTLY this JSON shape:
{
  "lots": [{"lotNumber": string, "ownerName": string|null, "contactEmail": string|null, "contactPhone": string|null, "mailingAddress": string|null, "occupancyType": string|null, "tenantName": string|null, "tenantContactEmail": string|null, "tenantContactPhone": string|null, "leaseStartDate": string|null, "leaseEndDate": string|null, "pageNumber": number|null}]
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
    promptHints: `${PROMPT_PREAMBLE}\nThis is specifically a Financial Intake Form ("submitting financials for setup") — populate currentCashAtBank and previousManagingAgent where present (its "Company Name" / "this is the company you work for" field under Company & Building Details is exactly this — the managing agent submitting the scheme's financials for migration, not the building's own name), and put every OTHER labelled field on the form into formFields as {label, value}.`,
    schemaInstruction: `Respond with EXACTLY this JSON shape:
{
  "schemeName": {"value": null, "pageNumber": null},
  "address": {"value": null, "pageNumber": null},
  "previousManagingAgent": {"value": string|null, "pageNumber": number|null},
  "numberOfLots": {"value": null, "pageNumber": null},
  "currentCashAtBank": {"value": number|null, "pageNumber": number|null},
  "formFields": [{"label": string, "value": string|null, "pageNumber": number|null}]
}`,
    maxOutputTokens: 6000,
  },
};
