import type { CategoryExtractionContract, FlatExtractedValue } from '../extraction.types.js';

/** Finds the first header key matching a pattern — same loose matching
 * classify-document.ts's own CSV-structural classifier already uses
 * (`/\b(lot|unit)\b/`, `/entitlement/`), so a contract and the classifier
 * that routed the document here agree on what "looks like" a lot/
 * entitlement column, without hardcoding one exact header spelling. */
function findColumn(headers: string[], pattern: RegExp): string | undefined {
  return headers.find((h) => pattern.test(h));
}

function rowsToFlatValues(rows: Array<Record<string, string>>): FlatExtractedValue[] {
  if (rows.length === 0) return [];
  const headers = Object.keys(rows[0]!);
  const lotColumn = findColumn(headers, /\b(lot|unit)\b/);
  const entitlementColumn = findColumn(headers, /entitlement/);

  const out: FlatExtractedValue[] = [];
  rows.forEach((row, index) => {
    if (lotColumn) {
      out.push({ fieldPath: `lots[${index}].lotNumber`, value: row[lotColumn], pageNumber: null });
    }
    if (entitlementColumn) {
      const raw = row[entitlementColumn];
      const parsed = Number(raw);
      out.push({
        fieldPath: `lots[${index}].unitEntitlement`,
        value: Number.isFinite(parsed) ? parsed : raw,
        pageNumber: null,
      });
    }
  });
  return out;
}

export const lotEntitlementScheduleContract: CategoryExtractionContract = {
  category: 'LOT_ENTITLEMENT_SCHEDULE',
  parseCsvRows: rowsToFlatValues,
  parseXlsxSheets: (sheets) => sheets.flatMap((sheet) => rowsToFlatValues(sheet.rows)),
};
