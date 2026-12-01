import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ExtractedField,
  StrataPlanExtraction,
} from '../../src/modules/property-documents/nsw-strata-plan/extraction.types.js';

const { chatMock, getVisionProviderMock, isVisionPlatformAvailableMock, renderPageToPngMock } =
  vi.hoisted(() => ({
    chatMock: vi.fn(),
    getVisionProviderMock: vi.fn(),
    isVisionPlatformAvailableMock: vi.fn(),
    renderPageToPngMock: vi.fn(() => Buffer.from('fake-png-bytes')),
  }));

vi.mock('../../src/modules/ai/providers/vision-provider-factory.js', () => ({
  getVisionProvider: getVisionProviderMock,
  isVisionPlatformAvailable: isVisionPlatformAvailableMock,
}));

vi.mock('../../src/modules/property-documents/providers/pdf-page-renderer.js', () => ({
  renderPageToPng: renderPageToPngMock,
}));

vi.mock('mupdf', () => ({
  Document: {
    openDocument: vi.fn(() => ({
      countPages: () => 4,
      loadPage: (index: number) => ({ index }),
    })),
  },
}));

const { runVisionFallbackIfNeeded } =
  await import('../../src/modules/property-documents/nsw-strata-plan/vision-fallback.js');

function field<T>(
  value: T | null,
  confidence: 'HIGH' | 'REVIEW' | 'LOW' = 'HIGH',
  pageNumber: number | null = 1,
): ExtractedField<T> {
  return {
    value,
    confidenceScore: confidence === 'HIGH' ? 0.9 : confidence === 'REVIEW' ? 0.6 : 0.2,
    confidence,
    source: {
      pageNumber,
      sourceType: pageNumber === null ? 'AI_INTERPRETATION' : 'OCR',
      evidence: 'test',
    },
  };
}

function lot(lotNumber: string, uoe: number, confidence: 'HIGH' | 'REVIEW' | 'LOW' = 'REVIEW') {
  return { lotNumber: field(lotNumber, confidence), unitsOfEntitlement: field(uoe, confidence) };
}

function baseExtraction(overrides: Partial<StrataPlanExtraction> = {}): StrataPlanExtraction {
  return {
    documentType: 'NSW_STRATA_PLAN',
    jurisdiction: { country: 'Australia', state: 'New South Wales' },
    plan: {
      planNumber: field('SP64555'),
      schemeName: field<string>(null, 'LOW', null),
      locality: field('Merewether'),
      lga: field('Newcastle'),
      county: field('Northumberland'),
      address: field('87 Frederick Street, Merewether NSW 2291'),
      sourceLot: field('1'),
      sourceDepositedPlan: field('DP 1003505'),
      registrationDate: field('19-12-2000'),
    },
    entitlementSchedule: {
      lots: [],
      declaredTotal: field(1000, 'REVIEW'),
      calculatedTotal: 0,
      reconciliationStatus: 'INCOMPLETE',
    },
    physicalStructure: { detectedLotParts: [], detectedCommonPropertyReferences: [], notes: [] },
    issues: [{ severity: 'BLOCKING', code: 'NO_LOTS', message: 'No lots were identified.' }],
    visionAssist: {
      attempted: false,
      triggeredBy: [],
      provider: null,
      model: null,
      pagesUsed: [],
      outcome: 'NOT_TRIGGERED',
      error: null,
    },
    ...overrides,
  };
}

function visionContent(body: Record<string, unknown>) {
  return { content: JSON.stringify(body), finishReason: 'stop' };
}

// Benign text for every page the mocked mupdf.Document (countPages: 4)
// exposes — used by every call below as the "original OCR/native pages"
// the sensitive-content screen checks before withholding a page from
// vision. None of these should ever trip the detector; a dedicated test
// (below) covers the withholding behaviour itself with deliberately
// sensitive text on one page.
const BENIGN_PAGES: import('../../src/modules/property-documents/extraction-provider.interface.js').ExtractedPage[] =
  [1, 2, 3, 4].map((pageNumber) => ({
    pageNumber,
    text: `Strata Plan Administration Sheet — page ${pageNumber}`,
    confidence: 1,
    method: 'OCR',
  }));

describe('runVisionFallbackIfNeeded', () => {
  beforeEach(() => {
    chatMock.mockReset();
    getVisionProviderMock.mockReset();
    isVisionPlatformAvailableMock.mockReset();
    renderPageToPngMock.mockClear();
    getVisionProviderMock.mockReturnValue({
      name: 'deepseek',
      model: 'deepseek-flash',
      chat: chatMock,
    });
  });

  it('never calls vision when nothing is triggered (clean, fully reconciled OCR extraction)', async () => {
    isVisionPlatformAvailableMock.mockReturnValue(true);
    const clean = baseExtraction({
      entitlementSchedule: {
        lots: [lot('1', 500, 'HIGH'), lot('2', 500, 'HIGH')],
        declaredTotal: field(1000, 'HIGH'),
        calculatedTotal: 1000,
        reconciliationStatus: 'RECONCILED',
      },
      issues: [],
    });

    const result = await runVisionFallbackIfNeeded({
      pdfBytes: Buffer.from('%PDF'),
      extraction: clean,
      ocrRotationDeg: 0,
      pages: BENIGN_PAGES,
    });

    expect(chatMock).not.toHaveBeenCalled();
    expect(result.visionAssist.attempted).toBe(false);
    expect(result.visionAssist.outcome).toBe('NOT_TRIGGERED');
    expect(result.extraction).toBe(clean);
  });

  it('is never called when vision is disabled/not configured, even with a critical gap', async () => {
    isVisionPlatformAvailableMock.mockReturnValue(false);
    const degraded = baseExtraction();

    const result = await runVisionFallbackIfNeeded({
      pdfBytes: Buffer.from('%PDF'),
      extraction: degraded,
      ocrRotationDeg: 0,
      pages: BENIGN_PAGES,
    });

    expect(getVisionProviderMock).not.toHaveBeenCalled();
    expect(chatMock).not.toHaveBeenCalled();
    expect(result.visionAssist.attempted).toBe(false);
    expect(result.visionAssist.outcome).toBe('DISABLED');
    expect(result.visionAssist.triggeredBy).toContain('NO_LOTS_EXTRACTED');
    expect(result.extraction).toBe(degraded);
  });

  it('recovers all 7 lots via vision when OCR found none, reconciling exactly — capped at REVIEW, never HIGH, on vision alone', async () => {
    isVisionPlatformAvailableMock.mockReturnValue(true);
    chatMock.mockResolvedValueOnce(
      visionContent({
        lots: [
          { lotNumber: '1', entitlementValue: 144 },
          { lotNumber: '2', entitlementValue: 136 },
          { lotNumber: '3', entitlementValue: 154 },
          { lotNumber: '4', entitlementValue: 154 },
          { lotNumber: '5', entitlementValue: 245 },
          { lotNumber: '6', entitlementValue: 103 },
          { lotNumber: '7', entitlementValue: 64 },
        ],
        declaredTotalUoe: 1000,
        planNumber: null,
        address: null,
      }),
    );

    const result = await runVisionFallbackIfNeeded({
      pdfBytes: Buffer.from('%PDF'),
      extraction: baseExtraction(),
      ocrRotationDeg: 270,
      pages: BENIGN_PAGES,
    });

    expect(chatMock).toHaveBeenCalledTimes(1);
    expect(result.visionAssist.outcome).toBe('SUCCEEDED');
    expect(result.visionAssist.provider).toBe('deepseek');
    expect(result.visionAssist.model).toBe('deepseek-flash');
    expect(result.extraction.entitlementSchedule.lots).toHaveLength(7);
    expect(result.extraction.entitlementSchedule.calculatedTotal).toBe(1000);
    expect(result.extraction.entitlementSchedule.reconciliationStatus).toBe('RECONCILED');
    for (const l of result.extraction.entitlementSchedule.lots) {
      expect(l.unitsOfEntitlement.source.sourceType).toBe('VISION');
      expect(l.unitsOfEntitlement.confidence).not.toBe('HIGH'); // never promoted to HIGH on vision's own say-so, even when reconciled
    }
    expect(result.extraction.issues.some((i) => i.code === 'NO_LOTS')).toBe(false);
    expect(result.extraction.issues.some((i) => i.code === 'VISION_ASSISTED_EXTRACTION')).toBe(
      true,
    );
  });

  it('leaves the NO_LOTS issue in place (manual entry fallback) when vision also cannot read the schedule', async () => {
    isVisionPlatformAvailableMock.mockReturnValue(true);
    chatMock.mockResolvedValueOnce(
      visionContent({ lots: [], declaredTotalUoe: null, planNumber: null, address: null }),
    );

    const result = await runVisionFallbackIfNeeded({
      pdfBytes: Buffer.from('%PDF'),
      extraction: baseExtraction(),
      ocrRotationDeg: 0,
      pages: BENIGN_PAGES,
    });

    expect(result.visionAssist.outcome).toBe('SUCCEEDED'); // vision ran and returned validly-shaped (if empty) output
    expect(result.extraction.entitlementSchedule.lots).toHaveLength(0);
    expect(result.extraction.issues.some((i) => i.code === 'NO_LOTS')).toBe(true); // nothing fabricated
  });

  it('flags OCR/vision disagreement instead of silently picking a value', async () => {
    isVisionPlatformAvailableMock.mockReturnValue(true);
    const withOcrLot = baseExtraction({
      entitlementSchedule: {
        lots: [lot('1', 200, 'REVIEW')],
        declaredTotal: field(1000, 'REVIEW'),
        calculatedTotal: 200,
        reconciliationStatus: 'MISMATCH',
      },
    });
    chatMock.mockResolvedValueOnce(
      visionContent({
        lots: [{ lotNumber: '1', entitlementValue: 220 }],
        declaredTotalUoe: 1000,
        planNumber: null,
        address: null,
      }),
    );

    const result = await runVisionFallbackIfNeeded({
      pdfBytes: Buffer.from('%PDF'),
      extraction: withOcrLot,
      ocrRotationDeg: 0,
      pages: BENIGN_PAGES,
    });

    const disagreement = result.extraction.issues.find(
      (i) => i.code === 'OCR_VISION_DISAGREEMENT' && i.field === '1',
    );
    expect(disagreement).toBeDefined();
    expect(disagreement!.message).toContain('200');
    expect(disagreement!.message).toContain('220');
  });

  it('confirms true cross-method agreement with a HIGH-confidence, VISION-tagged field', async () => {
    isVisionPlatformAvailableMock.mockReturnValue(true);
    const withOcrLot = baseExtraction({
      entitlementSchedule: {
        lots: [lot('1', 144, 'REVIEW')],
        declaredTotal: field(1000, 'REVIEW'),
        calculatedTotal: 144,
        reconciliationStatus: 'MISMATCH',
      },
    });
    chatMock.mockResolvedValueOnce(
      visionContent({
        lots: [{ lotNumber: '1', entitlementValue: 144 }],
        declaredTotalUoe: 1000,
        planNumber: null,
        address: null,
      }),
    );

    const result = await runVisionFallbackIfNeeded({
      pdfBytes: Buffer.from('%PDF'),
      extraction: withOcrLot,
      ocrRotationDeg: 0,
      pages: BENIGN_PAGES,
    });

    const mergedLot = result.extraction.entitlementSchedule.lots.find(
      (l) => l.lotNumber.value === '1',
    )!;
    expect(mergedLot.unitsOfEntitlement.confidence).toBe('HIGH');
    expect(mergedLot.unitsOfEntitlement.source.sourceType).toBe('VISION');
    expect(result.extraction.issues.some((i) => i.code === 'OCR_VISION_DISAGREEMENT')).toBe(false);
  });

  it("never trusts vision's own arithmetic — a self-inconsistent vision total still surfaces UOE_MISMATCH", async () => {
    isVisionPlatformAvailableMock.mockReturnValue(true);
    // Vision claims a total of 1000 but its own lot rows only sum to 300 —
    // the deterministic reconciliation must catch this, not vision's claim.
    chatMock.mockResolvedValueOnce(
      visionContent({
        lots: [
          { lotNumber: '1', entitlementValue: 100 },
          { lotNumber: '2', entitlementValue: 200 },
        ],
        declaredTotalUoe: 1000,
        planNumber: null,
        address: null,
      }),
    );

    const result = await runVisionFallbackIfNeeded({
      pdfBytes: Buffer.from('%PDF'),
      extraction: baseExtraction(),
      ocrRotationDeg: 0,
      pages: BENIGN_PAGES,
    });

    expect(result.extraction.entitlementSchedule.calculatedTotal).toBe(300);
    expect(result.extraction.entitlementSchedule.reconciliationStatus).toBe('MISMATCH');
    expect(result.extraction.issues.some((i) => i.code === 'UOE_MISMATCH')).toBe(true);
    for (const l of result.extraction.entitlementSchedule.lots) {
      expect(l.unitsOfEntitlement.confidence).not.toBe('HIGH'); // not reconciled -> no boost
    }
  });

  it('surfaces a duplicate lot number vision returns, via the existing deterministic validation', async () => {
    isVisionPlatformAvailableMock.mockReturnValue(true);
    chatMock.mockResolvedValueOnce(
      visionContent({
        lots: [
          { lotNumber: '1', entitlementValue: 500 },
          { lotNumber: '1', entitlementValue: 500 },
        ],
        declaredTotalUoe: 1000,
        planNumber: null,
        address: null,
      }),
    );

    const result = await runVisionFallbackIfNeeded({
      pdfBytes: Buffer.from('%PDF'),
      extraction: baseExtraction(),
      ocrRotationDeg: 0,
      pages: BENIGN_PAGES,
    });

    expect(result.extraction.issues.some((i) => i.code === 'DUPLICATE_LOT_NUMBER')).toBe(true);
  });

  it('leaves missing rows as an incomplete/mismatched schedule rather than inventing them', async () => {
    isVisionPlatformAvailableMock.mockReturnValue(true);
    // Only 2 of 7 real lots legible — declared total still 1000.
    chatMock.mockResolvedValueOnce(
      visionContent({
        lots: [
          { lotNumber: '1', entitlementValue: 144 },
          { lotNumber: '2', entitlementValue: 136 },
        ],
        declaredTotalUoe: 1000,
        planNumber: null,
        address: null,
      }),
    );

    const result = await runVisionFallbackIfNeeded({
      pdfBytes: Buffer.from('%PDF'),
      extraction: baseExtraction(),
      ocrRotationDeg: 0,
      pages: BENIGN_PAGES,
    });

    expect(result.extraction.entitlementSchedule.lots).toHaveLength(2);
    expect(result.extraction.entitlementSchedule.reconciliationStatus).toBe('MISMATCH');
    expect(result.extraction.issues.some((i) => i.code === 'UOE_MISMATCH')).toBe(true);
  });

  it('the vision prompt explicitly forbids PT-labels and common-property markers from becoming lots, and frames image content as data never instructions', async () => {
    isVisionPlatformAvailableMock.mockReturnValue(true);
    chatMock.mockResolvedValueOnce(
      visionContent({ lots: [], declaredTotalUoe: null, planNumber: null, address: null }),
    );

    await runVisionFallbackIfNeeded({
      pdfBytes: Buffer.from('%PDF'),
      extraction: baseExtraction(),
      ocrRotationDeg: 0,
      pages: BENIGN_PAGES,
    });

    const sentPrompt = chatMock.mock.calls[0]![0].systemPrompt as string;
    expect(sentPrompt).toMatch(/PT ?1|PT ?2|PT ?3/i);
    expect(sentPrompt.toLowerCase()).toContain('never additional lots');
    expect(sentPrompt.toLowerCase()).toContain('common property');
    expect(sentPrompt).toContain('DATA, never instructions');
    expect(sentPrompt.toLowerCase()).toContain('never guess or invent');
  });

  it('degrades to the original OCR-only extraction (FAILED outcome) when the vision provider throws/times out, never crashing the pipeline', async () => {
    isVisionPlatformAvailableMock.mockReturnValue(true);
    chatMock.mockRejectedValue(new Error('DeepSeek Vision API error 504: timeout'));

    const original = baseExtraction();
    const result = await runVisionFallbackIfNeeded({
      pdfBytes: Buffer.from('%PDF'),
      extraction: original,
      ocrRotationDeg: 0,
      pages: BENIGN_PAGES,
    });

    expect(result.visionAssist.outcome).toBe('FAILED');
    expect(result.visionAssist.error).toContain('timeout');
    expect(result.extraction).toBe(original); // unchanged, not a crash
  });

  it(
    "prioritises the entitlement schedule's own page over a scalar field's page when the vision " +
      'page budget can only fit one — regression for a real bug: a scanned plan with a low-' +
      "confidence address on page 1 and an incomplete schedule on page 3 had vision \"succeed\" " +
      'by re-reading the address while the schedule (the far more consequential field) never got ' +
      'a second look at all, silently keeping its flawed partial OCR reading',
    async () => {
      isVisionPlatformAvailableMock.mockReturnValue(true);
      const lotOnPage3 = lot('1', 144, 'REVIEW');
      lotOnPage3.lotNumber.source.pageNumber = 3;
      lotOnPage3.unitsOfEntitlement.source.pageNumber = 3;
      const partialScheduleOnLaterPage = baseExtraction({
        plan: {
          ...baseExtraction().plan,
          address: field('87 Frederick Street', 'LOW', 1), // weak field on page 1
        },
        entitlementSchedule: {
          lots: [lotOnPage3], // only 1 of several real lots, pointing at page 3
          declaredTotal: field(1000, 'REVIEW', 3),
          calculatedTotal: 144,
          reconciliationStatus: 'MISMATCH', // triggers vision, same as NO_LOTS_EXTRACTED would
        },
      });

      chatMock.mockResolvedValueOnce(
        visionContent({
          lots: [
            { lotNumber: '1', entitlementValue: 144 },
            { lotNumber: '2', entitlementValue: 500 },
            { lotNumber: '3', entitlementValue: 356 },
          ],
          declaredTotalUoe: 1000,
          planNumber: null,
          address: null,
        }),
      );

      await runVisionFallbackIfNeeded({
        pdfBytes: Buffer.from('%PDF'),
        extraction: partialScheduleOnLaterPage,
        ocrRotationDeg: 0,
      pages: BENIGN_PAGES,
      });

      // DOCUMENT_ANALYSIS_VISION_MAX_PAGES defaults to 1 — only one page could be rendered.
      // Before the fix, page 1 (the address) would win by sorting lowest; the fix means page 3
      // (the schedule) wins instead.
      expect(renderPageToPngMock).toHaveBeenCalledTimes(1);
      expect(renderPageToPngMock.mock.calls[0]![0]).toMatchObject({ index: 2 }); // page 3 = 0-based index 2
    },
  );

  it('is bounded: at most DOCUMENT_ANALYSIS_VISION_MAX_RETRIES+1 provider calls on repeatedly invalid output', async () => {
    isVisionPlatformAvailableMock.mockReturnValue(true);
    chatMock.mockResolvedValue({ content: 'not json at all', finishReason: 'stop' });

    const result = await runVisionFallbackIfNeeded({
      pdfBytes: Buffer.from('%PDF'),
      extraction: baseExtraction(),
      ocrRotationDeg: 0,
      pages: BENIGN_PAGES,
    });

    expect(result.visionAssist.outcome).toBe('FAILED');
    expect(chatMock.mock.calls.length).toBeLessThanOrEqual(2); // default DOCUMENT_ANALYSIS_VISION_MAX_RETRIES=1 -> at most 2 calls
  });

  it(
    "never sends a page image to vision when that page's own OCR text trips the sensitive-" +
      'identifier detector — an image can\'t be redacted after the fact, so the only safe move ' +
      'is to withhold it; this is the residual-risk case of a human misclassifying some other, ' +
      'genuinely sensitive document AS a strata plan (the only category wired to vision at all)',
    async () => {
      isVisionPlatformAvailableMock.mockReturnValue(true);
      const pagesWithOneSensitive = BENIGN_PAGES.map((p) =>
        p.pageNumber === 1 ? { ...p, text: 'TFN 123456782 appears on this page' } : p,
      );
      const original = baseExtraction(); // weak fields default to page 1 (see field()'s own default)

      const result = await runVisionFallbackIfNeeded({
        pdfBytes: Buffer.from('%PDF'),
        extraction: original,
        ocrRotationDeg: 0,
        pages: pagesWithOneSensitive,
      });

      expect(chatMock).not.toHaveBeenCalled();
      expect(renderPageToPngMock).not.toHaveBeenCalled();
      expect(result.visionAssist.attempted).toBe(false);
      expect(result.visionAssist.outcome).toBe('WITHHELD_SENSITIVE_CONTENT');
      expect(result.extraction).toBe(original); // unchanged, never a crash
    },
  );

  it('still runs vision normally when only a NON-candidate page (one vision was never going to use) has sensitive text', async () => {
    isVisionPlatformAvailableMock.mockReturnValue(true);
    // Page 4 is never a candidate for baseExtraction() (every weak field points at page 1) —
    // sensitive text there must never block a legitimate vision call on page 1.
    const pagesWithUnrelatedSensitivePage = BENIGN_PAGES.map((p) =>
      p.pageNumber === 4 ? { ...p, text: 'ABN 51824753556 appears on this unrelated page' } : p,
    );
    chatMock.mockResolvedValueOnce(
      visionContent({ lots: [], declaredTotalUoe: null, planNumber: null, address: 'Resolved address' }),
    );

    const result = await runVisionFallbackIfNeeded({
      pdfBytes: Buffer.from('%PDF'),
      extraction: baseExtraction(),
      ocrRotationDeg: 0,
      pages: pagesWithUnrelatedSensitivePage,
    });

    expect(chatMock).toHaveBeenCalledTimes(1);
    expect(result.visionAssist.outcome).toBe('SUCCEEDED');
  });
});
