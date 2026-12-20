import * as XLSX from 'xlsx';
import { describe, expect, it } from 'vitest';
import { readXlsxAsRecords } from '../../src/modules/onboarding/processing/extraction/xlsx-reader.js';

function buildXlsxBuffer(rows: unknown[][]): Buffer {
  const sheet = XLSX.utils.aoa_to_sheet(rows);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, 'Sheet1');
  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
}

describe('readXlsxAsRecords', () => {
  it('formats a date-typed cell as its own calendar date, not a serial number or a UTC-shifted string', async () => {
    // Regression test: cellDates conversion builds this Date from the
    // cell's own local calendar fields with no time-of-day of its own —
    // reading it back with .toISOString() (UTC) previously shifted it a
    // day depending on the host's timezone offset. new Date(2026, 8, 1)
    // is local September 1 2026 (month is 0-indexed).
    const buffer = buildXlsxBuffer([['Lease Start Date'], [new Date(2026, 8, 1)]]);
    const sheets = await readXlsxAsRecords(buffer);
    expect(sheets[0]?.rows[0]?.['lease start date']).toBe('2026-09-01');
  });

  it('still returns plain text and numeric cells unchanged', async () => {
    const buffer = buildXlsxBuffer([
      ['Lot', 'Rent'],
      ['1', 500],
    ]);
    const sheets = await readXlsxAsRecords(buffer);
    expect(sheets[0]?.rows[0]).toEqual({ lot: '1', rent: '500' });
  });
});
