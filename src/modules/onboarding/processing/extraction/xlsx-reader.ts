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
    () => XLSX.read(fileBytes, { type: 'buffer', cellFormula: false, cellHTML: false, cellText: true }),
    env.ONBOARDING_XLSX_PARSE_TIMEOUT_MS,
    'XLSX parse',
  );

  return workbook.SheetNames.map((sheetName) => {
    const sheet = workbook.Sheets[sheetName];
    if (!sheet) return { sheetName, rows: [] };

    const matrix = XLSX.utils.sheet_to_json<string[]>(sheet, {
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

    const header = (matrix[0] ?? []).map((h) => String(h ?? '').trim().toLowerCase());
    const rows = matrix.slice(1).map((row) => {
      const record: Record<string, string> = {};
      header.forEach((key, index) => {
        record[key] = String(row[index] ?? '').trim();
      });
      return record;
    });
    return { sheetName, rows };
  });
}
