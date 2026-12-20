import * as XLSX from 'xlsx';
import { describe, expect, it } from 'vitest';
import { classifyDocument } from '../../src/modules/onboarding/processing/classify-document.js';

const CSV_CONTENT_TYPE = 'text/csv';
const XLSX_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function buildXlsxBuffer(rows: string[][]): Buffer {
  const sheet = XLSX.utils.aoa_to_sheet(rows);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, 'Sheet1');
  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
}

describe('classifyDocument — CSV structural checks', () => {
  it('confidently classifies a lot-entitlement CSV by its header columns', async () => {
    const result = await classifyDocument({
      fileName: 'unrelated-filename.csv',
      contentType: CSV_CONTENT_TYPE,
      fileBytes: Buffer.from('Lot,Unit Entitlement\n1,50\n2,50\n'),
    });
    expect(result.category).toBe('LOT_ENTITLEMENT_SCHEDULE');
    expect(result.confidence).toBe(0.9);
  });

  it('confidently classifies a strata/lot roll CSV by its owner/tenant header columns, even with an unrelated filename', async () => {
    const result = await classifyDocument({
      fileName: 'export_2026_12_19.csv',
      contentType: CSV_CONTENT_TYPE,
      fileBytes: Buffer.from(
        'Lot #,Owner Name,Occupancy Type,Tenant Name\n1,Jane Smith,Owner Occupied,\n2,John Doe,Leased,Steven Walker\n',
      ),
    });
    expect(result.category).toBe('STRATA_ROLL_OR_LOT_ROLL');
    expect(result.confidence).toBe(0.9);
    expect(result.evidence).toContain('owner/tenant roll columns');
  });

  it('prefers LOT_ENTITLEMENT_SCHEDULE when a header has both entitlement and owner/tenant columns', async () => {
    const result = await classifyDocument({
      fileName: 'ambiguous.csv',
      contentType: CSV_CONTENT_TYPE,
      fileBytes: Buffer.from('Lot,Unit Entitlement,Owner Name\n1,50,Jane Smith\n'),
    });
    expect(result.category).toBe('LOT_ENTITLEMENT_SCHEDULE');
  });

  it('falls back to a low-confidence filename-only guess when no recognised header matches', async () => {
    const result = await classifyDocument({
      fileName: 'SP98390_LotRollTemplate.csv',
      contentType: CSV_CONTENT_TYPE,
      fileBytes: Buffer.from('Column A,Column B\nfoo,bar\n'),
    });
    expect(result.category).toBe('STRATA_ROLL_OR_LOT_ROLL');
    expect(result.confidence).toBe(0.4);
  });

  it('gives up entirely when neither headers nor filename match anything', async () => {
    const result = await classifyDocument({
      fileName: 'random-export.csv',
      contentType: CSV_CONTENT_TYPE,
      fileBytes: Buffer.from('Column A,Column B\nfoo,bar\n'),
    });
    expect(result.category).toBe('UNCLASSIFIED');
    expect(result.confidence).toBe(0);
  });
});

describe('classifyDocument — XLSX structural checks', () => {
  it('confidently classifies a lot-entitlement XLSX by its header columns', async () => {
    const result = await classifyDocument({
      fileName: 'unrelated-filename.xlsx',
      contentType: XLSX_CONTENT_TYPE,
      fileBytes: buildXlsxBuffer([
        ['Lot', 'Unit Entitlement'],
        ['1', '50'],
      ]),
    });
    expect(result.category).toBe('LOT_ENTITLEMENT_SCHEDULE');
    expect(result.confidence).toBe(0.9);
  });

  it('confidently classifies a strata/lot roll XLSX by its owner/tenant header columns, even with an unrelated filename', async () => {
    const result = await classifyDocument({
      fileName: 'export_2026_12_19.xlsx',
      contentType: XLSX_CONTENT_TYPE,
      fileBytes: buildXlsxBuffer([
        ['Lot #', 'Owner Name', 'Occupancy Type', 'Tenant Name'],
        ['1', 'Jane Smith', 'Owner Occupied', ''],
        ['2', 'John Doe', 'Leased', 'Steven Walker'],
      ]),
    });
    expect(result.category).toBe('STRATA_ROLL_OR_LOT_ROLL');
    expect(result.confidence).toBe(0.9);
    expect(result.evidence).toContain('owner/tenant roll columns');
  });

  it('falls back to a low-confidence filename-only guess when no recognised header matches', async () => {
    const result = await classifyDocument({
      fileName: 'SP98390_LotRollTemplate_v3.xlsx',
      contentType: XLSX_CONTENT_TYPE,
      fileBytes: buildXlsxBuffer([
        ['Column A', 'Column B'],
        ['foo', 'bar'],
      ]),
    });
    expect(result.category).toBe('STRATA_ROLL_OR_LOT_ROLL');
    expect(result.confidence).toBe(0.4);
  });
});
