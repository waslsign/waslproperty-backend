import { describe, expect, it } from 'vitest';
import { strataRollContract } from '../../src/modules/onboarding/processing/extraction/category-contracts/roll-and-intake-forms.contract.js';

function flatMap(flats: Array<{ fieldPath: string; value: unknown }>): Record<string, unknown> {
  return Object.fromEntries(flats.map((f) => [f.fieldPath, f.value]));
}

describe('strataRollContract.parseCsvRows', () => {
  it('extracts owner and tenant columns per lot, leaving unleased lots with null tenant fields', () => {
    const rows = [
      {
        'lot #': '1',
        'owner name': 'Jane Smith',
        'owner email': 'jane@example.com',
        'owner contact #': '0400 000 000',
        'owner levy address': '1 Example St',
        'occupancy type': 'Owner Occupied',
        'tenant name': '',
        'tenant email': '',
        'lease start date': '',
        'lease end date': '',
      },
      {
        'lot #': '2',
        'owner name': 'John Doe',
        'owner email': 'john@example.com',
        'owner contact #': '0400 111 111',
        'owner levy address': '2 Example St',
        'occupancy type': 'Leased',
        'tenant name': 'Steven Walker',
        'tenant email': 'steven@example.com',
        'lease start date': '2026-09-01',
        'lease end date': '2027-08-31',
      },
    ];

    const flat = flatMap(strataRollContract.parseCsvRows!(rows));
    expect(flat['lots[0].lotNumber']).toBe('1');
    expect(flat['lots[0].ownerName']).toBe('Jane Smith');
    expect(flat['lots[0].occupancyType']).toBe('Owner Occupied');
    expect(flat['lots[0].tenantName']).toBeNull();
    expect(flat['lots[0].leaseStartDate']).toBeNull();

    expect(flat['lots[1].lotNumber']).toBe('2');
    expect(flat['lots[1].tenantName']).toBe('Steven Walker');
    expect(flat['lots[1].tenantContactEmail']).toBe('steven@example.com');
    expect(flat['lots[1].leaseStartDate']).toBe('2026-09-01');
    expect(flat['lots[1].leaseEndDate']).toBe('2027-08-31');
  });

  it('skips a blank trailing row with no lot number, and returns nothing for an empty sheet', () => {
    const rows = [
      { 'lot #': '1', 'owner name': 'Jane Smith' },
      { 'lot #': '', 'owner name': '' },
    ];
    const flat = strataRollContract.parseCsvRows!(rows);
    expect(flat.filter((f) => f.fieldPath.startsWith('lots[1]'))).toHaveLength(0);
    expect(strataRollContract.parseCsvRows!([])).toEqual([]);
  });

  it('never fabricates a tenant for a lot the document names no tenant for, when the roll has tenant columns but this row leaves them blank', () => {
    const rows = [
      {
        'lot #': '1',
        'owner name': 'Jane Smith',
        'occupancy type': 'Owner Occupied',
        'tenant name': '',
        'tenant email': '',
      },
    ];
    const flat = flatMap(strataRollContract.parseCsvRows!(rows));
    expect(flat['lots[0].tenantName']).toBeNull();
    expect(flat['lots[0].tenantContactEmail']).toBeNull();
  });

  it('emits no tenant fields at all when the roll has no tenant columns whatsoever', () => {
    const rows = [{ 'lot #': '1', 'owner name': 'Jane Smith', 'occupancy type': 'Owner Occupied' }];
    const flat = flatMap(strataRollContract.parseCsvRows!(rows));
    expect(flat).not.toHaveProperty('lots[0].tenantName');
    expect(flat).not.toHaveProperty('lots[0].tenantContactEmail');
  });
});

describe('strataRollContract.parseXlsxSheets', () => {
  it('flattens every sheet using the same column matching as parseCsvRows', () => {
    const sheets = [
      {
        sheetName: 'Sheet1',
        rows: [{ 'lot #': '1', 'owner name': 'Jane Smith', 'occupancy type': 'Owner Occupied' }],
      },
    ];
    const flat = flatMap(strataRollContract.parseXlsxSheets!(sheets));
    expect(flat['lots[0].lotNumber']).toBe('1');
    expect(flat['lots[0].ownerName']).toBe('Jane Smith');
  });
});
