import * as XLSX from 'xlsx';
import { describe, expect, it } from 'vitest';
import { classifyDocument } from '../../src/modules/onboarding/processing/classify-document.js';
import { findHeaderRowIndex, parseCsvAsRecords } from '../../src/modules/onboarding/processing/extraction/csv-parser.js';
import { readXlsxAsRecords } from '../../src/modules/onboarding/processing/extraction/xlsx-reader.js';
import { strataRollContract } from '../../src/modules/onboarding/processing/extraction/category-contracts/roll-and-intake-forms.contract.js';

/**
 * Exports often carry a title line above the column headings (a lot roll
 * template exported as "<plan>_LotRollTemplate" on line 1, headings on line
 * 2). The classifier and both readers must find the real header row, not
 * read the title as the column names. Before this, such a roll was
 * classified by filename only (low confidence, so the user had to
 * reclassify it), and even after reclassifying, it parsed to zero lots.
 */
const TITLED_ROLL = [
  'SP12345_LotRollTemplate (1)',
  'Lot #,Apartment #,Owner Name,Occupancy Type,Owner Email,Owner Levy Address,Tenant Name,Tenant Contact Details,Lease Start Date,Lease End Date,Tenant Email',
  '1,1,Jane Smith,Owner Occupied,jane@example.com,"1/49 Example Road,',
  'SUBURB VIC 3000",,,,,',
  '2,2,Ning Li & Dong Lee,Leased,ning@example.com,"32 Sample Road, SUBURB VIC 3000",Steven Walker,0412 345 678,1/9/26,31/8/27,tenant@example.com',
  '',
].join('\n');

function xlsx(rows: string[][]): Buffer {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), 'Sheet1');
  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
}

describe('header row detection', () => {
  it('skips a single-cell title line above the headings', () => {
    expect(findHeaderRowIndex([['SP12345_LotRollTemplate'], ['Lot #', 'Owner Name', 'Occupancy Type']])).toBe(1);
  });

  it('keeps row 0 when the file starts with its headings', () => {
    expect(findHeaderRowIndex([['Lot', 'Unit Entitlement', 'Owner'], ['1', '50', 'A']])).toBe(0);
  });

  it('falls back to row 0 when no row is wide enough', () => {
    expect(findHeaderRowIndex([['a'], ['b']])).toBe(0);
  });

  it('never takes a later data row that mentions a lot for the header', () => {
    expect(
      findHeaderRowIndex([
        ['Date', 'Description', 'Amount'],
        ['1/12/26', 'Lot 5 levy payment', '500.00'],
      ]),
    ).toBe(0);
  });
});

describe('a lot roll with a title line', () => {
  it('is classified confidently from its real headings (CSV)', async () => {
    const result = await classifyDocument({ fileName: 'export.csv', contentType: 'text/csv', fileBytes: Buffer.from(TITLED_ROLL) });
    expect(result.category).toBe('STRATA_ROLL_OR_LOT_ROLL');
    expect(result.confidence).toBe(0.9);
  });

  it('parses every lot, including quoted multi-line addresses (CSV)', () => {
    const flat = strataRollContract.parseCsvRows!(parseCsvAsRecords(TITLED_ROLL));
    const value = (path: string) => flat.find((f) => f.fieldPath === path)?.value;
    expect(flat.filter((f) => f.fieldPath.endsWith('.lotNumber'))).toHaveLength(2);
    expect(value('lots[0].mailingAddress')).toBe('1/49 Example Road,\nSUBURB VIC 3000');
    expect(value('lots[1].ownerName')).toBe('Ning Li & Dong Lee');
    expect(value('lots[1].tenantName')).toBe('Steven Walker');
    expect(value('lots[1].tenantContactEmail')).toBe('tenant@example.com');
    expect(value('lots[1].leaseEndDate')).toBe('31/8/27');
  });

  it('ignores a UTF-8 byte order mark from a spreadsheet export', () => {
    const rows = parseCsvAsRecords(`\uFEFFLot,Owner Name,Occupancy Type\n7,A Owner,Leased\n`);
    expect(rows[0]).toEqual({ lot: '7', 'owner name': 'A Owner', 'occupancy type': 'Leased' });
  });

  it('is classified and read the same way from an Excel workbook', async () => {
    const buffer = xlsx([
      ['SP12345_LotRollTemplate'],
      ['Lot #', 'Owner Name', 'Occupancy Type', 'Tenant Name'],
      ['1', 'Jane Smith', 'Owner Occupied', ''],
      ['2', 'John Doe', 'Leased', 'Steven Walker'],
    ]);
    const result = await classifyDocument({
      fileName: 'export.xlsx',
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      fileBytes: buffer,
    });
    expect(result.category).toBe('STRATA_ROLL_OR_LOT_ROLL');
    const sheets = await readXlsxAsRecords(buffer);
    expect(sheets[0]?.rows).toHaveLength(2);
    expect(sheets[0]?.rows[1]?.['tenant name']).toBe('Steven Walker');
  });
});
