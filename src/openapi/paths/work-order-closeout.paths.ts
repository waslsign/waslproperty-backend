import { z } from 'zod';
import {
  applyInvoiceExtractionSchema,
  correctInvoiceExtractedFieldSchema,
  financialCloseoutSchema,
} from '../../modules/work-orders/work-order-invoices.schemas.js';
import { commonErrors, errorResponse, jsonContent } from '../components/common.schemas.js';
import { registry, SECURITY_CUSTOMER } from '../registry.js';
import { invoiceMatchEvaluationSchema, workOrderInvoiceEntrySchema } from './work-order-invoices.paths.js';

/**
 * M7 phase B3b — maintenance-m7-architecture-design.md §3.3 (financial
 * status), §16 (financial closeout), §21 (history), §17 (AI invoice
 * extraction). Money is a 2-dp string. Errors are
 * `{ error: { code, message, details? } }`.
 */
const TAG = 'Work Orders — financial closeout & history';

const idParam = z.object({ id: z.string() });
const userRef = z.object({ id: z.string(), firstName: z.string(), lastName: z.string() });

const commitmentFacet = z
  .object({
    id: z.string(),
    status: z.string(),
    valuationBasis: z.enum(['GST_INCLUSIVE', 'GST_EXCLUSIVE']),
    committed: z.string(),
    consumed: z.string(),
    released: z.string(),
    outstanding: z.string(),
  })
  .nullable();

export const workOrderFinancialStatusSchema = registry.register(
  'WorkOrderFinancialStatus',
  z.object({
    workOrderId: z.string(),
    workOrderStatus: z.string(),
    applicable: z.boolean(),
    invoiceCounts: z.object({
      received: z.number().int(),
      awaitingReview: z.number().int(),
      approved: z.number().int(),
      partPaid: z.number().int(),
      paid: z.number().int(),
      reversed: z.number().int(),
      rejected: z.number().int(),
    }),
    totals: z.object({ approvedGross: z.string(), paid: z.string(), outstandingLiability: z.string() }),
    paymentStatus: z.enum(['NONE', 'UNPAID', 'PARTIALLY_PAID', 'FULLY_PAID']),
    commitment: commitmentFacet,
    closeout: z.object({ id: z.string(), closedAt: z.string().datetime(), closedByUserId: z.string(), releasedAmount: z.string() }).nullable(),
    postCloseoutAdjustments: z.boolean(),
    financialStage: z.enum([
      'NOT_APPLICABLE',
      'FINANCIALLY_CLOSED',
      'INVOICE_REVIEW',
      'PARTIALLY_PAID',
      'OUTSTANDING_OBLIGATIONS',
      'AWAITING_INVOICES',
      'FULLY_PAID',
      'WORK_IN_PROGRESS',
    ]),
    financiallyClosed: z.boolean(),
  }),
);

const closeoutCheckSchema = z.object({
  code: z.enum([
    'COMPLETION_ACCEPTED',
    'EVIDENCE_SATISFIED',
    'NO_DRAFT_INVOICES',
    'NO_UNPROCESSED_INVOICE_SUBMISSIONS',
    'NO_PENDING_VARIATIONS',
    'OBLIGATIONS_CONFIRMED',
  ]),
  satisfied: z.boolean(),
  message: z.string(),
  data: z.record(z.unknown()),
});

const closeoutViewSchema = registry.register(
  'WorkOrderFinancialCloseout',
  z.object({
    id: z.string(),
    workOrderId: z.string(),
    purchaseCommitmentId: z.string().nullable(),
    releasedAmount: z.string(),
    releaseEventId: z.string().nullable(),
    noFurtherObligationsConfirmed: z.boolean(),
    noFurtherInvoicesExpected: z.boolean(),
    checklistSnapshot: z.unknown(),
    notes: z.string().nullable(),
    closedBy: userRef,
    closedAt: z.string().datetime(),
  }),
);

const readinessSchema = registry.register(
  'WorkOrderFinancialCloseoutReadiness',
  z.object({
    workOrderId: z.string(),
    applicable: z.boolean(),
    alreadyClosed: z.boolean(),
    closeout: closeoutViewSchema.nullable(),
    checks: z.array(closeoutCheckSchema),
    requiredConfirmations: z.array(z.enum(['noFurtherObligationsConfirmed', 'noFurtherInvoicesExpected'])),
    releasableAmount: z.string(),
    commitment: commitmentFacet,
    canClose: z.boolean(),
    viewer: z.object({ canRecordCloseout: z.boolean() }),
  }),
);

const historyEntrySchema = z.object({
  at: z.string().datetime(),
  kind: z.enum(['ACTIVITY', 'DOCUMENT', 'LEDGER', 'COMMITMENT_EVENT', 'PAYMENT']),
  eventType: z.string().nullable(),
  title: z.string(),
  description: z.string().nullable(),
  actor: userRef.nullable(),
  refs: z.object({
    entityType: z.string(),
    entityId: z.string(),
    downloadPath: z.string().optional(),
    journalPublicReference: z.string().optional(),
  }),
});

const historySchema = registry.register(
  'WorkOrderHistory',
  z.object({
    workOrderId: z.string(),
    publicReference: z.string(),
    viewer: z.object({ financialDetails: z.boolean(), operationalNotes: z.boolean() }),
    entries: z.array(historyEntrySchema),
  }),
);

const extractedFieldSchema = z.object({
  id: z.string(),
  fieldPath: z.string(),
  value: z.unknown(),
  currentValue: z.unknown(),
  confidence: z.enum(['HIGH', 'REVIEW', 'LOW']),
  confidenceScore: z.string(),
  sourceType: z.string(),
  sourcePage: z.number().int().nullable(),
  evidence: z.string().nullable(),
  extractionMethod: z.string(),
  acceptedAt: z.string().datetime().nullable(),
  acceptedBy: userRef.nullable(),
  reviewed: z.boolean(),
  corrections: z.array(
    z.object({
      id: z.string(),
      previousValue: z.unknown(),
      newValue: z.unknown(),
      reason: z.string().nullable(),
      correctedBy: userRef,
      correctedAt: z.string().datetime(),
    }),
  ),
});

export const workOrderInvoiceExtractionSchema = registry.register(
  'WorkOrderInvoiceExtraction',
  z.object({
    id: z.string(),
    workOrderId: z.string(),
    attachmentId: z.string(),
    status: z.enum(['PENDING', 'PROCESSING', 'COMPLETED', 'REQUIRES_REVIEW', 'FAILED', 'SUPERSEDED']),
    requestedBy: userRef,
    requestedAt: z.string().datetime(),
    completedAt: z.string().datetime().nullable(),
    failureReason: z.string().nullable(),
    fields: z.array(extractedFieldSchema),
  }),
);

type Status = 200 | 201;
function path(
  method: 'get' | 'post' | 'patch',
  p: string,
  operationId: string,
  summary: string,
  description: string,
  body: z.ZodTypeAny | null,
  response: { status: Status; schema: z.ZodTypeAny; description: string },
  errors: Array<401 | 403 | 404 | 409 | 422>,
  extraParams?: z.AnyZodObject,
  extraResponses: Record<number, ReturnType<typeof errorResponse>> = {},
) {
  registry.registerPath({
    method,
    path: p,
    operationId,
    tags: [TAG],
    summary,
    description,
    security: SECURITY_CUSTOMER,
    request: {
      params: extraParams ? idParam.merge(extraParams) : idParam,
      ...(body ? { body: { content: { 'application/json': { schema: body } } } } : {}),
    },
    responses: {
      [response.status]: jsonContent(response.schema, response.description),
      ...Object.fromEntries(errors.map((e) => [e, commonErrors[e]])),
      ...extraResponses,
    },
  });
}

path(
  'get',
  '/work-orders/{id}/financial-status',
  'getWorkOrderFinancialStatus',
  'Derived financial facets of a work order (design §3.3).',
  'Requires `work_orders.view` + `financials.view`. Computed on every call from invoice matches, supplier invoices, APPLIED ' +
    'payment allocations, the purchase commitment and the closeout — never a stored or editable flag. `financialStage` is ' +
    'FINANCIALLY_CLOSED only when a closeout exists AND every approved invoice is fully paid (and none awaits review).',
  null,
  { status: 200, schema: workOrderFinancialStatusSchema, description: 'Financial status.' },
  [401, 403, 404],
);
path(
  'get',
  '/work-orders/{id}/financial-closeout',
  'getWorkOrderFinancialCloseoutReadiness',
  'Financial closeout readiness: checks, releasable (unused) commitment and whether the caller may record it (design §16).',
  'Requires `work_orders.view` + `financials.view`. No writes. `releasableAmount` is what POST must send as ' +
    '`expectedReleaseAmount`. `viewer.canRecordCloseout` reflects financials.manage + financials.approve.',
  null,
  { status: 200, schema: readinessSchema, description: 'Closeout readiness.' },
  [401, 403, 404],
);
path(
  'post',
  '/work-orders/{id}/financial-closeout',
  'recordWorkOrderFinancialCloseout',
  'Record financial closeout and release the unused commitment (design §16, ADR-036).',
  'Requires `financials.manage` AND `financials.approve` — otherwise 403 CLOSEOUT_REQUIRES_FINANCIAL_APPROVAL. Lock order ' +
    'work_orders → purchase_commitments; every check is re-run under the locks. 422 FINANCIAL_CLOSEOUT_BLOCKED ' +
    '(details.checks); 409 CLOSEOUT_RELEASE_AMOUNT_CHANGED (details.expectedReleaseAmount/currentReleaseAmount), ' +
    'CLOSEOUT_ALREADY_RECORDED, CLOSEOUT_NOT_APPLICABLE. Releases the outstanding commitment (source ' +
    'WORK_ORDER_FINANCIAL_CLOSEOUT) and sets it CLOSED, revokes contractor submission links, records activity and notifies ' +
    'staff. Never modifies a journal. Payments and reversals remain possible afterwards.',
  financialCloseoutSchema,
  {
    status: 201,
    schema: z.object({ closeout: closeoutViewSchema, financialStatus: workOrderFinancialStatusSchema }),
    description: 'Closeout recorded.',
  },
  [401, 403, 404, 409, 422],
);
path(
  'get',
  '/work-orders/{id}/history',
  'getWorkOrderHistory',
  'Complete maintenance history: a read-time merge of activity, document references, journals, payments and commitment events (design §21).',
  'Requires `work_orders.view`. Nothing is stored or copied. Entries are filtered per caller: financial events, invoice ' +
    'documents, journals, payments and commitment events need `financials.view`; quote documents need `quotes.view`; ' +
    'committee events need `committee.view` or `maintenance.manage`; descriptions (operational notes) need ' +
    '`work_orders.manage`. Document entries carry the existing authorised download/list route in `refs.downloadPath`.',
  null,
  { status: 200, schema: historySchema, description: 'History entries, oldest first.' },
  [401, 403, 404],
);

const attachmentParam = z.object({ attachmentId: z.string() });
const fieldParam = z.object({ attachmentId: z.string(), fieldId: z.string() });
const aiUnavailable = { 503: errorResponse('AI_UNAVAILABLE — platform AI or the organisation AI setting is off. Manual entry is unaffected.') };

path(
  'post',
  '/work-orders/{id}/invoice-documents/{attachmentId}/extraction',
  'requestWorkOrderInvoiceExtraction',
  'Request AI extraction of a work order invoice document (design §17).',
  'Requires `financials.manage`, the organisation AI feature and `ai.use` (403 without `ai.use`; 503 AI_UNAVAILABLE when ' +
    'AI is off). Enqueues a WORK_ORDER_INVOICE_EXTRACTION job; AI writes only extraction rows. 409 while one is in progress, ' +
    'once a field was reviewed, or when the work order is financially closed.',
  null,
  { status: 201, schema: workOrderInvoiceExtractionSchema, description: 'Extraction requested (PENDING).' },
  [401, 403, 404, 409],
  attachmentParam,
  aiUnavailable,
);
path(
  'get',
  '/work-orders/{id}/invoice-documents/{attachmentId}/extraction',
  'getWorkOrderInvoiceExtraction',
  'Invoice extraction for a document, with the suggested match on the extracted values (design §17.2).',
  'Requires `financials.view`. `extraction` is null when none was requested. `suggestedMatch` is the deterministic §9 ' +
    'evaluation run on the extracted (current) values when the document is an invoice’s source document. `aiAvailable` ' +
    'tells the UI whether to offer extraction.',
  null,
  {
    status: 200,
    schema: z.object({
      attachmentId: z.string(),
      invoiceId: z.string().nullable(),
      extraction: workOrderInvoiceExtractionSchema.nullable(),
      suggestedMatch: invoiceMatchEvaluationSchema.nullable(),
      aiAvailable: z.boolean(),
      aiUnavailableReason: z.string().nullable(),
    }),
    description: 'Extraction view.',
  },
  [401, 403, 404],
  attachmentParam,
);
path(
  'patch',
  '/work-orders/{id}/invoice-documents/{attachmentId}/extraction/fields/{fieldId}',
  'correctWorkOrderInvoiceExtractedField',
  'Correct an extracted field (append-only correction; the corrected value counts as accepted).',
  'Requires `financials.manage`.',
  correctInvoiceExtractedFieldSchema,
  { status: 200, schema: workOrderInvoiceExtractionSchema, description: 'Updated extraction.' },
  [401, 403, 404, 409, 422],
  fieldParam,
);
path(
  'post',
  '/work-orders/{id}/invoice-documents/{attachmentId}/extraction/fields/{fieldId}/accept',
  'acceptWorkOrderInvoiceExtractedField',
  'Accept an extracted field as correct.',
  'Requires `financials.manage`. Idempotent.',
  null,
  { status: 200, schema: workOrderInvoiceExtractionSchema, description: 'Updated extraction.' },
  [401, 403, 404, 409],
  fieldParam,
);
path(
  'post',
  '/work-orders/{id}/invoices/{invoiceId}/apply-extraction',
  'applyWorkOrderInvoiceExtraction',
  'Copy ACCEPTED extracted values onto a DRAFT work order invoice and re-run matching (design §17.2).',
  'Requires `financials.manage`. Maps invoiceNumber, invoiceDate, dueDate, subtotal → amount, gstAmount, currencyCode → ' +
    'declaredCurrencyCode, and attaches the document when the invoice has none; accepted line items feed matching. Goes ' +
    'through the same path as PATCH …/invoices/{invoiceId}. 409 INVOICE_NOT_DRAFT; never approves anything.',
  applyInvoiceExtractionSchema,
  {
    status: 200,
    schema: workOrderInvoiceEntrySchema.extend({ evaluation: invoiceMatchEvaluationSchema, appliedFields: z.array(z.string()) }),
    description: 'Updated invoice with a fresh evaluation.',
  },
  [401, 403, 404, 409, 422],
  z.object({ invoiceId: z.string() }),
);
