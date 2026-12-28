import { Prisma, type PrismaClient, type WorkOrderAttachment } from '@prisma/client';
import { env } from '../../config/env.js';
import { getObjectBytes } from '../../lib/s3.js';
import { recordActivity } from '../activity/activity.js';
import { deriveConfidence } from '../onboarding/processing/extraction/confidence.js';
import { flattenRawInterpretation, pageConfidence } from '../onboarding/processing/extraction/extraction.types.js';
import { interpretDocument } from '../onboarding/processing/extraction/ai-interpreter.js';
import { PdfOcrExtractionProvider } from '../property-documents/providers/pdf-ocr-extraction.provider.js';
import { extractAbnFields, type WrittenExtractedField } from '../quotes/quote-extraction-worker.js';
import { assertWithinInvoiceExtractionBudget, INVOICE_EXTRACTION_AUDIT_RESOURCE_TYPE } from './invoice-extraction.budget.js';
import { invoiceAiInterpreterContract } from './invoice-extraction.contract.js';

/**
 * M7 — maintenance-m7-architecture-design.md §17 (client §7). The
 * WORK_ORDER_INVOICE_EXTRACTION job: OCR → deterministic ABN pre-pass on
 * the raw text → AI interpretation of the REDACTED text (interpretDocument:
 * same provider, redaction, audit and budget hooks as quote extraction).
 *
 * AI guarantee (§17.3, asserted by test/integration/m7-ai-guarantees.test.ts):
 * this module writes ONLY WorkOrderInvoiceExtraction /
 * WorkOrderInvoiceExtractedField rows and activity. It imports nothing from
 * supplier invoices, payments, purchase commitments, the ledger or work
 * order invoices — it cannot approve, post, consume, release, pay or touch
 * supplier banking details.
 */

const extractionProvider = new PdfOcrExtractionProvider();

type Page = { pageNumber: number; text: string; confidence: number; method: 'PDF_TEXT' | 'OCR' };

async function interpretInvoice(
  prisma: PrismaClient,
  attachment: WorkOrderAttachment,
  requestedByUserId: string,
  pages: Page[],
  engine: string,
): Promise<WrittenExtractedField[]> {
  const raw = (await interpretDocument(prisma, {
    organisationId: attachment.organisationId,
    uploadedByUserId: requestedByUserId,
    pages,
    promptHints: invoiceAiInterpreterContract.promptHints,
    schemaInstruction: invoiceAiInterpreterContract.schemaInstruction,
    rawSchema: invoiceAiInterpreterContract.rawSchema,
    targetResource: { resourceType: INVOICE_EXTRACTION_AUDIT_RESOURCE_TYPE, resourceId: attachment.id },
    assertWithinBudget: () => assertWithinInvoiceExtractionBudget(prisma, { attachmentId: attachment.id, workOrderId: attachment.workOrderId }),
  })) as { lineItems?: Array<Record<string, unknown>> } & Record<string, unknown>;

  const { lineItems, ...scalars } = raw;
  const method = `ai-interpreter:${engine}`;
  const fields: WrittenExtractedField[] = flattenRawInterpretation(scalars).map((f) => {
    const sourcePage = pages.find((p) => p.pageNumber === f.pageNumber);
    return {
      fieldPath: f.fieldPath,
      value: f.value,
      ...deriveConfidence({ present: f.value !== null && f.value !== undefined, pageConfidence: pageConfidence(pages, f.pageNumber) }),
      sourceType: sourcePage?.method ?? 'AI_INTERPRETATION',
      sourcePage: f.pageNumber,
      evidence: null,
      extractionMethod: method,
    };
  });

  // One `lineItems` field holding the row array (the shape
  // invoice-matching.ts reads); confidence from the first row's page.
  if (Array.isArray(lineItems) && lineItems.length > 0) {
    const firstPage = (lineItems[0]?.pageNumber as number | null | undefined) ?? null;
    fields.push({
      fieldPath: 'lineItems',
      value: lineItems.map((row) => ({
        description: row.description ?? null,
        quantity: row.quantity ?? null,
        amountExclGst: row.amountExclGst ?? null,
        gstAmount: row.gstAmount ?? null,
        amount: row.amount ?? null,
        pageNumber: row.pageNumber ?? null,
      })),
      ...deriveConfidence({ present: true, pageConfidence: pageConfidence(pages, firstPage) }),
      sourceType: pages.find((p) => p.pageNumber === firstPage)?.method ?? 'AI_INTERPRETATION',
      sourcePage: firstPage,
      evidence: null,
      extractionMethod: method,
    });
  }
  return fields;
}

/** Reads one invoice document and returns its fields; writes nothing. */
export async function extractInvoiceFields(
  prisma: PrismaClient,
  attachment: WorkOrderAttachment,
  requestedByUserId: string,
): Promise<{ fields: WrittenExtractedField[]; status: 'COMPLETED' | 'REQUIRES_REVIEW' }> {
  const bytes = await getObjectBytes(attachment.storageKey);
  const extraction = await extractionProvider.extract(bytes, env.DOCUMENT_ANALYSIS_MAX_PAGES);
  const abnFields = extractAbnFields(extraction.pages, 'supplierAbn');
  const aiFields = await interpretInvoice(prisma, attachment, requestedByUserId, extraction.pages, extraction.engine);
  const fields = [...abnFields, ...aiFields];
  const distinctAbns = new Set(abnFields.map((f) => f.value)).size;
  const total = fields.find((f) => f.fieldPath === 'totalAmount');
  const status = distinctAbns > 1 || !total || total.value === null || total.value === undefined ? 'REQUIRES_REVIEW' : 'COMPLETED';
  return { fields, status };
}

/** Registered under WORK_ORDER_INVOICE_EXTRACTION in onboarding-job-scheduler.ts. */
export function createWorkOrderInvoiceExtractionJobHandler(prisma: PrismaClient) {
  async function run(payload: unknown) {
    const { workOrderInvoiceExtractionId } = payload as { workOrderInvoiceExtractionId: string };
    const extraction = await prisma.workOrderInvoiceExtraction.findUnique({
      where: { id: workOrderInvoiceExtractionId },
      include: { attachment: true },
    });
    if (!extraction || extraction.attachment.status !== 'ACTIVE' || extraction.status === 'SUPERSEDED') {
      return { skipped: true, reason: 'extraction or its invoice document is no longer active' };
    }
    await prisma.workOrderInvoiceExtraction.update({ where: { id: extraction.id }, data: { status: 'PROCESSING' } });

    const { fields, status } = await extractInvoiceFields(prisma, extraction.attachment, extraction.requestedByUserId);

    const wrote = await prisma.$transaction(async (tx) => {
      const guarded = await tx.workOrderInvoiceExtraction.updateMany({
        where: { id: extraction.id, status: { in: ['PENDING', 'PROCESSING'] } },
        data: { status, completedAt: new Date(), failureReason: null },
      });
      if (guarded.count === 0) return false;
      for (const field of fields) {
        const json = field.value === null || field.value === undefined ? Prisma.JsonNull : (field.value as Prisma.InputJsonValue);
        await tx.workOrderInvoiceExtractedField.create({
          data: {
            organisationId: extraction.organisationId,
            workOrderInvoiceExtractionId: extraction.id,
            fieldPath: field.fieldPath,
            value: json,
            currentValue: json,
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
    if (!wrote) return { status: 'SUPERSEDED', fieldCount: 0, skipped: true };

    await recordActivity(prisma, {
      organisationId: extraction.organisationId,
      propertyId: extraction.attachment.propertyId,
      actorUserId: null,
      eventType: 'WORK_ORDER_INVOICE_EXTRACTION_COMPLETED',
      entityType: 'WorkOrder',
      entityId: extraction.workOrderId,
      title: `${extraction.attachment.fileName} extraction ${status === 'COMPLETED' ? 'completed' : 'completed with items needing review'}`,
      metadata: { extractionId: extraction.id, attachmentId: extraction.attachmentId, fieldCount: fields.length },
    });
    return { status, fieldCount: fields.length };
  }

  async function onFinalFailure(payload: unknown, lastError: string) {
    const { workOrderInvoiceExtractionId } = payload as { workOrderInvoiceExtractionId: string };
    const extraction = await prisma.workOrderInvoiceExtraction.findUnique({
      where: { id: workOrderInvoiceExtractionId },
      include: { attachment: { select: { propertyId: true } } },
    });
    if (!extraction) return;
    await prisma.workOrderInvoiceExtraction.update({ where: { id: extraction.id }, data: { status: 'FAILED', failureReason: lastError } });
    await recordActivity(prisma, {
      organisationId: extraction.organisationId,
      propertyId: extraction.attachment.propertyId,
      actorUserId: null,
      eventType: 'WORK_ORDER_INVOICE_EXTRACTION_FAILED',
      entityType: 'WorkOrder',
      entityId: extraction.workOrderId,
      title: `Invoice extraction failed: ${lastError}`,
      metadata: { extractionId: extraction.id, attachmentId: extraction.attachmentId },
    });
  }

  return { run, onFinalFailure };
}
