import { PDFDocument } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { generateWorkOrderIssuanceDocument } from '../../src/lib/workOrderIssuanceDocument.js';

const baseInput = {
  workOrderReference: 'WO-ABC123',
  jobReference: 'MR-XYZ789',
  issuingOrganisationName: 'Example Strata Management',
  propertyName: 'Harbour View Towers',
  propertyAddress:
    'Level 12, Building C, 1234 Extremely Long Boulevard Name, Some Suburb With A Long Name, New South Wales 2000, Australia',
  contractorName: 'Acme Lift Co',
  governingQuoteDescription: 'Quotation Q-1042 dated 1 Dec 2026 (original)',
  scopeOfWork: 'Replace lift door rollers.',
  amountExclGst: '7272.73',
  gstAmount: '727.27',
  totalAmount: '8000.00',
  currencyCode: 'AUD',
  supportingDocumentNames: [],
  issuanceDate: '2026-12-28',
  issuedByName: 'Pat Manager',
};

describe('generateWorkOrderIssuanceDocument', () => {
  it('produces a valid single-page PDF, wrapping long values and printing approved variations only when present', async () => {
    const plain = await generateWorkOrderIssuanceDocument(baseInput);
    const withVariation = await generateWorkOrderIssuanceDocument({
      ...baseInput,
      approvedVariationsAmount: '2000.00',
      totalAmount: '10000.00',
    });

    for (const { bytes } of [plain, withVariation]) {
      expect(Buffer.from(bytes.slice(0, 5)).toString()).toBe('%PDF-');
      const parsed = await PDFDocument.load(bytes);
      expect(parsed.getPageCount()).toBe(1);
    }
    // The variation line adds content, so the documents differ in size.
    expect(withVariation.bytes.length).toBeGreaterThan(plain.bytes.length);
  });
});

describe('M6 final remediation §20.3 — snapshot ↔ PDF consistency', () => {
  it('renders deterministically from the normalised snapshot: re-rendering the stored JSON reproduces the recorded sha256 and the same text', async () => {
    const { normaliseIssuanceSnapshot, sha256Hex } = await import('../../src/modules/work-orders/issuance-document-storage.js');
    const { extractPdfText } = await import('../helpers/pdfText.js');
    const snapshot = normaliseIssuanceSnapshot({
      ...baseInput,
      siteContactName: 'Jane Doe',
      siteAccessInstructions: 'Use the loading dock.',
      approvedVariationsAmount: '2000.00',
      totalAmount: '10000.00',
    });
    const first = await generateWorkOrderIssuanceDocument(snapshot);
    const recordedSha = sha256Hex(first.bytes);

    // What the database stores and later reads back: JSON.
    const stored = JSON.parse(JSON.stringify(snapshot));
    await new Promise((resolve) => setTimeout(resolve, 1100)); // different wall clock second
    const again = await generateWorkOrderIssuanceDocument(stored);
    expect(sha256Hex(again.bytes)).toBe(recordedSha);

    const text = extractPdfText(first.bytes);
    expect(text).toContain('Use the loading dock.');
    expect(text).toContain('Jane Doe');
    expect(text).toContain('10000.00');
    expect(extractPdfText(again.bytes)).toBe(text);

    // A different snapshot never produces the recorded bytes.
    const other = await generateWorkOrderIssuanceDocument({ ...stored, siteAccessInstructions: 'Ring the bell.' });
    expect(sha256Hex(other.bytes)).not.toBe(recordedSha);
    expect(extractPdfText(other.bytes)).not.toContain('Use the loading dock.');
  });
});
