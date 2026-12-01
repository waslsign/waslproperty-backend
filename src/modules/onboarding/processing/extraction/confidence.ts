import type { ExtractionConfidenceLevel } from '@prisma/client';

/**
 * Generalises property-documents/nsw-strata-plan/confidence.ts's own
 * derivation across any category: confidence is always computed from a
 * real, measurable signal (the source page's OCR/native-text confidence,
 * or a flat 1.0 for a deterministic CSV/XLSX cell), never asked of the
 * AI model. See that file's doc comment for why — a model reporting its
 * own confidence is not a calibrated probability.
 */
const HIGH_THRESHOLD = 0.85;
const REVIEW_THRESHOLD = 0.5;

export function deriveConfidence(input: {
  present: boolean;
  /** 0-1 OCR/native-text page confidence, or null for a field with no
   * single source page (e.g. a DERIVED/computed value). */
  pageConfidence: number | null;
}): { confidenceScore: number; confidence: ExtractionConfidenceLevel } {
  if (!input.present) {
    return { confidenceScore: 0, confidence: 'LOW' };
  }
  const score = input.pageConfidence ?? 0.6; // neutral default, same as nsw-strata-plan's DERIVED fields
  const confidence: ExtractionConfidenceLevel =
    score >= HIGH_THRESHOLD ? 'HIGH' : score >= REVIEW_THRESHOLD ? 'REVIEW' : 'LOW';
  return { confidenceScore: Math.round(score * 100) / 100, confidence };
}

/** A deterministic CSV/XLSX cell read has no OCR-style uncertainty — it is
 * either the literal cell value or nothing. Always HIGH, never asked to
 * guess. */
export function deterministicConfidence(): { confidenceScore: number; confidence: ExtractionConfidenceLevel } {
  return { confidenceScore: 1, confidence: 'HIGH' };
}
