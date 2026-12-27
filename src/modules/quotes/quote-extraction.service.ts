import { Prisma, type PrismaClient } from '@prisma/client';
import { ConflictError, NotFoundError } from '../../errors/AppError.js';
import { recordActivity } from '../activity/activity.js';
import { enqueueJob } from '../onboarding/processing/job-runner.js';
import { extractQuotationFields } from './quote-extraction-worker.js';
import { QuotesService } from './quotes.service.js';
import { ATTACHMENT_MANAGEABLE_BLOCKED_STATUSES } from './quote-rounds.service.js';
import type { ReviseQuoteInput } from './quotes.schemas.js';
import {
  markComparisonsStaleForMaintenanceRequest,
  resolveMaintenanceRequestIdForQuote,
} from './quote-comparison-staleness.js';

const extractionInclude = {
  fields: { include: { corrections: { orderBy: { correctedAt: 'asc' as const } } }, orderBy: { fieldPath: 'asc' as const } },
} satisfies Prisma.ContractorQuoteExtractionInclude;

/** A field a human has already acted on (accepted, or corrected at least
 * once) is never silently replaced by a fresh AI run — see this module's
 * own requestExtraction doc comment for why this is the chosen boundary
 * instead of a delete-and-recreate-on-every-run convention. */
function isFieldReviewed(field: { acceptedAt: Date | null; corrections: unknown[] }): boolean {
  return field.acceptedAt !== null || field.corrections.length > 0;
}

async function getOwnedAttachmentForExtraction(prisma: PrismaClient, organisationId: string, quoteId: string, attachmentId: string) {
  const quote = await prisma.contractorQuote.findFirst({
    where: { id: quoteId, organisationId },
    select: { id: true, status: true },
  });
  if (!quote) throw new NotFoundError('Quote not found');
  if (ATTACHMENT_MANAGEABLE_BLOCKED_STATUSES.has(quote.status)) {
    throw new ConflictError(
      `Cannot request extraction on a quote in ${quote.status} status — its historical record is frozen`,
    );
  }
  const attachment = await prisma.contractorQuoteAttachment.findFirst({
    where: { id: attachmentId, organisationId, contractorQuoteId: quoteId, status: 'ACTIVE' },
  });
  if (!attachment) throw new NotFoundError('Attachment not found');
  return attachment;
}

/**
 * M5 §4 — requests (or re-requests) extraction for one attachment. Never
 * auto-triggered (not on upload, not on page refresh/reopen) — always this
 * explicit manager action, gated by `quotes.manage` at the route layer the
 * same way onboarding gates its own extraction trigger by `onboarding.manage`
 * alone (no separate AI-specific capability).
 *
 * Re-requesting is only allowed while the attachment's existing extraction
 * (if any) has NO field a human has already reviewed (see isFieldReviewed) —
 * once a human has started acting on a result, a fresh AI run must never
 * silently clobber that work (M5 §5). Getting a genuinely new extraction
 * after that point means replacing the document (replaceAttachment), which
 * already creates a brand new attachment id and therefore a brand new,
 * independent extraction row — never this same one.
 */
export async function requestExtraction(
  prisma: PrismaClient,
  organisationId: string,
  actorUserId: string,
  quoteId: string,
  attachmentId: string,
) {
  const attachment = await getOwnedAttachmentForExtraction(prisma, organisationId, quoteId, attachmentId);

  const existing = await prisma.contractorQuoteExtraction.findUnique({
    where: { contractorQuoteAttachmentId: attachment.id },
    include: { fields: { include: { corrections: true } } },
  });

  if (existing && (existing.status === 'PENDING' || existing.status === 'PROCESSING')) {
    throw new ConflictError('An extraction is already in progress for this document');
  }
  if (existing && existing.fields.some(isFieldReviewed)) {
    throw new ConflictError(
      'This document has already been reviewed — replace the document to request a fresh extraction',
    );
  }

  const extraction = await prisma.$transaction(async (tx) => {
    if (existing) {
      await tx.contractorQuoteExtractedField.deleteMany({ where: { contractorQuoteExtractionId: existing.id } });
      return tx.contractorQuoteExtraction.update({
        where: { id: existing.id },
        data: {
          status: 'PENDING',
          requestedByUserId: actorUserId,
          requestedAt: new Date(),
          completedAt: null,
          failureReason: null,
          processingJobId: null,
        },
      });
    }
    return tx.contractorQuoteExtraction.create({
      data: {
        organisationId,
        contractorQuoteAttachmentId: attachment.id,
        contractorQuoteId: quoteId,
        status: 'PENDING',
        requestedByUserId: actorUserId,
      },
    });
  });

  await enqueueJob(prisma, {
    organisationId,
    jobType: 'CONTRACTOR_QUOTE_ATTACHMENT_EXTRACTION',
    idempotencyKey: `quote-attachment-extraction:${attachment.id}:${extraction.updatedAt.getTime()}`,
    payload: { contractorQuoteExtractionId: extraction.id },
  });

  await recordActivity(prisma, {
    organisationId,
    actorUserId,
    eventType: 'QUOTE_EXTRACTION_STARTED',
    entityType: 'ContractorQuote',
    entityId: quoteId,
    title: `AI extraction requested for document: ${attachment.fileName}`,
    metadata: { attachmentId: attachment.id, extractionId: extraction.id },
  });

  return extraction;
}

export async function getExtraction(prisma: PrismaClient, organisationId: string, quoteId: string, extractionId: string) {
  const extraction = await prisma.contractorQuoteExtraction.findFirst({
    where: { id: extractionId, organisationId, contractorQuoteId: quoteId },
    include: extractionInclude,
  });
  if (!extraction) throw new NotFoundError('Extraction not found');
  return extraction;
}

async function getOwnedField(prisma: PrismaClient, organisationId: string, quoteId: string, extractionId: string, fieldId: string) {
  const field = await prisma.contractorQuoteExtractedField.findFirst({
    where: { id: fieldId, organisationId, contractorQuoteExtractionId: extractionId },
    include: { extraction: { select: { contractorQuoteId: true } } },
  });
  if (!field || field.extraction.contractorQuoteId !== quoteId) throw new NotFoundError('Extracted field not found');
  return field;
}

/**
 * M5 §5 — a human correction. Appends the audit row FIRST, then updates
 * the field's own currentValue in the same transaction — mirrors
 * OnboardingExtractedField's correctField pattern exactly. Confidence is
 * forced to HIGH: a human has now explicitly confirmed this exact value.
 */
export async function correctField(
  prisma: PrismaClient,
  organisationId: string,
  actorUserId: string,
  quoteId: string,
  extractionId: string,
  fieldId: string,
  newValue: unknown,
  reason: string | undefined,
) {
  const field = await getOwnedField(prisma, organisationId, quoteId, extractionId, fieldId);

  const updated = await prisma.$transaction(async (tx) => {
    await tx.contractorQuoteFieldCorrection.create({
      data: {
        fieldId: field.id,
        organisationId,
        previousValue: field.currentValue as Prisma.InputJsonValue,
        newValue: newValue as Prisma.InputJsonValue,
        correctedByUserId: actorUserId,
        reason: reason ?? null,
      },
    });
    return tx.contractorQuoteExtractedField.update({
      where: { id: field.id },
      data: {
        currentValue: newValue as Prisma.InputJsonValue,
        confidence: 'HIGH',
        confidenceScore: 1,
      },
    });
  });

  await recordActivity(prisma, {
    organisationId,
    actorUserId,
    eventType: 'QUOTE_EXTRACTED_FIELD_CORRECTED',
    entityType: 'ContractorQuote',
    entityId: quoteId,
    title: `Extracted field corrected: ${field.fieldPath}`,
    description: reason ?? null,
    metadata: { extractionId, fieldId },
  });

  const maintenanceRequestId = await resolveMaintenanceRequestIdForQuote(prisma, quoteId);
  if (maintenanceRequestId) await markComparisonsStaleForMaintenanceRequest(prisma, maintenanceRequestId);

  return updated;
}

/** M5 §5 — a human explicitly confirming an extracted value is correct as
 * extracted, with no change needed. Idempotent: accepting an
 * already-accepted field just restamps who/when. */
export async function acceptField(
  prisma: PrismaClient,
  organisationId: string,
  actorUserId: string,
  quoteId: string,
  extractionId: string,
  fieldId: string,
) {
  const field = await getOwnedField(prisma, organisationId, quoteId, extractionId, fieldId);

  const updated = await prisma.contractorQuoteExtractedField.update({
    where: { id: field.id },
    data: { acceptedAt: new Date(), acceptedByUserId: actorUserId },
  });

  await recordActivity(prisma, {
    organisationId,
    actorUserId,
    eventType: 'QUOTE_EXTRACTED_FIELD_ACCEPTED',
    entityType: 'ContractorQuote',
    entityId: quoteId,
    title: `Extracted field accepted: ${field.fieldPath}`,
    metadata: { extractionId, fieldId },
  });

  const maintenanceRequestId = await resolveMaintenanceRequestIdForQuote(prisma, quoteId);
  if (maintenanceRequestId) await markComparisonsStaleForMaintenanceRequest(prisma, maintenanceRequestId);

  return updated;
}

/** fieldPath -> the ContractorQuote column it can be promoted onto, and how
 * to coerce the field's JSON currentValue into that column's type.
 * Deliberately a small subset of quotationAiInterpreterContract's fields —
 * contractorName/currencyCode/gstTreatment/lineItems/
 * materialsAndSpecifications/paymentTerms/conditionsAndAssumptions/
 * licenceClaims/insuranceClaims/contractorAbn have no corresponding
 * ContractorQuote column and stay comparison/informational-only (M5 §6);
 * promoting a contractor's ABN onto a contractor record is explicitly out
 * of scope here too (M5 §3 — "existing contractor ABN records are not
 * automatically overwritten"), so contractorAbn is never in this map. */
const PROMOTABLE_FIELDS = [
  'totalAmount',
  'amountExclGst',
  'gstAmount',
  'quotationReference',
  'quotationDate',
  'validUntil',
  'scopeOfWork',
  'inclusions',
  'exclusions',
  'warrantyInfo',
  'estimatedDuration',
] as const;

function parseDateOrThrow(fieldPath: string, value: unknown): Date {
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) {
    throw new ConflictError(`Accepted field "${fieldPath}" is not a valid date: ${String(value)}`);
  }
  return date;
}

function coercePromotedValue(fieldPath: (typeof PROMOTABLE_FIELDS)[number], value: unknown): string | number | Date {
  switch (fieldPath) {
    case 'totalAmount':
    case 'amountExclGst':
    case 'gstAmount':
      return Number(value);
    case 'quotationDate':
    case 'validUntil':
      return parseDateOrThrow(fieldPath, value);
    case 'inclusions':
    case 'exclusions':
      return Array.isArray(value) ? value.join('; ') : String(value);
    default:
      return String(value);
  }
}

function normaliseForCompare(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Prisma.Decimal) return value.toNumber().toFixed(2);
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === 'number') return value.toFixed(2);
  return String(value).trim();
}

/**
 * M5 §5/§6 — promotes every ACCEPTED (never merely extracted/AI-only)
 * field from one extraction onto the quote's own commercial fields.
 * Reuses QuotesService.reviseQuote wholesale rather than mutating the
 * quote in place: that is the existing, already-tested mechanism for "a
 * quote's commercial terms changed," including the supersede-and-repoint-
 * the-work-order and M3 approval-invalidation behaviour — a second,
 * parallel path here would be exactly the kind of independent subsystem
 * the client's spec says not to build.
 *
 * Every current, non-promoted field is carried forward unchanged (never
 * omitted) — reviseQuote creates a brand new row from this input, so
 * leaving out a field would silently clear it, not merely leave it
 * untouched. reviseQuote is skipped entirely (no new quote revision, no
 * approval invalidation) when the accepted fields turn out to match the
 * quote's existing values exactly — satisfies "do not invalidate an
 * approval merely because an AI analysis was generated without changing
 * the approved commercial information" (M5 §5).
 */
export async function promoteToQuote(
  prisma: PrismaClient,
  organisationId: string,
  actorUserId: string,
  quoteId: string,
  extractionId: string,
) {
  const extraction = await prisma.contractorQuoteExtraction.findFirst({
    where: { id: extractionId, organisationId, contractorQuoteId: quoteId },
    include: { fields: true },
  });
  if (!extraction) throw new NotFoundError('Extraction not found');
  if (extraction.status === 'SUPERSEDED') {
    // M5 §5 — the document this extraction read has since been replaced
    // (quote-extraction-lifecycle.ts's supersedeExtractionIfExists); its
    // fields must never be promoted onto the quote's current commercial
    // terms, however "accepted" they were against the document that is no
    // longer attached.
    throw new ConflictError(
      'This extraction has been superseded by a replacement document and can no longer be promoted',
    );
  }

  const quote = await prisma.contractorQuote.findFirst({ where: { id: quoteId, organisationId } });
  if (!quote) throw new NotFoundError('Quote not found');

  const merged: Record<string, unknown> = {
    amount: quote.amount?.toNumber() ?? null,
    description: quote.description,
    proposedStartAt: quote.proposedStartAt,
    estimatedDuration: quote.estimatedDuration,
    inclusions: quote.inclusions,
    exclusions: quote.exclusions,
    warrantyInfo: quote.warrantyInfo,
    amountExclGst: quote.amountExclGst?.toNumber() ?? null,
    gstAmount: quote.gstAmount?.toNumber() ?? null,
    quotationReference: quote.quotationReference,
    quotationDate: quote.quotationDate,
    validUntil: quote.validUntil,
    managerNotes: quote.managerNotes,
  };
  const current = { ...merged };

  const fieldPathToColumn: Record<(typeof PROMOTABLE_FIELDS)[number], string> = {
    totalAmount: 'amount',
    amountExclGst: 'amountExclGst',
    gstAmount: 'gstAmount',
    quotationReference: 'quotationReference',
    quotationDate: 'quotationDate',
    validUntil: 'validUntil',
    scopeOfWork: 'description',
    inclusions: 'inclusions',
    exclusions: 'exclusions',
    warrantyInfo: 'warrantyInfo',
    estimatedDuration: 'estimatedDuration',
  };

  const promotedFieldIds: string[] = [];
  for (const field of extraction.fields) {
    if (field.acceptedAt === null) continue; // never promote an AI-only, unreviewed value
    if (!(PROMOTABLE_FIELDS as readonly string[]).includes(field.fieldPath)) continue;
    const column = fieldPathToColumn[field.fieldPath as (typeof PROMOTABLE_FIELDS)[number]];
    if (field.currentValue === null || field.currentValue === undefined) continue;
    merged[column] = coercePromotedValue(field.fieldPath as (typeof PROMOTABLE_FIELDS)[number], field.currentValue);
    promotedFieldIds.push(field.id);
  }

  const changed = Object.keys(merged).some((key) => normaliseForCompare(merged[key]) !== normaliseForCompare(current[key]));
  if (!changed) {
    return { quote, promoted: false as const };
  }
  if (merged.amount === null || merged.amount === undefined || !(Number(merged.amount) > 0)) {
    throw new ConflictError('A quote must have a positive amount before it can be promoted with extracted fields');
  }
  if (merged.amountExclGst != null && merged.gstAmount != null) {
    const sum = Math.round((Number(merged.amountExclGst) + Number(merged.gstAmount)) * 100);
    if (sum !== Math.round(Number(merged.amount) * 100)) {
      throw new ConflictError('Accepted amount excluding GST plus GST amount must equal the accepted total amount');
    }
  }

  const quotesService = new QuotesService(prisma);
  const revised = await quotesService.reviseQuote(organisationId, actorUserId, quoteId, merged as unknown as ReviseQuoteInput);

  await recordActivity(prisma, {
    organisationId,
    actorUserId,
    eventType: 'QUOTE_EXTRACTED_FIELD_PROMOTED',
    entityType: 'ContractorQuote',
    entityId: quoteId,
    title: `Extracted quotation fields promoted to a new quote revision`,
    metadata: { extractionId, promotedFieldIds, newQuoteId: revised.id },
  });

  return { quote: revised, promoted: true as const };
}

/** The extraction job's actual handler — registered under
 * CONTRACTOR_QUOTE_ATTACHMENT_EXTRACTION, same shape/guarantees as
 * createExtractionJobHandler in onboarding-extraction.service.ts. */
export function createQuoteExtractionJobHandler(prisma: PrismaClient) {
  async function run(payload: unknown) {
    const { contractorQuoteExtractionId } = payload as { contractorQuoteExtractionId: string };
    const extraction = await prisma.contractorQuoteExtraction.findUnique({
      where: { id: contractorQuoteExtractionId },
      include: { attachment: true },
    });
    if (!extraction || extraction.attachment.status !== 'ACTIVE') {
      return { skipped: true, reason: 'extraction or its attachment no longer exists/active' };
    }

    await prisma.contractorQuoteExtraction.update({
      where: { id: extraction.id },
      data: { status: 'PROCESSING' },
    });

    const { fields, status } = await extractQuotationFields(prisma, extraction.attachment, extraction.requestedByUserId);

    // M5 §5 — extractQuotationFields (OCR + AI) can take long enough for a
    // concurrent document replacement to supersede this very extraction
    // (quote-extraction-lifecycle.ts's supersedeExtractionIfExists) while
    // it was running. The guarded updateMany below is the atomicity
    // boundary: it only flips PENDING/PROCESSING -> COMPLETED/
    // REQUIRES_REVIEW, so if a concurrent replace already committed
    // SUPERSEDED first, this matches zero rows and the transaction skips
    // writing fields entirely — a stale result must never attach itself
    // to (or resurrect) an extraction tied to a document that is no
    // longer the active one on the quote.
    const wroteCompletion = await prisma.$transaction(async (tx) => {
      const guarded = await tx.contractorQuoteExtraction.updateMany({
        where: { id: extraction.id, status: { not: 'SUPERSEDED' } },
        data: { status, completedAt: new Date() },
      });
      if (guarded.count === 0) return false;

      for (const field of fields) {
        await tx.contractorQuoteExtractedField.create({
          data: {
            organisationId: extraction.organisationId,
            contractorQuoteExtractionId: extraction.id,
            fieldPath: field.fieldPath,
            value: field.value === null || field.value === undefined ? Prisma.JsonNull : (field.value as Prisma.InputJsonValue),
            currentValue: field.value === null || field.value === undefined ? Prisma.JsonNull : (field.value as Prisma.InputJsonValue),
            confidenceScore: field.confidenceScore,
            confidence: field.confidence,
            sourceType: field.sourceType,
            sourcePage: field.sourcePage,
            evidence: field.evidence,
            extractionMethod: field.extractionMethod,
          },
        });
      }
      return true;
    });

    if (!wroteCompletion) {
      return { status: 'SUPERSEDED', fieldCount: 0, skipped: true };
    }

    await recordActivity(prisma, {
      organisationId: extraction.organisationId,
      actorUserId: null,
      eventType: 'QUOTE_EXTRACTION_COMPLETED',
      entityType: 'ContractorQuote',
      entityId: extraction.contractorQuoteId,
      title: `${extraction.attachment.fileName} extraction ${status === 'COMPLETED' ? 'completed' : 'completed with items needing review'}`,
      metadata: { extractionId: extraction.id, fieldCount: fields.length },
    });

    const maintenanceRequestId = await resolveMaintenanceRequestIdForQuote(prisma, extraction.contractorQuoteId);
    if (maintenanceRequestId) await markComparisonsStaleForMaintenanceRequest(prisma, maintenanceRequestId);

    return { status, fieldCount: fields.length };
  }

  async function onFinalFailure(payload: unknown, lastError: string) {
    const { contractorQuoteExtractionId } = payload as { contractorQuoteExtractionId: string };
    const extraction = await prisma.contractorQuoteExtraction.findUnique({ where: { id: contractorQuoteExtractionId } });
    if (!extraction) return;
    await prisma.contractorQuoteExtraction.update({
      where: { id: extraction.id },
      data: { status: 'FAILED', failureReason: lastError },
    });
    await recordActivity(prisma, {
      organisationId: extraction.organisationId,
      actorUserId: null,
      eventType: 'QUOTE_EXTRACTION_FAILED',
      entityType: 'ContractorQuote',
      entityId: extraction.contractorQuoteId,
      title: `Document extraction failed: ${lastError}`,
      metadata: { extractionId: extraction.id },
    });
  }

  return { run, onFinalFailure };
}
