import { Prisma, type PrismaClient } from '@prisma/client';
import { ConflictError, GovernanceErrorCode, NotFoundError, ValidationError } from '../../errors/AppError.js';
import type { AuthContext } from '../../middlewares/auth.middleware.js';
import { recordActivity } from '../activity/activity.js';
import { enqueueJob } from '../onboarding/processing/job-runner.js';
import { evaluateInvoiceMatch, type InvoiceMatchEvaluation, type MatchOverrides } from './invoice-matching.js';
import { isFinanciallyClosed } from './work-order-attachments.service.js';
import { updateWorkOrderInvoiceSchema } from './work-order-invoices.schemas.js';
import { WorkOrderInvoiceService } from './work-order-invoices.service.js';

/**
 * M7 — maintenance-m7-architecture-design.md §17 (client §7). Staff-side
 * invoice extraction: request (enqueue the ProcessingJob), read, correct,
 * accept, and apply accepted values to a DRAFT invoice. Mirrors
 * quote-extraction.service.ts. Every method is reached only through an
 * authenticated route gated by financials.manage / financials.view — AI
 * output reaches a SupplierInvoice only when a human applies accepted
 * fields, and even then only as DRAFT data that must still pass matching
 * and a separate financials.approve approval.
 *
 * Adjusted (B3b): a human correction also stamps acceptedAt/acceptedBy — a
 * corrected value IS the human-confirmed value, and invoice-matching.ts
 * (B3a) reads accepted fields only.
 */

const MONEY = /^\d{1,10}(\.\d{1,2})?$/;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

const extractionInclude = {
  requestedBy: { select: { id: true, firstName: true, lastName: true } },
  fields: {
    include: {
      acceptedBy: { select: { id: true, firstName: true, lastName: true } },
      corrections: { orderBy: { correctedAt: 'asc' as const }, include: { correctedBy: { select: { id: true, firstName: true, lastName: true } } } },
    },
    orderBy: { fieldPath: 'asc' as const },
  },
} satisfies Prisma.WorkOrderInvoiceExtractionInclude;
type ExtractionRow = Prisma.WorkOrderInvoiceExtractionGetPayload<{ include: typeof extractionInclude }>;

function isFieldReviewed(field: { acceptedAt: Date | null; corrections: unknown[] }): boolean {
  return field.acceptedAt !== null || field.corrections.length > 0;
}

export function extractionView(row: ExtractionRow) {
  return {
    id: row.id,
    workOrderId: row.workOrderId,
    attachmentId: row.attachmentId,
    status: row.status,
    requestedBy: row.requestedBy,
    requestedAt: row.requestedAt.toISOString(),
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
    failureReason: row.failureReason,
    fields: row.fields.map((f) => ({
      id: f.id,
      fieldPath: f.fieldPath,
      value: f.value,
      currentValue: f.currentValue,
      confidence: f.confidence,
      confidenceScore: f.confidenceScore.toFixed(2),
      sourceType: f.sourceType,
      sourcePage: f.sourcePage,
      evidence: f.evidence,
      extractionMethod: f.extractionMethod,
      acceptedAt: f.acceptedAt ? f.acceptedAt.toISOString() : null,
      acceptedBy: f.acceptedBy,
      reviewed: isFieldReviewed(f),
      corrections: f.corrections.map((c) => ({
        id: c.id,
        previousValue: c.previousValue,
        newValue: c.newValue,
        reason: c.reason,
        correctedBy: c.correctedBy,
        correctedAt: c.correctedAt.toISOString(),
      })),
    })),
  };
}

function asString(v: unknown): string | null {
  return typeof v === 'string' || typeof v === 'number' ? String(v).trim() : null;
}

function asMoney(fieldPath: string, v: unknown): string {
  const s = asString(v)?.replace(/[,$\s]/g, '') ?? '';
  let out: string;
  try {
    out = new Prisma.Decimal(s).toDecimalPlaces(2).toFixed(2);
  } catch {
    throw new ValidationError(`Accepted field "${fieldPath}" is not an amount: ${String(v)}`, { fieldPath });
  }
  if (!MONEY.test(out)) throw new ValidationError(`Accepted field "${fieldPath}" is not a valid amount: ${String(v)}`, { fieldPath });
  return out;
}

function asDate(fieldPath: string, v: unknown): string {
  const s = asString(v) ?? '';
  if (DATE_ONLY.test(s)) return s;
  const parsed = new Date(s);
  if (!s || Number.isNaN(parsed.getTime())) {
    throw new ValidationError(`Accepted field "${fieldPath}" is not a date: ${String(v)}`, { fieldPath });
  }
  return parsed.toISOString().slice(0, 10);
}

/** Current values (accepted or not) as match overrides — the "suggested
 * match" preview of what the extracted document says. */
function overridesFrom(fields: Array<{ fieldPath: string; currentValue: unknown }>): MatchOverrides {
  const byPath = new Map<string, unknown[]>();
  for (const f of fields) byPath.set(f.fieldPath, [...(byPath.get(f.fieldPath) ?? []), f.currentValue]);
  const one = (p: string) => {
    const values = byPath.get(p) ?? [];
    const distinct = [...new Set(values.map((v) => asString(v)).filter((v): v is string => v !== null))];
    return distinct.length === 1 ? distinct[0]! : null;
  };
  const lines = byPath.get('lineItems')?.[0];
  return {
    extracted: {
      workOrderReference: one('workOrderReference'),
      supplierAbn: one('supplierAbn'),
      subtotal: one('subtotal'),
      gstAmount: one('gstAmount'),
      totalAmount: one('totalAmount'),
      lines: Array.isArray(lines) ? (lines as NonNullable<NonNullable<MatchOverrides['extracted']>['lines']>) : null,
    },
  };
}

export class InvoiceExtractionService {
  private readonly invoices: WorkOrderInvoiceService;

  constructor(private readonly prisma: PrismaClient) {
    this.invoices = new WorkOrderInvoiceService(prisma);
  }

  private async ownedDocument(organisationId: string, workOrderId: string, attachmentId: string) {
    const workOrder = await this.prisma.workOrder.findFirst({ where: { id: workOrderId, organisationId }, select: { id: true, propertyId: true, spaceId: true } });
    if (!workOrder) throw new NotFoundError('Work order not found');
    const attachment = await this.prisma.workOrderAttachment.findFirst({
      where: { id: attachmentId, workOrderId, organisationId, kind: 'SUPPLIER_INVOICE' },
    });
    if (!attachment) throw new NotFoundError('Invoice document not found');
    return { workOrder, attachment };
  }

  private async load(extractionId: string) {
    return this.prisma.workOrderInvoiceExtraction.findUniqueOrThrow({ where: { id: extractionId }, include: extractionInclude });
  }

  /** POST …/invoice-documents/:attachmentId/extraction. The AI gate runs in
   * the controller first (same availability rule as quote extraction). */
  /** `assertAvailable` (the AI availability gate) runs only once the work
   * order and document are proven to belong to the caller's organisation, so
   * another organisation still gets the uniform 404 rather than a 503. */
  async request(
    organisationId: string,
    auth: AuthContext,
    workOrderId: string,
    attachmentId: string,
    assertAvailable: () => Promise<void> = async () => undefined,
  ) {
    const { workOrder, attachment } = await this.ownedDocument(organisationId, workOrderId, attachmentId);
    await assertAvailable();
    if (attachment.status !== 'ACTIVE') throw new ConflictError('This invoice document was rejected and cannot be extracted.');
    if (await isFinanciallyClosed(this.prisma, workOrderId)) {
      throw new ConflictError('This work order is financially closed.', undefined, GovernanceErrorCode.WORK_ORDER_FINANCIALLY_CLOSED);
    }
    const existing = await this.prisma.workOrderInvoiceExtraction.findUnique({
      where: { attachmentId },
      include: { fields: { include: { corrections: true } } },
    });
    if (existing && (existing.status === 'PENDING' || existing.status === 'PROCESSING')) {
      throw new ConflictError('An extraction is already in progress for this invoice document.');
    }
    if (existing && existing.fields.some(isFieldReviewed)) {
      throw new ConflictError('This invoice document has already been reviewed — upload a new document to request a fresh extraction.');
    }
    const extraction = await this.prisma.$transaction(async (tx) => {
      if (existing) {
        await tx.workOrderInvoiceExtractedField.deleteMany({ where: { workOrderInvoiceExtractionId: existing.id } });
        return tx.workOrderInvoiceExtraction.update({
          where: { id: existing.id },
          data: { status: 'PENDING', requestedByUserId: auth.userId, requestedAt: new Date(), completedAt: null, failureReason: null, processingJobId: null },
        });
      }
      return tx.workOrderInvoiceExtraction.create({
        data: { organisationId, workOrderId, attachmentId, status: 'PENDING', requestedByUserId: auth.userId },
      });
    });
    const job = await enqueueJob(this.prisma, {
      organisationId,
      jobType: 'WORK_ORDER_INVOICE_EXTRACTION',
      idempotencyKey: `wo-invoice-extraction:${attachmentId}:${extraction.requestedAt.getTime()}`,
      payload: { workOrderInvoiceExtractionId: extraction.id },
      maxAttempts: 3,
    });
    await this.prisma.workOrderInvoiceExtraction.update({ where: { id: extraction.id }, data: { processingJobId: job.id } });
    await recordActivity(this.prisma, {
      organisationId,
      propertyId: workOrder.propertyId,
      spaceId: workOrder.spaceId,
      actorUserId: auth.userId,
      eventType: 'WORK_ORDER_INVOICE_EXTRACTION_STARTED',
      entityType: 'WorkOrder',
      entityId: workOrderId,
      title: `AI extraction requested for invoice document: ${attachment.fileName}`,
      metadata: { attachmentId, extractionId: extraction.id },
    });
    return extractionView(await this.load(extraction.id));
  }

  /** GET …/extraction — the extraction (or null) and, when the document is
   * an invoice's source document, the suggested match on extracted values. */
  async get(organisationId: string, workOrderId: string, attachmentId: string) {
    await this.ownedDocument(organisationId, workOrderId, attachmentId);
    const row = await this.prisma.workOrderInvoiceExtraction.findUnique({ where: { attachmentId }, include: extractionInclude });
    let suggestedMatch: InvoiceMatchEvaluation | null = null;
    let invoiceId: string | null = null;
    if (row && row.fields.length > 0) {
      const match = await this.prisma.workOrderInvoiceMatch.findFirst({
        where: { workOrderId, invoiceDocumentId: attachmentId, status: { notIn: ['UNLINKED', 'REJECTED'] } },
        select: { supplierInvoiceId: true },
      });
      if (match) {
        invoiceId = match.supplierInvoiceId;
        suggestedMatch = await evaluateInvoiceMatch(this.prisma, {
          organisationId,
          workOrderId,
          invoiceId: match.supplierInvoiceId,
          overrides: overridesFrom(row.fields),
        });
      }
    }
    return { attachmentId, invoiceId, extraction: row ? extractionView(row) : null, suggestedMatch };
  }

  private async ownedField(organisationId: string, workOrderId: string, attachmentId: string, fieldId: string) {
    await this.ownedDocument(organisationId, workOrderId, attachmentId);
    const field = await this.prisma.workOrderInvoiceExtractedField.findFirst({
      where: { id: fieldId, organisationId, extraction: { attachmentId, workOrderId } },
      include: { extraction: { select: { id: true, status: true } } },
    });
    if (!field) throw new NotFoundError('Extracted field not found');
    if (await isFinanciallyClosed(this.prisma, workOrderId)) {
      throw new ConflictError('This work order is financially closed.', undefined, GovernanceErrorCode.WORK_ORDER_FINANCIALLY_CLOSED);
    }
    return field;
  }

  /** PATCH …/extraction/fields/:fieldId — append-only correction row, then
   * the field's currentValue (confidence HIGH, accepted by the corrector). */
  async correctField(organisationId: string, auth: AuthContext, workOrderId: string, attachmentId: string, fieldId: string, value: unknown, reason?: string) {
    const field = await this.ownedField(organisationId, workOrderId, attachmentId, fieldId);
    await this.prisma.$transaction(async (tx) => {
      await tx.workOrderInvoiceFieldCorrection.create({
        data: {
          fieldId: field.id,
          organisationId,
          previousValue: (field.currentValue ?? Prisma.JsonNull) as Prisma.InputJsonValue,
          newValue: (value ?? Prisma.JsonNull) as Prisma.InputJsonValue,
          correctedByUserId: auth.userId,
          reason: reason ?? null,
        },
      });
      await tx.workOrderInvoiceExtractedField.update({
        where: { id: field.id },
        data: {
          currentValue: (value ?? Prisma.JsonNull) as Prisma.InputJsonValue,
          confidence: 'HIGH',
          confidenceScore: 1,
          acceptedAt: new Date(),
          acceptedByUserId: auth.userId,
        },
      });
    });
    return extractionView(await this.load(field.extraction.id));
  }

  /** POST …/extraction/fields/:fieldId/accept — idempotent restamp. */
  async acceptField(organisationId: string, auth: AuthContext, workOrderId: string, attachmentId: string, fieldId: string) {
    const field = await this.ownedField(organisationId, workOrderId, attachmentId, fieldId);
    await this.prisma.workOrderInvoiceExtractedField.update({
      where: { id: field.id },
      data: { acceptedAt: new Date(), acceptedByUserId: auth.userId },
    });
    return extractionView(await this.load(field.extraction.id));
  }

  /**
   * POST /work-orders/:id/invoices/:invoiceId/apply-extraction — copies only
   * ACCEPTED values onto the DRAFT invoice through WorkOrderInvoiceService
   * .update (same locks, duplicate checks and re-evaluation as a manual
   * edit). Accepted line items become match input via the invoice document's
   * extraction. Refused when the invoice is not DRAFT (INVOICE_NOT_DRAFT).
   */
  async apply(organisationId: string, auth: AuthContext, workOrderId: string, invoiceId: string, extractionId: string) {
    const extraction = await this.prisma.workOrderInvoiceExtraction.findFirst({
      where: { id: extractionId, organisationId, workOrderId },
      include: { fields: true },
    });
    if (!extraction) throw new NotFoundError('Extraction not found');
    if (extraction.status !== 'COMPLETED' && extraction.status !== 'REQUIRES_REVIEW') {
      throw new ConflictError(`This extraction is ${extraction.status.toLowerCase()} and cannot be applied.`);
    }
    const match = await this.prisma.workOrderInvoiceMatch.findFirst({ where: { workOrderId, supplierInvoiceId: invoiceId, organisationId } });
    if (!match) throw new NotFoundError('Work order invoice not found');
    if (match.status !== 'DRAFT') {
      throw new ConflictError('Extracted values can only be applied to a DRAFT invoice.', undefined, GovernanceErrorCode.INVOICE_NOT_DRAFT);
    }
    if (match.invoiceDocumentId && match.invoiceDocumentId !== extraction.attachmentId) {
      throw new ConflictError('This extraction belongs to a different invoice document than the one attached to this invoice.');
    }

    const accepted = new Map<string, unknown>();
    for (const f of extraction.fields) {
      if (f.acceptedAt === null || f.currentValue === null) continue;
      if (accepted.has(f.fieldPath) && JSON.stringify(accepted.get(f.fieldPath)) !== JSON.stringify(f.currentValue)) {
        throw new ConflictError(`More than one accepted value for "${f.fieldPath}" — correct the extraction so only one remains.`);
      }
      accepted.set(f.fieldPath, f.currentValue);
    }
    const patch: Record<string, unknown> = {};
    if (accepted.has('invoiceNumber')) patch.invoiceNumber = asString(accepted.get('invoiceNumber'));
    if (accepted.has('invoiceDate')) patch.invoiceDate = asDate('invoiceDate', accepted.get('invoiceDate'));
    if (accepted.has('dueDate')) patch.dueDate = asDate('dueDate', accepted.get('dueDate'));
    if (accepted.has('subtotal')) patch.amount = asMoney('subtotal', accepted.get('subtotal'));
    if (accepted.has('gstAmount')) patch.gstAmount = asMoney('gstAmount', accepted.get('gstAmount'));
    if (accepted.has('currencyCode')) patch.declaredCurrencyCode = asString(accepted.get('currencyCode'));
    if (!match.invoiceDocumentId) patch.invoiceDocumentId = extraction.attachmentId;

    const appliedFields = Object.keys(patch).filter((k) => k !== 'invoiceDocumentId');
    if (Object.keys(patch).length === 0) {
      // Only line items / references were accepted: nothing to copy, but the
      // matching input changed — return a fresh evaluation (no writes).
      if (accepted.size === 0) throw new ConflictError('No extracted field has been accepted yet — accept or correct fields first.');
      const evaluation = await this.invoices.getMatch(organisationId, workOrderId, invoiceId);
      const { invoices } = await this.invoices.list(organisationId, workOrderId);
      const entry = invoices.find((e) => e.invoice.id === invoiceId)!;
      return { ...entry, evaluation, appliedFields };
    }
    const input = updateWorkOrderInvoiceSchema.parse(patch);
    const result = await this.invoices.update(organisationId, auth, workOrderId, invoiceId, input);
    return { ...result, appliedFields };
  }
}
