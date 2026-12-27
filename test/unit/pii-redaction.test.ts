import { describe, expect, it } from 'vitest';
import { findAbnCandidates, isValidAbn, redactSensitiveIdentifiers, redactSensitiveValue } from '../../src/lib/pii-redaction.js';

// 51 824 753 556 passes the ABR check-digit algorithm — used throughout as
// a real, checksum-valid ABN fixture. 12 345 678 901 is checksum-invalid
// (fails mod 89) and used as a negative fixture.
const VALID_ABN = '51824753556';
const INVALID_ABN = '12345678901';

describe('pii-redaction (regression, pre-existing behaviour)', () => {
  it('redacts a labelled TFN', () => {
    const { redacted, found } = redactSensitiveIdentifiers('TFN: 123456782\nOther text');
    expect(found).toContain('TFN');
    expect(redacted).not.toContain('123456782');
  });

  it('redacts a bare checksum-valid ABN with no label', () => {
    const { redacted, found } = redactSensitiveIdentifiers(`Some text ${VALID_ABN} more text`);
    expect(found).toContain('ABN');
    expect(redacted).toContain('[REDACTED-ABN]');
    expect(redacted).not.toContain(VALID_ABN);
  });

  it('does not flag a checksum-invalid 11-digit number as an ABN', () => {
    const { redacted, found } = redactSensitiveIdentifiers(`Reference number ${INVALID_ABN}`);
    expect(found).not.toContain('ABN');
    expect(redacted).toContain(INVALID_ABN);
  });

  it('redacts a labelled BSB/account number split across two lines', () => {
    const { redacted, found } = redactSensitiveIdentifiers('BSB Account Number\n182222 243240074');
    expect(found).toContain('BSB');
    expect(found).toContain('BANK_ACCOUNT_NUMBER');
    expect(redacted).not.toContain('182222');
    expect(redacted).not.toContain('243240074');
  });

  it('redacts a valid credit card number (Luhn)', () => {
    const { redacted, found } = redactSensitiveIdentifiers('Card: 4111111111111111');
    expect(found).toContain('CREDIT_CARD');
    expect(redacted).not.toContain('4111111111111111');
  });

  it('redactSensitiveValue redacts a plain string value and passes through non-strings', () => {
    expect(redactSensitiveValue(`ABN ${VALID_ABN}`)).toContain('[REDACTED-NUMBER]');
    expect(redactSensitiveValue(42)).toBe(42);
    expect(redactSensitiveValue(null)).toBe(null);
  });
});

describe('isValidAbn', () => {
  it('accepts a real checksum-valid ABN', () => {
    expect(isValidAbn(VALID_ABN)).toBe(true);
  });

  it('rejects a checksum-invalid 11-digit number', () => {
    expect(isValidAbn(INVALID_ABN)).toBe(false);
  });

  it('rejects a number that is not 11 digits', () => {
    expect(isValidAbn('123')).toBe(false);
  });
});

describe('findAbnCandidates (M5 quotation-extraction ABN pre-pass)', () => {
  it('does not flag a checksum-valid number with no ABN label nearby', () => {
    const candidates = findAbnCandidates(`Quotation reference ${VALID_ABN}`, 1);
    expect(candidates).toHaveLength(0);
  });

  it('flags a labelled, checksum-valid ABN on the same line, with page/evidence', () => {
    const candidates = findAbnCandidates(`ABN: ${VALID_ABN}`, 3);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({ abn: '51 824 753 556', pageNumber: 3 });
    expect(candidates[0]!.evidence).toContain('ABN');
  });

  it('flags a labelled ABN whose value is on the line after the label', () => {
    const candidates = findAbnCandidates(`Australian Business Number\n${VALID_ABN}`, 1);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.abn).toBe('51 824 753 556');
  });

  it('does not flag a labelled but checksum-invalid number', () => {
    const candidates = findAbnCandidates(`ABN: ${INVALID_ABN}`, 1);
    expect(candidates).toHaveLength(0);
  });

  it('flags multiple distinct labelled candidates on the same page, never picking one', () => {
    const secondAbn = '83914571673'; // also checksum-valid
    expect(isValidAbn(secondAbn)).toBe(true);
    const text = `Contractor ABN: ${VALID_ABN}\nSome unrelated text\nA.B.N ${secondAbn}`;
    const candidates = findAbnCandidates(text, 2);
    expect(candidates).toHaveLength(2);
    expect(candidates.map((c) => c.abn)).toEqual(
      expect.arrayContaining(['51 824 753 556', '83 914 571 673']),
    );
  });

  it('never returns the same candidate twice for one page', () => {
    const text = `ABN: ${VALID_ABN}\nABN: ${VALID_ABN}`;
    const candidates = findAbnCandidates(text, 1);
    expect(candidates).toHaveLength(1);
  });

  it('runs on raw, pre-redaction text — a labelled ABN is still detectable before redactSensitiveIdentifiers would have stripped it', () => {
    const rawText = `ABN ${VALID_ABN}`;
    const candidates = findAbnCandidates(rawText, 1);
    expect(candidates).toHaveLength(1);
    // Confirm redaction, run afterward on the same raw text, would indeed
    // have destroyed the digits — proving the pre-pass ordering matters.
    const { redacted } = redactSensitiveIdentifiers(rawText);
    expect(redacted).not.toContain(VALID_ABN);
  });
});
