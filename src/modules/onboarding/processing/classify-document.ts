import * as mupdf from 'mupdf';
import type { OnboardingDocumentCategory } from '@prisma/client';
import { PdfOcrExtractionProvider } from '../../property-documents/providers/pdf-ocr-extraction.provider.js';
import { findHeaderRowIndex, parseCsv } from './extraction/csv-parser.js';
import { readXlsxAsRecords } from './extraction/xlsx-reader.js';

/**
 * Phase 1 built DETERMINISTIC classification only — filename keywords,
 * file extension, and (for PDFs with a usable native text layer) the same
 * evidence-based weighted-marker scoring pattern as
 * property-documents/nsw-strata-plan/classifier.ts. Phase 2 adds the OCR
 * fallback Phase 1 explicitly deferred: a scanned PDF with no native text
 * layer is now OCR'd (reusing the same PdfOcrExtractionProvider the
 * extraction stage and nsw-strata-plan both already use) before falling
 * back to filename-only — confirmed necessary in practice, not
 * speculative: every real SP98390 PDF that fell back to filename-only
 * confidence under Phase 1 turned out to be a genuinely scanned PDF with
 * zero native text (REGISTERED_STRATA_PLAN and both Stratafy intake
 * forms), not a marker-matching gap. Still deliberately NO AI call here —
 * OCR text goes through the exact same deterministic marker scoring as
 * native text, never a model guess at the category.
 */

const NATIVE_TEXT_MIN_CHARS = 200;
const MAX_PAGES_TO_SCAN = 4;
const CONFIDENT_THRESHOLD = 0.5;

const ocrProvider = new PdfOcrExtractionProvider();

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
    // Two INDEPENDENT markers, not one OR-bundled pattern — unlike the
    // OR patterns elsewhere in this file (genuine synonyms for the same
    // single fact, e.g. "BANK STATEMENT"/"BANK RECONCILIATION"), these
    // are two different sections of the same form, and a real instance
    // of this form has BOTH. Bundling them into one 0.4-weight marker
    // meant a real intake form scored the same 0.4 whether it had one
    // phrase or both — confirmed to misclassify against a real SP98390
    // intake form that also happened to mention "strata roll" (as an
    // attached file's label, not as an actual roll) and so scored higher
    // on STRATA_ROLL_OR_LOT_ROLL's single 0.5-weight marker instead.
    // Scoring both signals independently, the way every other
    // multi-marker category here already does, is the generic fix — it
    // rewards genuinely having both sections, it doesn't hardcode
    // anything about this one customer's document.
    textMarkers: [
      { pattern: /NEW\s+BUILDING\s+SETUP/i, weight: 0.4 },
      { pattern: /MANAGING\s+COMPANY\s+DETAILS/i, weight: 0.35 },
    ],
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

/** A strata/lot roll has no reliable text marker either (it's a table of
 * owner/tenant records, not prose) — same structural approach as the
 * lot-entitlement check below: a header row with an identifier-ish column
 * (lot/unit) plus an owner- or tenant-roll-ish column (owner name/email,
 * occupancy type, tenant name). Checked after the entitlement check so a
 * genuine entitlement-only schedule (lot/unit + entitlement, no owner/
 * tenant columns) is never miscategorised as a roll. */
const STRATA_ROLL_COLUMN_MARKER = /owner\s*name|owner\s*email|occupancy\s*type|tenant\s*name/;

/** A lot-entitlement CSV has no reliable text marker (it's just numbers) —
 * classify it by structure instead: a CSV whose header row contains both
 * an identifier-ish column (lot/unit) and an entitlement-ish column. */
function classifyCsv(fileName: string, csvText: string): ClassificationResult {
  // The header row, not simply the first line: an export may start with a
  // title line above the headings (see findHeaderRowIndex).
  const rows = parseCsv(csvText);
  const header = (rows[findHeaderRowIndex(rows)] ?? []).join(',').toLowerCase();
  const hasLotOrUnit = /\b(lot|unit)\b/.test(header);
  const hasEntitlement = /entitlement/.test(header);
  if (hasLotOrUnit && hasEntitlement) {
    return {
      category: 'LOT_ENTITLEMENT_SCHEDULE',
      confidence: 0.9,
      evidence: `CSV header matches lot/unit + entitlement columns: "${header}"`,
    };
  }
  if (hasLotOrUnit && STRATA_ROLL_COLUMN_MARKER.test(header)) {
    return {
      category: 'STRATA_ROLL_OR_LOT_ROLL',
      confidence: 0.9,
      evidence: `CSV header matches lot/unit + owner/tenant roll columns: "${header}"`,
    };
  }
  return classifyByFilenameOnly(fileName, 'No recognised lot/entitlement or strata/lot roll CSV header found.');
}

/** Shared by both the native-text and OCR'd-text PDF paths — scores every
 * marker set against whatever text was obtained, so OCR text is held to
 * exactly the same deterministic bar as native text, never a looser one. */
function scoreMarkers(
  text: string,
): { category: OnboardingDocumentCategory; score: number; matched: string[] } | null {
  let best: { category: OnboardingDocumentCategory; score: number; matched: string[] } | null = null;
  for (const set of MARKER_SETS) {
    const matched = set.textMarkers.filter((m) => m.pattern.test(text));
    const score = Math.min(1, matched.reduce((sum, m) => sum + m.weight, 0));
    if (score > 0 && (!best || score > best.score)) {
      best = { category: set.category, score, matched: matched.map((m) => m.pattern.source) };
    }
  }
  return best;
}

/** Same structural check as classifyCsv, over an XLSX export's first
 * sheet — Phase 1 had no XLSX parser at all; Phase 2 adds one (the
 * vendored SheetJS CDN build — see xlsx-reader.ts's own doc comment on
 * why), so this is no longer filename-only either. */
async function classifyXlsx(fileName: string, fileBytes: Buffer): Promise<ClassificationResult> {
  const sheets = await readXlsxAsRecords(fileBytes);
  const headers = Object.keys(sheets[0]?.rows[0] ?? {});
  const hasLotOrUnit = headers.some((h) => /\b(lot|unit)\b/.test(h));
  const hasEntitlement = headers.some((h) => /entitlement/.test(h));
  if (hasLotOrUnit && hasEntitlement) {
    return {
      category: 'LOT_ENTITLEMENT_SCHEDULE',
      confidence: 0.9,
      evidence: `XLSX header matches lot/unit + entitlement columns: "${headers.join(', ')}"`,
    };
  }
  if (hasLotOrUnit && headers.some((h) => STRATA_ROLL_COLUMN_MARKER.test(h))) {
    return {
      category: 'STRATA_ROLL_OR_LOT_ROLL',
      confidence: 0.9,
      evidence: `XLSX header matches lot/unit + owner/tenant roll columns: "${headers.join(', ')}"`,
    };
  }
  return classifyByFilenameOnly(fileName, 'No recognised lot/entitlement or strata/lot roll XLSX header found.');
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

/** Image files have no analogous "native text" step — OCR is the only
 * way to read them at all, so this always runs it (bounded to
 * MAX_PAGES_TO_SCAN — a single-page image is pageCount 1 regardless). */
async function classifyImage(fileName: string, fileBytes: Buffer): Promise<ClassificationResult> {
  const ocr = await ocrProvider.extract(fileBytes, MAX_PAGES_TO_SCAN);
  const text = ocr.pages.map((p) => p.text).join('\n');
  const best = scoreMarkers(text);
  if (best && best.score >= CONFIDENT_THRESHOLD) {
    return {
      category: best.category,
      confidence: best.score,
      evidence: `Matched OCR'd content markers: ${best.matched.join(', ')}`,
    };
  }
  return classifyByFilenameOnly(
    fileName,
    best ? `Best OCR content match (${best.category}) scored below the confidence threshold.` : 'No recognised markers found in the OCR text.',
  );
}

export async function classifyDocument(input: {
  fileName: string;
  contentType: string;
  fileBytes: Buffer;
}): Promise<ClassificationResult> {
  const { fileName, contentType, fileBytes } = input;

  if (contentType === 'text/csv') {
    return classifyCsv(fileName, fileBytes.toString('utf-8'));
  }

  if (contentType.startsWith('image/')) {
    return classifyImage(fileName, fileBytes);
  }

  if (contentType === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') {
    return classifyXlsx(fileName, fileBytes);
  }

  if (contentType === 'application/pdf') {
    const { text: nativeText, usable } = nativePdfText(fileBytes);
    let text = nativeText;
    let sourceNote = 'native PDF text';
    if (!usable) {
      // Phase 1 stopped here (filename-only). Phase 2 OCRs it instead —
      // reusing the exact same provider the extraction stage and
      // nsw-strata-plan both already use — before giving up to
      // filename-only, confirmed necessary against the real SP98390
      // sample set (see this file's own top-of-file doc comment).
      const ocr = await ocrProvider.extract(fileBytes, MAX_PAGES_TO_SCAN);
      text = ocr.pages.map((p) => p.text).join('\n');
      sourceNote = `OCR (${ocr.engine})`;
    }

    const best = scoreMarkers(text);
    if (best && best.score >= CONFIDENT_THRESHOLD) {
      return {
        category: best.category,
        confidence: best.score,
        evidence: `Matched ${sourceNote} content markers: ${best.matched.join(', ')}`,
      };
    }
    return classifyByFilenameOnly(
      fileName,
      best
        ? `Best ${sourceNote} content match (${best.category}) scored below the confidence threshold.`
        : `No recognised content markers found in the ${sourceNote}.`,
    );
  }

  return {
    category: 'UNCLASSIFIED',
    confidence: 0,
    evidence: `Unsupported content type for classification: ${contentType}`,
  };
}
