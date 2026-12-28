import { z } from 'zod';
import {
  approveWorkOrderInvoiceSchema,
  createWorkOrderInvoiceSchema,
  linkWorkOrderInvoiceSchema,
  obligationExceptionSchema,
  reverseWorkOrderInvoiceSchema,
  updateWorkOrderInvoiceSchema,
  valuationBasisCorrectionSchema,
  workOrderInvoiceReasonSchema,
} from '../../modules/work-orders/work-order-invoices.schemas.js';
import { MATCH_FINDING_CODES } from '../../modules/work-orders/invoice-matching.js';
import { commonErrors, jsonContent } from '../components/common.schemas.js';
import { purchaseCommitmentSchema, supplierInvoiceSchema } from '../components/entities.schemas.js';
import { registry, SECURITY_CUSTOMER } from '../registry.js';

/**
 * M7 phase B3a — maintenance-m7-architecture-design.md §9 (matching), §10
 * (intake), §11 (atomic approval), §13.5 (valuation-basis correction), §14
 * (reversal), §15 (obligation exceptions); ADR-035, ADR-036. Errors are
 * `{ error: { code, message, details? } }`; matching finding codes travel
 * in `details.findings`, never as HTTP codes.
 */
const TAG = 'Work Orders — invoices';

const idParam = z.object({ id: z.string() });
const invoiceParam = z.object({ invoiceId: z.string() });
const userRef = z.object({ id: z.string(), firstName: z.string(), lastName: z.string() }).nullable();

export const matchFindingSchema = registry.register(
  'InvoiceMatchFinding',
  z.object({
    code: z.enum(MATCH_FINDING_CODES),
    severity: z.enum(['BLOCKING', 'WARNING', 'INFO']),
    message: z.string(),
    explanation: z.string(),
    remedy: z.string().nullable(),
    data: z.record(z.unknown()),
  }),
);

export const authorisedExpenditureSummarySchema = registry.register(
  'AuthorisedExpenditureSummary',
  z.object({
    currencyCode: z.string(),
    gstRegistrationStatus: z.enum(['REGISTERED', 'NOT_REGISTERED', 'NOT_DECLARED']),
    valuationBasis: z.enum(['GST_INCLUSIVE', 'GST_EXCLUSIVE']).nullable(),
    originalQuotation: z.object({ gross: z.string(), exclGst: z.string().nullable(), gst: z.string().nullable() }),
    approvedVariations: z.object({ gross: z.string(), exclGst: z.string().nullable(), count: z.number().int() }),
    pendingVariations: z.object({ gross: z.string(), exclGst: z.string().nullable(), count: z.number().int() }),
    authorisedTotal: z.object({ gross: z.string(), basis: z.string().nullable() }),
    previouslyApproved: z.object({ gross: z.string(), basis: z.string(), count: z.number().int() }),
    remainingAuthority: z.object({ basis: z.string().nullable() }),
    commitment: z
      .object({
        id: z.string(),
        status: z.string(),
        valuationBasis: z.enum(['GST_INCLUSIVE', 'GST_EXCLUSIVE']),
        committed: z.string(),
        consumed: z.string(),
        released: z.string(),
        outstanding: z.string(),
      })
      .nullable(),
    cancellation: z.object({ retainedAmount: z.string(), releasedAmount: z.string(), retainedOutstanding: z.string() }).nullable(),
    budgetLine: z.object({ planned: z.string(), actual: z.string(), outstandingCommitments: z.string(), available: z.string() }).nullable(),
    currentInvoice: z
      .object({ gross: z.string(), basis: z.string(), gstTreatment: z.enum(['RECOVERABLE', 'NOT_RECOVERABLE', 'NO_GST']) })
      .nullable()
      .optional(),
    remainingAfter: z.object({ basis: z.string().nullable() }).nullable().optional(),
  }),
);

export const invoiceMatchEvaluationSchema = registry.register(
  'InvoiceMatchEvaluation',
  z.object({
    status: z.enum(['MATCHED', 'MATCHED_WITH_WARNINGS', 'BLOCKED']),
    findings: z.array(matchFindingSchema),
    summary: authorisedExpenditureSummarySchema,
    basisAmount: z.string().openapi({ description: 'The amount approval will debit to the expense account and consume (ADR-035 §3).' }),
    gstTreatment: z.enum(['RECOVERABLE', 'NOT_RECOVERABLE', 'NO_GST']),
    gstRegistrationStatus: z.enum(['REGISTERED', 'NOT_REGISTERED', 'NOT_DECLARED']),
    evaluatedAt: z.string().datetime(),
  }),
);

export const workOrderInvoiceMatchSchema = registry.register(
  'WorkOrderInvoiceMatch',
  z.object({
    id: z.string(),
    workOrderId: z.string(),
    supplierInvoiceId: z.string(),
    invoiceKind: z.enum(['DEPOSIT', 'PROGRESS', 'FINAL', 'CANCELLATION_CHARGE', 'RETAINED_OBLIGATION']),
    intakeChannel: z.enum(['STAFF_ENTRY', 'CONTRACTOR_SUBMISSION', 'LINKED_EXISTING']),
    status: z.enum(['DRAFT', 'APPROVED', 'REJECTED', 'REVERSED', 'UNLINKED']),
    declaredCurrencyCode: z.string(),
    invoiceDocumentId: z.string().nullable(),
    submissionId: z.string().nullable(),
    lastEvaluatedAt: z.string().datetime().nullable(),
    lastEvaluation: z
      .object({
        status: z.enum(['MATCHED', 'MATCHED_WITH_WARNINGS', 'BLOCKED']),
        findings: z.array(matchFindingSchema),
        basisAmount: z.string(),
        gstTreatment: z.enum(['RECOVERABLE', 'NOT_RECOVERABLE', 'NO_GST']),
        gstRegistrationStatus: z.enum(['REGISTERED', 'NOT_REGISTERED', 'NOT_DECLARED']),
        evaluatedAt: z.string().datetime(),
      })
      .nullable()
      .openapi({
        description:
          'Informational cache of the last evaluation (intake, edit or approval) — the InvoiceMatchEvaluation without `summary`. Re-run at approval; GET …/match is the live evaluation.',
      }),
    linkedBy: userRef,
    linkedAt: z.string().datetime(),
    unlinkedAt: z.string().datetime().nullable(),
    unlinkReason: z.string().nullable(),
    approvedAt: z.string().datetime().nullable(),
    approvedBy: userRef,
    approvedBasisAmount: z.string().nullable(),
    approvedValuationBasis: z.enum(['GST_INCLUSIVE', 'GST_EXCLUSIVE']).nullable(),
    commitmentConsumptionEventId: z.string().nullable(),
    acknowledgedWarnings: z
      .array(z.object({ code: z.enum(MATCH_FINDING_CODES), message: z.string() }))
      .openapi({ description: 'WARNING findings the approver acknowledged at approval; [] before approval or when there were none.' }),
    acknowledgementNote: z.string().nullable(),
    reversedAt: z.string().datetime().nullable(),
    consumptionRestored: z.boolean().nullable(),
    consumptionReversalEventId: z.string().nullable(),
  }),
);

const entrySchema = z.object({ invoice: supplierInvoiceSchema, match: workOrderInvoiceMatchSchema });
export const workOrderInvoiceEntrySchema = registry.register('WorkOrderInvoiceEntry', entrySchema);
const entryWithEvaluation = entrySchema.extend({ evaluation: invoiceMatchEvaluationSchema });

const listSchema = registry.register(
  'WorkOrderInvoiceList',
  z.object({
    summary: authorisedExpenditureSummarySchema,
    invoices: z.array(workOrderInvoiceEntrySchema),
    pendingSubmissions: z.array(
      z.object({
        id: z.string(),
        declaredInvoiceNumber: z.string().nullable(),
        declaredInvoiceDate: z.string().nullable(),
        declaredTotalAmount: z.string().nullable(),
        declaredGstAmount: z.string().nullable(),
        declaredCurrencyCode: z.string().nullable(),
        declaredInvoiceKind: z.string().nullable(),
        invoiceDocument: z.object({ id: z.string(), fileName: z.string() }).nullable(),
        createdAt: z.string().datetime(),
      }),
    ),
  }),
);

function path(
  method: 'get' | 'post' | 'patch',
  p: string,
  operationId: string,
  summary: string,
  description: string,
  body: z.ZodTypeAny | null,
  responses: Array<{ status: 200 | 201; schema: z.ZodTypeAny; description: string }>,
  errors: Array<401 | 403 | 404 | 409 | 422>,
  extraParams?: z.AnyZodObject,
  headers?: z.AnyZodObject,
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
      ...(headers ? { headers } : {}),
      ...(body ? { body: { content: { 'application/json': { schema: body } } } } : {}),
    },
    responses: {
      ...Object.fromEntries(responses.map((r) => [r.status, jsonContent(r.schema, r.description)])),
      ...Object.fromEntries(errors.map((e) => [e, commonErrors[e]])),
    },
  });
}

path(
  'get',
  '/work-orders/{id}/invoices',
  'listWorkOrderInvoices',
  'Invoice intake and matching section: authorised expenditure summary, linked invoices, pending contractor submissions.',
  'Requires `work_orders.view` + `financials.view`. The summary is computed from the commercial summary (never an editable ' +
    'amount): original quotation, approved/pending variations, authorised total (gross and on the commitment basis), ' +
    'previously approved invoices, remaining authority, commitment, cancellation retained figures and the budget line.',
  null,
  [{ status: 200, schema: listSchema, description: 'Invoices section.' }],
  [401, 403, 404],
);
path(
  'post',
  '/work-orders/{id}/invoices',
  'createWorkOrderInvoice',
  'Staff entry of a supplier invoice against the work order, or conversion of a contractor invoice submission.',
  'Requires `work_orders.view` + `financials.manage`. Creates a DRAFT SupplierInvoice through the existing AP create ' +
    '(fund and expense account from the maintenance request allocation) plus a DRAFT match, and evaluates matching. ' +
    'Never posts or consumes. `fromSubmissionId` defaults every field from the contractor-declared values and marks the ' +
    'submission CONVERTED. 409 DUPLICATE_INVOICE_NUMBER / DUPLICATE_INVOICE_DOCUMENT / WORK_ORDER_FINANCIALLY_CLOSED; ' +
    '422 ALLOCATION_MISMATCH when a supplied fund/account differs from the allocation. In-app: invoice received, and ' +
    'invoice discrepancy when the evaluation is BLOCKED.',
  createWorkOrderInvoiceSchema,
  [{ status: 201, schema: entryWithEvaluation, description: 'The invoice, its match and the evaluation.' }],
  [401, 403, 404, 409, 422],
);
path(
  'post',
  '/work-orders/{id}/invoices/link',
  'linkWorkOrderInvoice',
  'Links an existing DRAFT supplier invoice to the work order.',
  'Requires `work_orders.view` + `financials.manage`. DRAFT only (409 INVOICE_NOT_DRAFT — an approved invoice already ' +
    'recognised actual: reverse and re-enter). Fund/account must match the allocation (422 ALLOCATION_MISMATCH). 409 if ' +
    'already linked, duplicate number/document, or financially closed.',
  linkWorkOrderInvoiceSchema,
  [{ status: 201, schema: entryWithEvaluation, description: 'Linked.' }],
  [401, 403, 404, 409, 422],
);
path(
  'patch',
  '/work-orders/{id}/invoices/{invoiceId}',
  'updateWorkOrderInvoice',
  'Edits a DRAFT work order invoice; matching is re-run.',
  'Requires `work_orders.view` + `financials.manage`. 409 INVOICE_NOT_DRAFT once approved/voided; duplicate checks as on create.',
  updateWorkOrderInvoiceSchema,
  [{ status: 200, schema: entryWithEvaluation, description: 'Updated.' }],
  [401, 403, 404, 409, 422],
  invoiceParam,
);
path(
  'post',
  '/work-orders/{id}/invoices/{invoiceId}/unlink',
  'unlinkWorkOrderInvoice',
  'Unlinks a DRAFT invoice: the invoice becomes VOID and the match UNLINKED (one transaction).',
  'Requires `work_orders.view` + `financials.manage`. A previously linked invoice can never be approved through the generic path.',
  workOrderInvoiceReasonSchema,
  [{ status: 200, schema: workOrderInvoiceEntrySchema, description: 'Unlinked.' }],
  [401, 403, 404, 409, 422],
  invoiceParam,
);
path(
  'post',
  '/work-orders/{id}/invoices/{invoiceId}/reject',
  'rejectWorkOrderInvoice',
  'Rejects a DRAFT invoice: invoice VOID, match REJECTED, source submission REJECTED (contractor emailed the reason).',
  'Requires `work_orders.view` + `financials.manage`. `contractorEmailStatus` is SENT | FAILED | SUPPRESSED (truthful), or ' +
    'null when there was no contractor-link submission.',
  workOrderInvoiceReasonSchema,
  [
    {
      status: 200,
      schema: entrySchema.extend({ contractorEmailStatus: z.enum(['SENT', 'FAILED', 'SUPPRESSED']).nullable() }),
      description: 'Rejected.',
    },
  ],
  [401, 403, 404, 409, 422],
  invoiceParam,
);
path(
  'get',
  '/work-orders/{id}/invoices/{invoiceId}/match',
  'getWorkOrderInvoiceMatch',
  'A fresh, deterministic matching evaluation (design §9) — no writes, no AI.',
  'Requires `work_orders.view` + `financials.view`. BLOCKING findings prevent approval; every WARNING must be acknowledged ' +
    'at approval. No tolerance exists. `summary.currentInvoice` / `remainingAfter` show the effect of approving it.',
  null,
  [{ status: 200, schema: invoiceMatchEvaluationSchema, description: 'Evaluation.' }],
  [401, 403, 404],
  invoiceParam,
);
path(
  'post',
  '/work-orders/{id}/invoices/{invoiceId}/approve',
  'approveWorkOrderInvoice',
  'Atomic approval (design §11): revalidate → post the existing journal → consume the commitment → record the match.',
  'Requires `financials.approve`. One transaction, lock order work_orders → supplier_invoices → purchase_commitments → ' +
    'financial_configurations. Revalidates matching, period, allocation and authority under the locks (409 ' +
    'INVOICE_MATCH_BLOCKED, details.findings); every WARNING code must be in acknowledgedWarningCodes (409 ' +
    'MATCH_WARNINGS_NOT_ACKNOWLEDGED, details.unacknowledged). Posts the SUPPLIER_INVOICE journal per ADR-035 §3 and ' +
    'consumes the commitment by the recognised expense amount (source SUPPLIER_INVOICE + invoice id). Idempotent: retrying ' +
    'with the same Idempotency-Key returns 200 `replayed: true` with nothing written; a different key after approval → 409 ' +
    'INVOICE_ALREADY_APPROVED; a key already used on another invoice → 409 IDEMPOTENCY_KEY_REUSED.',
  approveWorkOrderInvoiceSchema,
  [
    {
      status: 201,
      schema: entrySchema.extend({ summary: authorisedExpenditureSummarySchema, replayed: z.boolean() }),
      description: 'Approved, posted and consumed.',
    },
    {
      status: 200,
      schema: entrySchema.extend({ summary: authorisedExpenditureSummarySchema, replayed: z.boolean() }),
      description: 'Replay of an approval made with the same Idempotency-Key.',
    },
  ],
  [401, 403, 404, 409, 422],
  invoiceParam,
  z.object({ 'Idempotency-Key': z.string().optional().openapi({ description: 'Recommended; the UI always sends one.' }) }),
);
path(
  'post',
  '/work-orders/{id}/invoices/{invoiceId}/reverse',
  'reverseWorkOrderInvoice',
  'Reverses (credits in full) an approved work order invoice (ADR-036 §5).',
  'Requires `financials.approve`. Lock order work_orders → supplier_invoices → purchase_commitments → ' +
    'financial_configurations. Reverses the journal (409 INVOICE_HAS_PAYMENTS while any allocation is APPLIED; 409 ' +
    'INVOICE_NOT_REVERSIBLE). Before financial closeout the consumption is restored (CONSUMPTION_REVERSED: actual −X, ' +
    'outstanding +X, available unchanged; match.consumptionRestored = true). After closeout the commitment is never ' +
    'restored (consumptionRestored = false).',
  reverseWorkOrderInvoiceSchema,
  [{ status: 200, schema: entrySchema.extend({ summary: authorisedExpenditureSummarySchema }), description: 'Reversed.' }],
  [401, 403, 404, 409, 422],
  invoiceParam,
);
path(
  'post',
  '/work-orders/{id}/invoice-submissions/{submissionId}/reject',
  'rejectWorkOrderInvoiceSubmission',
  'Rejects an unconverted contractor invoice submission; the contractor is emailed the reason.',
  'Requires `work_orders.view` + `financials.manage`. 409 when the submission is no longer RECEIVED.',
  workOrderInvoiceReasonSchema,
  [
    {
      status: 200,
      schema: z.object({
        submission: z.object({ id: z.string(), status: z.string(), reviewedAt: z.string().datetime().nullable(), reviewNotes: z.string().nullable() }),
        contractorEmailStatus: z.enum(['SENT', 'FAILED', 'SUPPRESSED']).nullable(),
      }),
      description: 'Rejected.',
    },
  ],
  [401, 403, 404, 409, 422],
  z.object({ submissionId: z.string() }),
);
path(
  'post',
  '/work-orders/{id}/obligation-exceptions',
  'recordWorkOrderObligationException',
  'Authorises an additional obligation on a CANCELLED work order for one DRAFT invoice (ADR-036 §2).',
  'Requires `financials.approve` + `work_orders.issue`. Lock order work_orders → supplier_invoices → purchase_commitments → ' +
    'financial_configurations. The amount is server-computed (invoice basis amount − retained outstanding); 409 ' +
    'OBLIGATION_EXCEPTION_AMOUNT_CHANGED (details.amount) when it differs from expectedAdditionalAmount. Reopens a CLOSED ' +
    'commitment (REOPENED), writes ADJUSTED (+amount, OBLIGATION_EXCEPTION) through the M2 over-budget gate (RESTRICT needs ' +
    'overrideReason). 409 OBLIGATION_EXCEPTION_NOT_APPLICABLE (not cancelled, not a DRAFT linked invoice, fits within the ' +
    'retained amount, commitment cancelled, GST undeclared/basis mismatch); 409 WORK_ORDER_FINANCIALLY_CLOSED. The invoice ' +
    'is then approved normally.',
  obligationExceptionSchema,
  [
    {
      status: 201,
      schema: z.object({
        exception: z.object({
          id: z.string(),
          workOrderId: z.string(),
          supplierInvoiceId: z.string(),
          amount: z.string(),
          reason: z.string(),
          overrideReason: z.string().nullable(),
          approvedByUserId: z.string(),
          approvedAt: z.string().datetime(),
          commitmentEventId: z.string(),
        }),
        commitment: purchaseCommitmentSchema,
        overBudgetWarning: z.boolean(),
        reopened: z.boolean(),
      }),
      description: 'Exception recorded.',
    },
  ],
  [401, 403, 404, 409, 422],
);
path(
  'post',
  '/work-orders/{id}/commitment/valuation-basis-correction',
  'correctWorkOrderCommitmentValuationBasis',
  'Explicit, audited correction of a GST-inclusive commitment to GST-exclusive (ADR-035 §5).',
  'Requires `financials.approve`. Lock order work_orders → purchase_commitments → financial_configurations. One ADJUSTED ' +
    'event (VALUATION_BASIS_CORRECTION) of authorisedTotalExclGst − committed; basis becomes GST_EXCLUSIVE. 409 ' +
    'VALUATION_BASIS_CORRECTION_NOT_POSSIBLE when anything is consumed, already GST_EXCLUSIVE, not OPEN or no commitment; ' +
    '422 VALUATION_BASIS_CORRECTION_OUT_OF_RANGE outside [floor(gross/1.1), gross]; 409 WORK_ORDER_FINANCIALLY_CLOSED.',
  valuationBasisCorrectionSchema,
  [{ status: 200, schema: purchaseCommitmentSchema, description: 'The corrected commitment.' }],
  [401, 403, 404, 409, 422],
);
