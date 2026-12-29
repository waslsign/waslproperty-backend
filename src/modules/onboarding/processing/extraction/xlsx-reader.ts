import { findHeaderRowIndex } from './csv-parser.js';
import * as XLSX from 'xlsx';
import { env } from '../../../../config/env.js';

export class XlsxParseError extends Error {}

async function withTimeout<T>(fn: () => T, ms: number, label: string): Promise<T> {
  return Promise.race([
    Promise.resolve().then(fn),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new XlsxParseError(`${label} timed out after ${ms}ms`)), ms),
    ),
  ]);
}

/**
 * Reads every sheet of an .xlsx workbook into header-keyed row records,
 * same shape as csv-parser.ts's parseCsvAsRecords — a category contract's
 * parseRows function never has to know whether its input came from a CSV
 * or an XLSX file.
 *
 * Security posture (see env.ts's ONBOARDING_XLSX_* doc comment): this
 * package is the official SheetJS CDN build (vendor/xlsx-0.20.3.tgz),
 * chosen over both the stale/unmaintained npm `xlsx` package and exceljs
 * (which currently has ~13 open, unpatched advisories). Neither library
 * has a clean untrusted-input track record, so this reads ONLY cell
 * values (`raw: true` — the cached value already stored in the file,
 * never a formula string, never re-evaluated as one) and enforces its own
 * bounds on top: a wall-clock parse timeout and a post-parse per-sheet row
 * cap, so a maliciously crafted workbook can only make this function fail
 * closed, never hang the extraction job or exhaust process memory
 * silently.
 */
export async function readXlsxAsRecords(
  fileBytes: Buffer,
): Promise<Array<{ sheetName: string; rows: Array<Record<string, string>> }>> {
  const workbook = await withTimeout(
    () => XLSX.read(fileBytes, { type: 'buffer', cellFormula: false, cellHTML: false, cellText: true, cellDates: true }),
    env.ONBOARDING_XLSX_PARSE_TIMEOUT_MS,
    'XLSX parse',
  );

  return workbook.SheetNames.map((sheetName) => {
    const sheet = workbook.Sheets[sheetName];
    if (!sheet) return { sheetName, rows: [] };

    // cellDates + raw together (rather than relying on cellText's `.w`
    // formatted string) means a genuinely date-typed cell comes back as a
    // JS Date here, not the underlying day-count serial number (e.g.
    // 46266) that `raw: true` alone would give — confirmed necessary
    // against a real lease-start/lease-end date cell in a lot roll export.
    const matrix = XLSX.utils.sheet_to_json<(string | number | Date)[]>(sheet, {
      header: 1,
      raw: true,
      defval: '',
    });
    if (matrix.length > env.ONBOARDING_XLSX_MAX_ROWS_PER_SHEET) {
      throw new XlsxParseError(
        `Sheet "${sheetName}" has ${matrix.length} rows, over the ${env.ONBOARDING_XLSX_MAX_ROWS_PER_SHEET} safety cap`,
      );
    }
    if (matrix.length === 0) return { sheetName, rows: [] };

    // SheetJS builds this Date using the cell's LOCAL calendar fields (the
    // date a date-only cell actually names, with no time-of-day/timezone
    // of its own) — formatting with .toISOString() would reinterpret those
    // same fields as UTC and shift the result a day in either direction
    // depending on the host's offset (confirmed: it shifted a real
    // 2026-09-01 lease date to 2026-08-31 on this host's +10/+11 offset).
    // Reading the Date back out via its local getters, not toISOString(),
    // is what keeps the formatted string matching the cell's own date.
    const cellToString = (cell: string | number | Date | undefined): string => {
      if (!(cell instanceof Date)) return String(cell ?? '');
      const year = cell.getFullYear();
      const month = String(cell.getMonth() + 1).padStart(2, '0');
      const day = String(cell.getDate()).padStart(2, '0');
      return `${year}-${month}-${day}`;
    };

    // A title or metadata line above the headings is skipped (see
    // findHeaderRowIndex), the same way the CSV reader does.
    const headerIndex = findHeaderRowIndex(matrix.map((row) => row.map((cell) => cellToString(cell))));
    const header = (matrix[headerIndex] ?? []).map((h) => cellToString(h).trim().toLowerCase());
    const rows = matrix.slice(headerIndex + 1).map((row) => {
      const record: Record<string, string> = {};
      header.forEach((key, index) => {
        record[key] = cellToString(row[index]).trim();
      });
      return record;
    });
    return { sheetName, rows };
  });
}
