import { Prisma, type OnboardingDocument, type OnboardingDocumentCategory, type PrismaClient } from '@prisma/client';
import { getObjectBytes } from '../../../../lib/s3.js';
import { env } from '../../../../config/env.js';
import { PdfOcrExtractionProvider } from '../../../property-documents/providers/pdf-ocr-extraction.provider.js';
import { interpretStrataPlan } from '../../../property-documents/nsw-strata-plan/interpreter.js';
import { assembleStrataPlanExtraction } from '../../../property-documents/nsw-strata-plan/assemble.js';
import { runVisionFallbackIfNeeded } from '../../../property-documents/nsw-strata-plan/vision-fallback.js';
import type { ExtractedField, StrataPlanExtraction } from '../../../property-documents/nsw-strata-plan/extraction.types.js';
import { CATEGORY_CONTRACTS } from './category-contracts/index.js';
import { deterministicConfidence, deriveConfidence } from './confidence.js';
import { flattenRawInterpretation, pageConfidence, type FlatExtractedValue } from './extraction.types.js';
import { parseCsvAsRecords } from './csv-parser.js';
import { readXlsxAsRecords } from './xlsx-reader.js';
import { InterpretationUnavailableError, interpretDocument } from './ai-interpreter.js';
import { ORGANISATION_AI_DISABLED_MESSAGE, isAiEnabledForOrganisation } from '../../../ai/organisation-ai.js';
import { assertWithinExtractionBudget } from './budget.js';
import { validateExtractedFields } from './validate.js';
import { detectDocumentSimilarities } from './duplicate-detection.js';
import { redactSensitiveIdentifiers, redactSensitiveValue } from '../../../../lib/pii-redaction.js';
import type { ExtractedPage } from '../../../property-documents/extraction-provider.interface.js';

const extractionProvider = new PdfOcrExtractionProvider();

export class ExtractionNotApplicableError extends Error {}

interface WrittenField {
  fieldPath: string;
  value: unknown;
  confidenceScore: number;
  confidence: 'HIGH' | 'REVIEW' | 'LOW';
  sourceType: 'PDF_TEXT' | 'OCR' | 'VISION' | 'AI_INTERPRETATION' | 'DERIVED' | 'CSV_PARSE' | 'XLSX_PARSE';
  sourcePage: number | null;
  extractionMethod: string;
}

/** Walks the known, fixed StrataPlanExtraction shape (not generically —
 * its field names are already fixed by nsw-strata-plan/extraction.types.ts)
 * into this module's own flat WrittenField[], so REGISTERED_STRATA_PLAN
 * persists through the exact same OnboardingExtractedField/
 * OnboardingValidationIssue tables every other category uses, instead of
 * a special-cased storage path. */
function flattenStrataPlanExtraction(
  extraction: StrataPlanExtraction,
  extractionMethod: string,
): WrittenField[] {
  const out: WrittenField[] = [];
  function pushField(fieldPath: string, field: ExtractedField<unknown>) {
    out.push({
      fieldPath,
      value: field.value,
      confidenceScore: field.confidenceScore,
      confidence: field.confidence,
      sourceType: field.source.sourceType,
      sourcePage: field.source.pageNumber,
      extractionMethod,
    });
  }

  pushField('plan.planNumber', extraction.plan.planNumber);
  pushField('plan.schemeName', extraction.plan.schemeName);
  pushField('plan.locality', extraction.plan.locality);
  pushField('plan.lga', extraction.plan.lga);
  pushField('plan.county', extraction.plan.county);
  pushField('plan.address', extraction.plan.address);
  pushField('plan.sourceLot', extraction.plan.sourceLot);
  pushField('plan.sourceDepositedPlan', extraction.plan.sourceDepositedPlan);
  pushField('plan.registrationDate', extraction.plan.registrationDate);
  extraction.entitlementSchedule.lots.forEach((lot, index) => {
    pushField(`entitlementSchedule.lots[${index}].lotNumber`, lot.lotNumber);
    pushField(`entitlementSchedule.lots[${index}].unitsOfEntitlement`, lot.unitsOfEntitlement);
  });
  pushField('entitlementSchedule.declaredTotal', extraction.entitlementSchedule.declaredTotal);
  out.push({
    fieldPath: 'entitlementSchedule.calculatedTotal',
    value: extraction.entitlementSchedule.calculatedTotal,
    ...deriveConfidence({ present: true, pageConfidence: null }),
    sourceType: 'DERIVED',
    sourcePage: null,
    extractionMethod,
  });
  out.push({
    fieldPath: 'entitlementSchedule.reconciliationStatus',
    value: extraction.entitlementSchedule.reconciliationStatus,
    ...deriveConfidence({ present: true, pageConfidence: null }),
    sourceType: 'DERIVED',
    sourcePage: null,
    extractionMethod,
  });
  return out;
}

function flatValueToWrittenField(
  flat: FlatExtractedValue,
  pages: ExtractedPage[],
  extractionMethod: string,
): WrittenField {
  const sourcePage = pages.find((p) => p.pageNumber === flat.pageNumber);
  return {
    fieldPath: flat.fieldPath,
    value: flat.value,
    ...deriveConfidence({ present: flat.value !== null && flat.value !== undefined, pageConfidence: pageConfidence(pages, flat.pageNumber) }),
    sourceType: sourcePage?.method ?? 'AI_INTERPRETATION',
    sourcePage: flat.pageNumber,
    extractionMethod,
  };
}

function deterministicFieldsToWritten(
  flats: FlatExtractedValue[],
  sourceType: 'CSV_PARSE' | 'XLSX_PARSE',
  extractionMethod: string,
): WrittenField[] {
  return flats.map((flat) => ({
    fieldPath: flat.fieldPath,
    value: flat.value,
    ...deterministicConfidence(),
    sourceType,
    sourcePage: flat.pageNumber,
    extractionMethod,
  }));
}

async function extractRegisteredStrataPlan(
  prisma: PrismaClient,
  document: OnboardingDocument,
  fileBytes: Buffer,
): Promise<{ fields: WrittenField[]; issues: Array<{ code: string; severity: string; message: string; field?: string }> }> {
  // The organisation's own AI setting gates the interpretation and the
  // vision fallback that follows it (interpretDocument checks the same for
  // every other category).
  if (!(await isAiEnabledForOrganisation(prisma, document.organisationId))) {
    throw new InterpretationUnavailableError(ORGANISATION_AI_DISABLED_MESSAGE);
  }
  const extraction = await extractionProvider.extract(fileBytes, env.DOCUMENT_ANALYSIS_MAX_PAGES);
  // Redacted copy for the AI call only — nsw-strata-plan/interpreter.ts
  // isn't modified (reused as-is, see this module's own top-of-file
  // comment), so the redaction happens on the input we hand it instead.
  // assembleStrataPlanExtraction below still uses the UNREDACTED
  // extraction.pages for page-confidence lookups, which never touch
  // content, only page numbers/confidence scores.
  const redactedPages = extraction.pages.map((p) => ({ ...p, text: redactSensitiveIdentifiers(p.text).redacted }));
  const rawInterpretation = await interpretStrataPlan(redactedPages);
  const ocrOnly = assembleStrataPlanExtraction(rawInterpretation, extraction.pages);
  const { extraction: assembled } = await runVisionFallbackIfNeeded({
    pdfBytes: fileBytes,
    extraction: ocrOnly,
    ocrRotationDeg: extraction.ocrRotationDeg,
    // Deliberately the UNREDACTED extraction.pages, not redactedPages —
    // the sensitive-content screen inside runVisionFallbackIfNeeded needs
    // to see real text to detect a real identifier; it only ever uses
    // this to decide which pages to withhold, never transmits it anywhere.
    pages: extraction.pages,
  });
  return {
    fields: flattenStrataPlanExtraction(assembled, `nsw-strata-plan-pipeline:${extraction.engine}`),
    issues: assembled.issues,
  };
}

async function extractViaContract(
  prisma: PrismaClient,
  document: OnboardingDocument,
  fileBytes: Buffer,
): Promise<WrittenField[]> {
  const contract = CATEGORY_CONTRACTS[document.category];
  if (!contract) {
    throw new ExtractionNotApplicableError(`No extraction contract for category ${document.category}`);
  }

  if (document.contentType === 'text/csv' && contract.parseCsvRows) {
    const rows = parseCsvAsRecords(fileBytes.toString('utf-8'));
    return deterministicFieldsToWritten(contract.parseCsvRows(rows), 'CSV_PARSE', 'csv-parser:v1');
  }

  if (
    document.contentType === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' &&
    contract.parseXlsxSheets
  ) {
    const sheets = await readXlsxAsRecords(fileBytes);
    return deterministicFieldsToWritten(contract.parseXlsxSheets(sheets), 'XLSX_PARSE', 'xlsx-reader:sheetjs-0.20.3');
  }

  if (document.contentType !== 'application/pdf' && !document.contentType.startsWith('image/')) {
    throw new ExtractionNotApplicableError(
      `No deterministic parser available for content type ${document.contentType} and category ${document.category}`,
    );
  }

  if (!contract.aiInterpreter) {
    throw new ExtractionNotApplicableError(
      `Category ${document.category} has no AI interpreter contract for a ${document.contentType} document`,
    );
  }

  const extraction = await extractionProvider.extract(fileBytes, env.DOCUMENT_ANALYSIS_MAX_PAGES);
  const raw = await interpretDocument(prisma, {
    organisationId: document.organisationId,
    uploadedByUserId: document.uploadedByUserId,
    pages: extraction.pages,
    promptHints: contract.aiInterpreter.promptHints,
    schemaInstruction: contract.aiInterpreter.schemaInstruction,
    rawSchema: contract.aiInterpreter.rawSchema,
    maxOutputTokens: contract.aiInterpreter.maxOutputTokens,
    targetResource: { resourceType: 'OnboardingDocument', resourceId: document.id },
    assertWithinBudget: () =>
      assertWithinExtractionBudget(prisma, {
        onboardingSessionId: document.onboardingSessionId,
        onboardingDocumentId: document.id,
      }),
  });
  const flat = flattenRawInterpretation(raw);
  return flat.map((f) => flatValueToWrittenField(f, extraction.pages, `ai-interpreter:${extraction.engine}`));
}

/**
 * The Phase 2 extraction job's actual work, for one document whose
 * category is already confidently known (CLASSIFIED or a human's own
 * reclassify()). Writes OnboardingExtractedField + OnboardingValidationIssue
 * rows and returns the resulting document-level extractionStatus — never
 * mutates OnboardingDocument itself (the caller, the job handler, owns
 * that transition so it can also handle the UNCLASSIFIED/no-contract
 * NOT_APPLICABLE case the same way for every document, extracted or not).
 */
export async function runExtraction(
  prisma: PrismaClient,
  document: OnboardingDocument,
): Promise<{ extractionStatus: 'EXTRACTED' | 'NEEDS_REVIEW'; issueCount: number }> {
  if (document.category === 'UNCLASSIFIED') {
    throw new ExtractionNotApplicableError('UNCLASSIFIED documents have no extraction contract');
  }

  const fileBytes = await getObjectBytes(document.storageKey);

  let fields: WrittenField[];
  let extraIssues: Array<{ code: string; severity: 'INFO' | 'REVIEW' | 'BLOCKING'; message: string; field?: string }> =
    [];
  if (document.category === 'REGISTERED_STRATA_PLAN') {
    const result = await extractRegisteredStrataPlan(prisma, document, fileBytes);
    fields = result.fields;
    extraIssues = result.issues as typeof extraIssues;
  } else {
    fields = await extractViaContract(prisma, document, fileBytes);
  }

  await prisma.onboardingExtractedField.deleteMany({ where: { onboardingDocumentId: document.id } });
  for (const field of fields) {
    // Defense in depth, not the primary control (that's the pre-AI-call
    // redaction in ai-interpreter.ts/extractRegisteredStrataPlan above) —
    // catches a deterministic CSV/XLSX cell (never routed through the AI
    // prompt at all) or anything that slipped past the pre-redaction.
    const redactedValue = redactSensitiveValue(field.value);
    await prisma.onboardingExtractedField.create({
      data: {
        onboardingDocumentId: document.id,
        organisationId: document.organisationId,
        fieldPath: field.fieldPath,
        value: redactedValue === undefined || redactedValue === null ? Prisma.JsonNull : (redactedValue as Prisma.InputJsonValue),
        confidenceScore: field.confidenceScore,
        confidence: field.confidence,
        sourceType: field.sourceType,
        sourcePage: field.sourcePage,
        extractionMethod: field.extractionMethod,
      },
    });
  }

  const fieldMap = new Map(fields.map((f) => [f.fieldPath, f.value]));
  const deterministicIssues = validateExtractedFields(document.category as OnboardingDocumentCategory, fieldMap);
  const allIssues = [
    ...deterministicIssues,
    ...extraIssues.map((i) => ({ code: i.code, severity: i.severity, message: i.message, fieldPath: i.field })),
  ];

  await prisma.onboardingValidationIssue.deleteMany({ where: { onboardingDocumentId: document.id } });
  for (const issue of allIssues) {
    await prisma.onboardingValidationIssue.create({
      data: {
        onboardingDocumentId: document.id,
        organisationId: document.organisationId,
        code: issue.code,
        severity: issue.severity,
        message: issue.message,
        fieldPath: issue.fieldPath,
      },
    });
  }

  const hasBlocking = allIssues.some((i) => i.severity === 'BLOCKING');
  await detectDocumentSimilarities(prisma, document);

  return { extractionStatus: hasBlocking ? 'NEEDS_REVIEW' : 'EXTRACTED', issueCount: allIssues.length };
}
