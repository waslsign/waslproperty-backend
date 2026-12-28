import { z } from 'zod';
import {
  acceptCompletionSchema,
  createSubmissionLinkSchema,
  grantRequirementExceptionSchema,
  presignWorkOrderAttachmentSchema,
  recordCompletionSchema,
  recordProgressSchema,
  registerWorkOrderAttachmentSchema,
  rejectAttachmentSchema,
  requestChangesSchema,
  revokeSubmissionLinkSchema,
} from '../../modules/work-orders/work-order-completion.schemas.js';
import { commonErrors, jsonContent } from '../components/common.schemas.js';
import { workOrderSchema } from '../components/entities.schemas.js';
import { registry, SECURITY_CUSTOMER } from '../registry.js';

/**
 * M7 phase B2 — maintenance-m7-architecture-design.md §3, §6, §8.1, §8.3,
 * §18, §19: operational completion, evidence, staff review and contractor
 * submission links. Completion acceptance is the only way a work order
 * reaches COMPLETED; it never approves an invoice, pays, releases a
 * commitment or closes out.
 */
const TAG = 'Work Orders — completion';

const idParam = z.object({ id: z.string() });
const userRef = z.object({ id: z.string(), firstName: z.string(), lastName: z.string() }).nullable();
const kind = z.enum([
  'PROGRESS_PHOTO',
  'COMPLETION_PHOTO',
  'COMPLIANCE_CERTIFICATE',
  'WARRANTY',
  'INSPECTION_REPORT',
  'COMPLETION_REPORT',
  'OTHER_SUPPORTING',
  'SUPPLIER_INVOICE',
]);

export const workOrderAttachmentSchema = registry.register(
  'WorkOrderAttachment',
  z.object({
    id: z.string(),
    workOrderId: z.string(),
    kind,
    kindLabel: z.string(),
    status: z.enum(['ACTIVE', 'REJECTED']),
    fileName: z.string(),
    contentType: z.string(),
    fileSize: z.number().int(),
    sha256: z.string(),
    description: z.string().nullable(),
    submissionId: z.string().nullable(),
    source: z.enum(['STAFF', 'CONTRACTOR_LINK']),
    uploadedBy: userRef,
    rejectedAt: z.string().datetime().nullable(),
    rejectedBy: userRef,
    rejectionReason: z.string().nullable().openapi({ description: 'Operational note — null without work_orders.manage.' }),
    createdAt: z.string().datetime(),
  }),
);

export const workOrderSubmissionSchema = registry.register(
  'WorkOrderSubmission',
  z.object({
    id: z.string(),
    workOrderId: z.string(),
    kind: z.enum(['PROGRESS_UPDATE', 'COMPLETION_REPORT', 'INVOICE']),
    channel: z.enum(['CONTRACTOR_LINK', 'STAFF_RECORDED']),
    status: z.enum(['RECEIVED', 'CHANGES_REQUESTED', 'ACCEPTED', 'SUPERSEDED', 'CONVERTED', 'REJECTED']),
    notes: z.string().nullable().openapi({ description: 'Operational note — null without work_orders.manage.' }),
    reportedCompletedOn: z.string().nullable().openapi({ example: '2026-12-20' }),
    declaredInvoice: z
      .object({
        invoiceNumber: z.string().nullable(),
        invoiceDate: z.string().nullable(),
        totalAmount: z.string().nullable(),
        gstAmount: z.string().nullable(),
        currencyCode: z.string().nullable(),
        invoiceKind: z.string().nullable(),
      })
      .nullable()
      .openapi({ description: 'INVOICE kind only, contractor-declared and unverified; null without financials.view.' }),
    convertedSupplierInvoiceId: z.string().nullable(),
    contractor: z.object({ id: z.string(), name: z.string(), companyName: z.string().nullable() }).nullable(),
    submittedBy: userRef,
    reviewedBy: userRef,
    reviewedAt: z.string().datetime().nullable(),
    reviewNotes: z.string().nullable(),
    attachments: z.array(
      z.object({ id: z.string(), kind, kindLabel: z.string(), fileName: z.string(), contentType: z.string(), fileSize: z.number().int(), status: z.string(), createdAt: z.string().datetime() }),
    ),
    createdAt: z.string().datetime(),
    contractorEmailStatus: z.enum(['SENT', 'FAILED', 'SUPPRESSED']).nullable().optional().openapi({
      description: 'request-changes only — truthful outcome of the email to the contractor (link submissions).',
    }),
  }),
);

export const submissionLinkSchema = registry.register(
  'WorkOrderSubmissionLink',
  z.object({
    id: z.string(),
    workOrderId: z.string(),
    contractor: z.object({ id: z.string(), name: z.string(), companyName: z.string().nullable() }),
    purposes: z.array(z.enum(['COMPLETION_FEEDBACK', 'INVOICE'])),
    message: z.string().nullable(),
    state: z.enum(['ACTIVE', 'REVOKED', 'EXPIRED']),
    expiresAt: z.string().datetime(),
    revokedAt: z.string().datetime().nullable(),
    revokedReason: z.string().nullable().openapi({ description: 'CANCELLED | CONTRACTOR_CHANGED | FINANCIALLY_CLOSED | STAFF_REVOKED' }),
    revokedBy: userRef,
    verified: z.boolean(),
    lastUsedAt: z.string().datetime().nullable(),
    submissionCount: z.number().int(),
    uploadCount: z.number().int(),
    emailStatus: z.enum(['SENT', 'FAILED', 'SUPPRESSED']).nullable(),
    emailAttemptedAt: z.string().datetime().nullable(),
    emailError: z.string().nullable(),
    createdBy: userRef,
    createdAt: z.string().datetime(),
  }),
);

const requirementItemSchema = z.object({
  requirementId: z.string(),
  kind,
  label: z.string(),
  category: z.string().nullable(),
  minimumCount: z.number().int(),
  mandatory: z.boolean(),
  exceptionPolicy: z.enum(['NOT_ALLOWED', 'ALLOWED_WITH_AUTHORITY']),
  exceptionAllowed: z.boolean(),
  description: z.string().nullable(),
  satisfiedCount: z.number().int(),
  satisfiedAttachmentIds: z.array(z.string()),
  exception: z
    .object({ id: z.string(), reason: z.string().nullable(), grantedByUserId: z.string(), grantedAt: z.string().datetime() })
    .nullable(),
  state: z.enum(['SATISFIED', 'EXCEPTED', 'MISSING']),
});

const missingSchema = z.object({
  requirementId: z.string(),
  kind,
  label: z.string(),
  minimumCount: z.number().int(),
  satisfiedCount: z.number().int(),
  exceptionAllowed: z.boolean(),
});

const acceptanceSchema = z.object({
  id: z.string(),
  submissionId: z.string().nullable(),
  acceptedBy: userRef,
  acceptedAt: z.string().datetime(),
  notes: z.string().nullable(),
  policySource: z.enum(['PROPERTY', 'ORGANISATION', 'NONE']),
  requirementsSnapshot: z.unknown(),
});

const exceptionSchema = z.object({
  id: z.string(),
  requirementId: z.string(),
  kind,
  reason: z.string().nullable(),
  grantedBy: userRef,
  grantedAt: z.string().datetime(),
});

const completionSchema = registry.register(
  'WorkOrderCompletion',
  z.object({
    workOrderId: z.string(),
    status: z.string(),
    operationalStage: z.enum([
      'CANCELLED',
      'COMPLETION_ACCEPTED',
      'NOT_ISSUED',
      'COMPLETION_SUBMITTED',
      'CHANGES_REQUESTED',
      'FEEDBACK_REQUESTED',
      'WORK_IN_PROGRESS',
    ]),
    completedAt: z.string().datetime().nullable(),
    financiallyClosed: z.boolean(),
    requirements: z.object({
      policySource: z.enum(['PROPERTY', 'ORGANISATION', 'NONE']),
      policyId: z.string().nullable(),
      category: z.string().nullable(),
      allMandatorySatisfied: z.boolean(),
      missing: z.array(missingSchema),
      items: z.array(requirementItemSchema),
    }),
    submissions: z.array(workOrderSubmissionSchema),
    attachments: z.array(workOrderAttachmentSchema),
    acceptance: acceptanceSchema.nullable(),
    exceptions: z.array(exceptionSchema),
    links: z.array(submissionLinkSchema).nullable().openapi({ description: 'Only for work_orders.manage holders; otherwise null.' }),
    viewer: z.object({
      canManage: z.boolean(),
      canGrantException: z.boolean(),
      canViewFinancials: z.boolean(),
      canRequestInvoiceLink: z.boolean(),
    }),
  }),
);

const presignResponse = z.object({
  storageKey: z.string(),
  uploadUrl: z.string(),
  expiresInSeconds: z.number().int(),
  maxFileSize: z.number().int(),
});

function path(
  method: 'get' | 'post',
  p: string,
  operationId: string,
  summary: string,
  description: string,
  body: z.ZodTypeAny | null,
  ok: { status: 200 | 201; schema: z.ZodTypeAny; description: string },
  errors: Array<401 | 403 | 404 | 409 | 422>,
  extraParams?: z.AnyZodObject,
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
      [ok.status]: jsonContent(ok.schema, ok.description),
      ...Object.fromEntries(errors.map((e) => [e, commonErrors[e]])),
    },
  });
}

path(
  'get',
  '/work-orders/{id}/completion',
  'getWorkOrderCompletion',
  'Work progress and completion: stage, evidence checklist, submissions, acceptance, links.',
  'Requires `work_orders.view`. Operational notes (submission notes/reviewNotes, acceptance notes, exception reasons, ' +
    'evidence rejectionReason) are null without `work_orders.manage`; INVOICE submissions and SUPPLIER_INVOICE documents ' +
    'are omitted without `financials.view`; `links` is null without `work_orders.manage`. Contractor uploads not yet ' +
    'claimed by a submission are drafts and are not listed or counted.',
  null,
  { status: 200, schema: completionSchema, description: 'Completion view.' },
  [401, 403, 404],
);
path(
  'post',
  '/work-orders/{id}/progress-updates',
  'recordWorkOrderProgress',
  'Records a staff progress update (STAFF_RECORDED), claiming staff-uploaded evidence.',
  'Requires `work_orders.manage`. Work order must be ISSUED, SCHEDULED or IN_PROGRESS (409 COMPLETION_NOT_ALLOWED_IN_STATUS) ' +
    'and not financially closed (409 WORK_ORDER_FINANCIALLY_CLOSED). attachmentIds must be unclaimed, ACTIVE, non-invoice ' +
    'staff uploads of this work order (422 otherwise). Activity WORK_ORDER_PROGRESS_RECORDED.',
  recordProgressSchema,
  { status: 201, schema: workOrderSubmissionSchema, description: 'The submission.' },
  [401, 403, 404, 409, 422],
);
path(
  'post',
  '/work-orders/{id}/attachments/presign',
  'presignWorkOrderAttachment',
  'Presigned upload URL for an evidence or invoice document.',
  'Requires `work_orders.manage`; kind SUPPLIER_INVOICE also `financials.manage` (403). JPEG/PNG/WebP/PDF (invoice: PDF/JPEG/PNG), ' +
    'size ≤ CREDENTIAL_DOCUMENT_MAX_SIZE_MB (422 EVIDENCE_FILE_INVALID). Evidence: ISSUED…COMPLETED; invoice documents also CANCELLED.',
  presignWorkOrderAttachmentSchema,
  { status: 200, schema: presignResponse, description: 'PUT the bytes to uploadUrl, then register.' },
  [401, 403, 404, 409, 422],
);
path(
  'post',
  '/work-orders/{id}/attachments',
  'registerWorkOrderAttachment',
  'Registers an uploaded evidence/invoice document after server-side verification.',
  'Same authority as presign. The server reads the object back, checks size and magic bytes and computes sha256; a mismatch ' +
    'deletes the object and returns 422 EVIDENCE_FILE_INVALID. 409 if the storage key was already registered. Activity ' +
    'WORK_ORDER_EVIDENCE_ADDED (not for invoice documents).',
  registerWorkOrderAttachmentSchema,
  { status: 201, schema: workOrderAttachmentSchema, description: 'The attachment.' },
  [401, 403, 404, 409, 422],
);
path(
  'get',
  '/work-orders/{id}/attachments/{attachmentId}/download',
  'downloadWorkOrderAttachment',
  'A 60-second download URL for an evidence or invoice document.',
  'Requires `work_orders.view`; SUPPLIER_INVOICE documents also `financials.view` (403).',
  null,
  {
    status: 200,
    schema: z.object({ url: z.string(), expiresInSeconds: z.number().int(), fileName: z.string(), contentType: z.string() }),
    description: 'Download URL.',
  },
  [401, 403, 404],
  z.object({ attachmentId: z.string() }),
);
path(
  'post',
  '/work-orders/{id}/attachments/{attachmentId}/reject',
  'rejectWorkOrderAttachment',
  'Rejects an evidence document (write-once; the file is kept and no longer counts).',
  'Requires `work_orders.manage` (invoice documents also `financials.manage`). 409 if already rejected, if the work order is ' +
    'financially closed, or if the document is the source of a work order invoice. Activity WORK_ORDER_EVIDENCE_REJECTED.',
  rejectAttachmentSchema,
  { status: 200, schema: workOrderAttachmentSchema, description: 'The rejected attachment.' },
  [401, 403, 404, 409, 422],
  z.object({ attachmentId: z.string() }),
);
path(
  'post',
  '/work-orders/{id}/completion/submissions',
  'recordWorkOrderCompletionSubmission',
  'Records a completion report on the contractor’s behalf (STAFF_RECORDED). Never accepts the work.',
  'Requires `work_orders.manage`. Same status/attachment rules as progress updates. Supersedes the previous RECEIVED / ' +
    'CHANGES_REQUESTED report. Activity WORK_ORDER_COMPLETION_SUBMITTED; in-app notification to staff with the missing ' +
    'mandatory evidence count.',
  recordCompletionSchema,
  { status: 201, schema: workOrderSubmissionSchema, description: 'The submission.' },
  [401, 403, 404, 409, 422],
);
path(
  'post',
  '/work-orders/{id}/completion/submissions/{submissionId}/request-changes',
  'requestWorkOrderCompletionChanges',
  'Moves a RECEIVED completion report to CHANGES_REQUESTED and emails the contractor the reason.',
  'Requires `work_orders.manage`. 409 when the report is not RECEIVED or the work order is no longer ISSUED/SCHEDULED/IN_PROGRESS. ' +
    'The contractor email (link submissions only) carries the reason only; `contractorEmailStatus` reports SENT/FAILED/SUPPRESSED ' +
    'truthfully. Activity WORK_ORDER_COMPLETION_CHANGES_REQUESTED.',
  requestChangesSchema,
  { status: 200, schema: workOrderSubmissionSchema, description: 'The updated submission.' },
  [401, 403, 404, 409, 422],
  z.object({ submissionId: z.string() }),
);
path(
  'post',
  '/work-orders/{id}/completion/accept',
  'acceptWorkOrderCompletion',
  'Manager verification and acceptance — the only way to reach COMPLETED.',
  'Requires `work_orders.manage`. From ISSUED, SCHEDULED or IN_PROGRESS (409 COMPLETION_NOT_ALLOWED_IN_STATUS otherwise). 422 ' +
    'COMPLETION_REQUIREMENTS_UNSATISFIED with details.missing[{requirementId, kind, label, minimumCount, satisfiedCount, ' +
    'exceptionAllowed}] while a mandatory requirement is unmet and not excepted. submissionId (optional) must be a RECEIVED ' +
    'completion report; when omitted the latest RECEIVED report (if any) is accepted. Records an insert-only acceptance with ' +
    'a frozen requirements snapshot; contractor compliance problems are returned as warnings[] (never blocks). Notifies the ' +
    'reporter (policy notifyReporterOnAcceptance, plain status only). Does NOT approve invoices, pay, release the commitment ' +
    'or close out.',
  acceptCompletionSchema,
  {
    status: 200,
    schema: z.object({
      workOrder: workOrderSchema,
      acceptance: acceptanceSchema,
      warnings: z.array(z.object({ code: z.string(), message: z.string(), reason: z.string() })),
    }),
    description: 'Accepted.',
  },
  [401, 403, 404, 409, 422],
);
path(
  'post',
  '/work-orders/{id}/completion/requirement-exceptions',
  'grantWorkOrderRequirementException',
  'Grants an exception for one applicable completion requirement (reason ≥ 10 characters).',
  'Requires `work_orders.issue`. 409 REQUIREMENT_EXCEPTION_NOT_PERMITTED when the requirement’s exceptionPolicy is ' +
    'NOT_ALLOWED; 404 when the requirement does not apply to this work order; 409 when already granted or the work order is ' +
    'not ISSUED/SCHEDULED/IN_PROGRESS. Activity WORK_ORDER_REQUIREMENT_EXCEPTION_GRANTED.',
  grantRequirementExceptionSchema,
  { status: 201, schema: exceptionSchema, description: 'The exception.' },
  [401, 403, 404, 409, 422],
);
path(
  'post',
  '/work-orders/{id}/submission-links',
  'createWorkOrderSubmissionLink',
  'Issues a purpose-scoped, expiring contractor submission link and emails it to the contractor.',
  'Requires `work_orders.manage`; the INVOICE purpose also `financials.manage` (403). 409 SUBMISSION_LINK_NOT_ALLOWED when ' +
    'no ACTIVE contractor is assigned, the work order is not issued, it is financially closed, COMPLETION_FEEDBACK is ' +
    'requested on a COMPLETED/CANCELLED work order, or INVOICE on a CANCELLED one without a retained outstanding commitment. ' +
    'expiresInDays defaults to WORK_ORDER_SUBMISSION_LINK_EXPIRY_DAYS (max 30). The raw link is never returned; emailStatus is ' +
    'truthful (SUPPRESSED when email is disabled). Activity WORK_ORDER_FEEDBACK_REQUESTED. Separate from the M6 read-only ' +
    'document link.',
  createSubmissionLinkSchema,
  { status: 201, schema: submissionLinkSchema, description: 'The link (state only).' },
  [401, 403, 404, 409, 422],
);
path(
  'get',
  '/work-orders/{id}/submission-links',
  'listWorkOrderSubmissionLinks',
  'Lists the work order’s contractor submission links (state only, never token values).',
  'Requires `work_orders.manage`.',
  null,
  { status: 200, schema: z.array(submissionLinkSchema), description: 'Links, newest first.' },
  [401, 403, 404],
);
path(
  'post',
  '/work-orders/{id}/submission-links/revoke',
  'revokeWorkOrderSubmissionLinks',
  'Revokes one submission link (linkId) or every active one.',
  'Requires `work_orders.manage`. Links are also revoked automatically on cancellation, contractor change and financial ' +
    'closeout. Activity WORK_ORDER_SUBMISSION_LINK_REVOKED.',
  revokeSubmissionLinkSchema,
  { status: 200, schema: z.object({ revokedCount: z.number().int() }), description: 'Number revoked.' },
  [401, 403, 404, 422],
);
