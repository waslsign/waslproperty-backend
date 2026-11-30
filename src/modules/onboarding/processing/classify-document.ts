import * as mupdf from 'mupdf';
import type { OnboardingDocumentCategory } from '@prisma/client';

/**
 * Phase 1 scope: DETERMINISTIC classification only — filename keywords,
 * file extension, and (for PDFs with a usable native text layer) the same
 * evidence-based weighted-marker scoring pattern as
 * property-documents/nsw-strata-plan/classifier.ts, extended with a
 * marker set per onboarding document category instead of just one.
 *
 * Deliberately NO OCR and NO AI call here — a scanned PDF with no usable
 * native text layer is classified UNCLASSIFIED with a clear reason,
 * for a human to resolve manually, rather than guessed at. Real
 * OCR/AI-assisted classification for scanned documents is Phase 2's job
 * (decision #6: "prefer deterministic extraction for structured
 * documents; use AI where ... necessary" — Phase 1 is building the
 * durable processing foundation, not front-loading Phase 2's per-type
 * extraction work).
 */

const NATIVE_TEXT_MIN_CHARS = 200;
const MAX_PAGES_TO_SCAN = 4;
const CONFIDENT_THRESHOLD = 0.5;

export interface ClassificationResult {
  category: OnboardingDocumentCategory;
  confidence: number;
  evidence: string;
}

interface MarkerSet {
  category: OnboardingDocumentCategory;
  filenameKeywords: RegExp;
  textMarkers: Array<{ pattern: RegExp; weight: number }>;
}

const MARKER_SETS: MarkerSet[] = [
  {
    category: 'REGISTERED_STRATA_PLAN',
    filenameKeywords: /strata[\s_-]*plan/i,
    textMarkers: [
      { pattern: /STRATA\s+PLAN\s+ADMINISTRATION\s+SHEET/i, weight: 0.4 },
      { pattern: /SCHEDULE\s+OF\s+UNIT\s+ENTITLEMENT/i, weight: 0.3 },
      { pattern: /\bSP\s?\d{3,6}\b/i, weight: 0.2 },
      { pattern: /SUBDIVISION\s+OF\s+LOT/i, weight: 0.2 },
    ],
  },
  {
    category: 'STRATA_ROLL_OR_LOT_ROLL',
    filenameKeywords: /strata[\s_-]*roll|lot[\s_-]*roll/i,
    textMarkers: [{ pattern: /STRATA\s+ROLL|LOT\s+ROLL/i, weight: 0.5 }],
  },
  {
    category: 'NON_FINANCIAL_INTAKE_FORM',
    filenameKeywords: /non[\s_-]*financial/i,
    textMarkers: [{ pattern: /NEW\s+BUILDING\s+SETUP|MANAGING\s+COMPANY\s+DETAILS/i, weight: 0.4 }],
  },
  {
    category: 'FINANCIAL_INTAKE_FORM',
    filenameKeywords: /financial.*(setup|intake|onboard)/i,
    textMarkers: [
      { pattern: /SUBMITTING\s+FINANCIALS\s+FOR\s+SETUP/i, weight: 0.5 },
      { pattern: /CURRENT\s+CASH\s+AT\s+BANK/i, weight: 0.3 },
    ],
  },
  {
    category: 'BALANCE_SHEET',
    filenameKeywords: /balance[\s_-]*sheet/i,
    textMarkers: [
      { pattern: /BALANCE\s+SHEET/i, weight: 0.4 },
      { pattern: /OWNERS['’]?\s+FUNDS|NET\s+ASSETS/i, weight: 0.3 },
    ],
  },
  {
    category: 'INCOME_AND_EXPENDITURE_STATEMENT',
    filenameKeywords: /income.*(expend|expense)|cash[\s_-]*management/i,
    textMarkers: [
      { pattern: /INCOME\s+(AND|&)\s+EXPEND?ITURE/i, weight: 0.4 },
      { pattern: /CASH\s+MANAGEMENT\s+REPORT/i, weight: 0.3 },
    ],
  },
  {
    category: 'FUND_BALANCE_STATEMENT',
    filenameKeywords: /fund[\s_-]*balance/i,
    textMarkers: [{ pattern: /FUND\s+BALANCES?\s+STATEMENT/i, weight: 0.5 }],
  },
  {
    category: 'CASH_MANAGEMENT_REPORT',
    filenameKeywords: /cash[\s_-]*management/i,
    textMarkers: [
      { pattern: /CASH\s+MANAGEMENT\s+REPORT/i, weight: 0.4 },
      { pattern: /TRUST\s+BANK\s+RECONCILIATION/i, weight: 0.3 },
    ],
  },
  {
    category: 'APPROVED_BUDGET_OR_LEVY_SCHEDULE',
    filenameKeywords: /budget|levy[\s_-]*schedule/i,
    textMarkers: [
      { pattern: /AGREED\s+BUILDING\s+BUDGET/i, weight: 0.4 },
      { pattern: /LEVY\s+SCHEDULE/i, weight: 0.3 },
      { pattern: /ANNUAL\s+GENERAL\s+MEETING|\bAGM\b/i, weight: 0.1 },
    ],
  },
  {
    category: 'LEVY_AND_ARREARS_REPORT',
    filenameKeywords: /levy.*arrears|arrears.*levy/i,
    textMarkers: [{ pattern: /LEVY\s+(&|AND)\s+ARREARS\s+POSITION/i, weight: 0.5 }],
  },
  {
    category: 'CREDITORS_AND_AGED_PAYABLES',
    filenameKeywords: /creditors|aged[\s_-]*payables/i,
    textMarkers: [
      { pattern: /CREDITORS\s+REPORT|AGED\s+(CREDITORS|PAYABLES)/i, weight: 0.4 },
      { pattern: /ACCOUNTS\s+PAYABLE/i, weight: 0.2 },
    ],
  },
  {
    category: 'BANK_STATEMENT_OR_RECONCILIATION',
    filenameKeywords: /bank[\s_-]*statement|bank[\s_-]*reconciliation/i,
    textMarkers: [{ pattern: /BANK\s+STATEMENT|BANK\s+RECONCILIATION/i, weight: 0.4 }],
  },
  {
    category: 'TRIAL_BALANCE_OR_GENERAL_LEDGER',
    filenameKeywords: /trial[\s_-]*balance|general[\s_-]*ledger/i,
    textMarkers: [{ pattern: /TRIAL\s+BALANCE|GENERAL\s+LEDGER/i, weight: 0.5 }],
  },
];

function nativePdfText(pdfBytes: Buffer): { text: string; usable: boolean } {
  const doc = mupdf.Document.openDocument(pdfBytes, 'application/pdf');
  const pageCount = Math.min(doc.countPages(), MAX_PAGES_TO_SCAN);
  let text = '';
  for (let i = 0; i < pageCount; i++) {
    text += `\n${doc.loadPage(i).toStructuredText('').asText().trim()}`;
  }
  return { text, usable: text.trim().length >= NATIVE_TEXT_MIN_CHARS };
}

/** A lot-entitlement CSV has no reliable text marker (it's just numbers) —
 * classify it by structure instead: a CSV whose header row contains both
 * an identifier-ish column (lot/unit) and an entitlement-ish column. */
function classifyCsv(fileName: string, csvText: string): ClassificationResult {
  const header = (csvText.split(/\r?\n/)[0] ?? '').toLowerCase();
  const hasLotOrUnit = /\b(lot|unit)\b/.test(header);
  const hasEntitlement = /entitlement/.test(header);
  if (hasLotOrUnit && hasEntitlement) {
    return {
      category: 'LOT_ENTITLEMENT_SCHEDULE',
      confidence: 0.9,
      evidence: `CSV header matches lot/unit + entitlement columns: "${header}"`,
    };
  }
  return classifyByFilenameOnly(fileName, 'No recognised lot/entitlement CSV header found.');
}

function classifyByFilenameOnly(fileName: string, extraNote: string): ClassificationResult {
  for (const set of MARKER_SETS) {
    if (set.filenameKeywords.test(fileName)) {
      return {
        category: set.category,
        confidence: 0.4, // filename-only match — always below CONFIDENT_THRESHOLD, by design
        evidence: `Filename suggests ${set.category}, but this was not confirmed against document content (${extraNote})`,
      };
    }
  }
  return {
    category: 'UNCLASSIFIED',
    confidence: 0,
    evidence: `No filename or content markers matched. ${extraNote}`,
  };
}

/**
 * `fileBytes` is omitted for CSV/XLSX today's Phase 1 handles purely by
 * filename + (for CSV) a cheap text read — no XLSX parser dependency
 * exists yet (Phase 2 adds one, per decision #6).
 */
export function classifyDocument(input: {
  fileName: string;
  contentType: string;
  fileBytes: Buffer;
}): ClassificationResult {
  const { fileName, contentType, fileBytes } = input;

  if (contentType === 'text/csv') {
    return classifyCsv(fileName, fileBytes.toString('utf-8'));
  }

  if (
    contentType === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
    contentType.startsWith('image/')
  ) {
    return classifyByFilenameOnly(
      fileName,
      contentType.startsWith('image/')
        ? 'Image files are classified by filename only in Phase 1.'
        : 'XLSX content parsing is not yet implemented (Phase 2) — classified by filename only.',
    );
  }

  if (contentType === 'application/pdf') {
    const { text, usable } = nativePdfText(fileBytes);
    if (!usable) {
      return classifyByFilenameOnly(
        fileName,
        'This looks like a scanned PDF with no usable text layer — OCR-based classification is Phase 2.',
      );
    }
    let best: { category: OnboardingDocumentCategory; score: number; matched: string[] } | null =
      null;
    for (const set of MARKER_SETS) {
      const matched = set.textMarkers.filter((m) => m.pattern.test(text));
      const score = Math.min(1, matched.reduce((sum, m) => sum + m.weight, 0));
      if (score > 0 && (!best || score > best.score)) {
        best = { category: set.category, score, matched: matched.map((m) => m.pattern.source) };
      }
    }
    if (best && best.score >= CONFIDENT_THRESHOLD) {
      return {
        category: best.category,
        confidence: best.score,
        evidence: `Matched content markers: ${best.matched.join(', ')}`,
      };
    }
    return classifyByFilenameOnly(
      fileName,
      best
        ? `Best content match (${best.category}) scored below the confidence threshold.`
        : 'No recognised content markers found in the extracted text.',
    );
  }

  return {
    category: 'UNCLASSIFIED',
    confidence: 0,
    evidence: `Unsupported content type for classification: ${contentType}`,
  };
}
