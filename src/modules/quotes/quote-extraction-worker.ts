import type { ContractorQuoteAttachment, PrismaClient } from '@prisma/client';
import { getObjectBytes } from '../../lib/s3.js';
import { env } from '../../config/env.js';
import { PdfOcrExtractionProvider } from '../property-documents/providers/pdf-ocr-extraction.provider.js';
import { deriveConfidence } from '../onboarding/processing/extraction/confidence.js';
import { flattenRawInterpretation, pageConfidence } from '../onboarding/processing/extraction/extraction.types.js';
import { interpretDocument } from '../onboarding/processing/extraction/ai-interpreter.js';
import { findAbnCandidates } from '../../lib/pii-redaction.js';
import { quotationAiInterpreterContract } from './quote-extraction.contract.js';
import { assertWithinQuoteExtractionBudget } from './quote-extraction.budget.js';

const extractionProvider = new PdfOcrExtractionProvider();

export interface WrittenExtractedField {
  fieldPath: string;
  value: unknown;
  confidenceScore: number;
  confidence: 'HIGH' | 'REVIEW' | 'LOW';
  sourceType: 'PDF_TEXT' | 'OCR' | 'AI_INTERPRETATION' | 'DERIVED';
  sourcePage: number | null;
  evidence: string | null;
  extractionMethod: string;
}

/**
 * M5 §3/§8 — the deterministic ABN pre-pass. Runs on the RAW, pre-redaction
 * page text (never the AI prompt's redacted copy) so a real ABN can be
 * captured even though the AI call that follows structurally never sees
 * one. Every distinct checksum-valid, label-adjacent candidate across the
 * whole document becomes its own `contractorAbn` field row — multiple rows
 * is the explicit "flag for human review" signal the user's own answer to
 * the ABN/PII question required; this function never picks one for them.
 */
export function extractAbnFields(
  pages: Array<{ pageNumber: number; text: string; confidence: number; method: 'PDF_TEXT' | 'OCR' }>,
  // M7 (design §17.1) — reused by work order invoice extraction, which
  // stores the same deterministic candidates under `supplierAbn`.
  fieldPath = 'contractorAbn',
): WrittenExtractedField[] {
  const seen = new Set<string>();
  const fields: WrittenExtractedField[] = [];
  for (const page of pages) {
    for (const candidate of findAbnCandidates(page.text, page.pageNumber)) {
      const key = candidate.abn;
      if (seen.has(key)) continue;
      seen.add(key);
      fields.push({
        fieldPath,
        value: candidate.abn,
        ...deriveConfidence({ present: true, pageConfidence: page.confidence }),
        sourceType: page.method,
        sourcePage: candidate.pageNumber,
        evidence: candidate.evidence,
        extractionMethod: 'abn-pre-pass:v1',
      });
    }
  }
  return fields;
}

async function extractViaAiInterpreter(
  prisma: PrismaClient,
  attachment: ContractorQuoteAttachment,
  requestedByUserId: string,
  pages: Array<{ pageNumber: number; text: string; confidence: number; method: 'PDF_TEXT' | 'OCR' }>,
  engine: string,
): Promise<WrittenExtractedField[]> {
  const raw = await interpretDocument(prisma, {
    organisationId: attachment.organisationId,
    // Attributed to the manager who requested THIS extraction, not
    // whoever originally uploaded the document (attachment.uploadedByUserId
    // can be null for an RFQ-submitted attachment with no staff uploader at
    // all) — the extraction itself is always a deliberate, explicitly
    // requested action (M5 §4), so that actor is the one the audit trail
    // should attribute this AI call to.
    uploadedByUserId: requestedByUserId,
    pages,
    promptHints: quotationAiInterpreterContract.promptHints,
    schemaInstruction: quotationAiInterpreterContract.schemaInstruction,
    rawSchema: quotationAiInterpreterContract.rawSchema,
    targetResource: { resourceType: 'ContractorQuoteAttachment', resourceId: attachment.id },
    assertWithinBudget: () =>
      assertWithinQuoteExtractionBudget(prisma, {
        contractorQuoteAttachmentId: attachment.id,
        contractorQuoteId: attachment.contractorQuoteId,
      }),
  });

  const flat = flattenRawInterpretation(raw);
  return flat.map((f) => {
    const sourcePage = pages.find((p) => p.pageNumber === f.pageNumber);
    return {
      fieldPath: f.fieldPath,
      value: f.value,
      ...deriveConfidence({
        present: f.value !== null && f.value !== undefined,
        pageConfidence: pageConfidence(pages, f.pageNumber),
      }),
      sourceType: sourcePage?.method ?? 'AI_INTERPRETATION',
      sourcePage: f.pageNumber,
      evidence: null,
      extractionMethod: `ai-interpreter:${engine}`,
    };
  });
}

/**
 * The extraction job's actual work for one attachment — mirrors
 * onboarding/processing/extraction/extract-document.ts's runExtraction
 * shape (OCR → ABN pre-pass on raw text → AI interpretation on redacted
 * text → flatten), reusing every one of those pieces rather than
 * reimplementing them. Only ever called for a PDF/image attachment — a
 * caller should reject anything else before enqueuing (the quote
 * attachment schema already restricts contentType to pdf/jpeg/png/webp,
 * so this is never reached for a type with no extraction path at all).
 *
 * Writes nothing — returns the flat field list for the caller (the job
 * handler) to persist inside its own ContractorQuoteExtraction/
 * ContractorQuoteExtractedField writes, so a failure here never leaves a
 * half-written extraction result.
 */
export async function extractQuotationFields(
  prisma: PrismaClient,
  attachment: ContractorQuoteAttachment,
  requestedByUserId: string,
): Promise<{ fields: WrittenExtractedField[]; status: 'COMPLETED' | 'REQUIRES_REVIEW' }> {
  const fileBytes = await getObjectBytes(attachment.storageKey);
  const extraction = await extractionProvider.extract(fileBytes, env.DOCUMENT_ANALYSIS_MAX_PAGES);

  const abnFields = extractAbnFields(extraction.pages);
  const aiFields = await extractViaAiInterpreter(prisma, attachment, requestedByUserId, extraction.pages, extraction.engine);
  const fields = [...abnFields, ...aiFields];

  const distinctAbnCandidates = new Set(abnFields.map((f) => f.value)).size;
  const totalAmountField = fields.find((f) => f.fieldPath === 'totalAmount');
  const totalAmountMissing = !totalAmountField || totalAmountField.value === null || totalAmountField.value === undefined;
  // Conservative, deliberately simple REQUIRES_REVIEW heuristic (M5 has no
  // category-specific validation-rules module like onboarding's
  // validate.ts — nothing in the spec asked for one): more than one
  // distinct ABN candidate is exactly the "flag for human review" case the
  // user's own answer required, and a quotation with no extractable total
  // amount at all is unusable for comparison without a human filling the
  // gap in.
  const status = distinctAbnCandidates > 1 || totalAmountMissing ? 'REQUIRES_REVIEW' : 'COMPLETED';

  return { fields, status };
}
