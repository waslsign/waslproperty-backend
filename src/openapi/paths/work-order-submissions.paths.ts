import { z } from 'zod';
import {
  publicCompletionSchema,
  publicInvoiceSchema,
  publicPresignAttachmentSchema,
  publicProgressSchema,
  publicRegisterAttachmentSchema,
  submissionOtpSchema,
} from '../../modules/work-orders/work-order-completion.schemas.js';
import { commonErrors, jsonContent } from '../components/common.schemas.js';
import { registry, SECURITY_PUBLIC } from '../registry.js';

/**
 * M7 phase B2 — maintenance-m7-architecture-design.md §8.2: the public,
 * unauthenticated contractor submission link. Every failure of the liveness
 * check (unknown / revoked / expired token, other organisation, contractor
 * changed or inactive, work order financially closed, no granted purpose
 * usable in the current status) is the same 404. Anything beyond the
 * envelope needs the `X-Submission-Session` header minted by verify-otp
 * (401 SUBMISSION_VERIFICATION_REQUIRED otherwise). Writes need an
 * `Idempotency-Key` UUID header. Rate-limited per IP (30 / 15 min per
 * route), OTP requests per link (5 / hour) and uploads per link (20 / hour).
 * The M6 read-only document token is never accepted here.
 */
const TAG = 'Contractor submission link (public)';

const tokenParam = z.object({ token: z.string() });
const sessionHeader = z.object({
  'x-submission-session': z.string().openapi({ description: 'Verification session from POST /verify-otp (held in memory by the page).' }),
});
const writeHeaders = sessionHeader.extend({
  'idempotency-key': z.string().uuid().openapi({ description: 'UUID per submission, reused on retry. Same key + same body → 200 replay; same key + different body → 409 IDEMPOTENCY_KEY_REUSED; missing → 422 SUBMISSION_IDEMPOTENCY_KEY_REQUIRED.' }),
});
const purposes = z.array(z.enum(['COMPLETION_FEEDBACK', 'INVOICE']));
const attachmentKind = z.string().openapi({ example: 'COMPLETION_PHOTO' });

const publicSubmissionSchema = registry.register(
  'PublicWorkOrderSubmission',
  z.object({
    id: z.string(),
    kind: z.enum(['PROGRESS_UPDATE', 'COMPLETION_REPORT', 'INVOICE']),
    status: z.enum(['RECEIVED', 'CHANGES_REQUESTED', 'ACCEPTED', 'SUPERSEDED', 'CONVERTED', 'REJECTED']),
    notes: z.string().nullable(),
    reportedCompletedOn: z.string().nullable(),
    declaredInvoice: z
      .object({
        invoiceNumber: z.string().nullable(),
        invoiceDate: z.string().nullable(),
        totalAmount: z.string().nullable(),
        gstAmount: z.string().nullable(),
        currencyCode: z.string().nullable(),
        invoiceKind: z.string().nullable(),
      })
      .nullable(),
    reviewNotes: z.string().nullable().openapi({ description: 'The reviewer’s reason, only when CHANGES_REQUESTED or REJECTED.' }),
    attachments: z.array(z.object({ id: z.string(), kind: attachmentKind, kindLabel: z.string(), fileName: z.string(), contentType: z.string(), fileSize: z.number().int(), createdAt: z.string().datetime() })),
    createdAt: z.string().datetime(),
    replayed: z.boolean().optional().openapi({ description: 'Write responses only: true when this is an Idempotency-Key replay (HTTP 200).' }),
  }),
);

const presignResponse = z.object({ storageKey: z.string(), uploadUrl: z.string(), expiresInSeconds: z.number().int(), maxFileSize: z.number().int() });

const errors = (...codes: Array<401 | 403 | 404 | 409 | 422 | 429>) => Object.fromEntries(codes.map((c) => [c, commonErrors[c]]));

registry.registerPath({
  method: 'get',
  path: '/work-order-submissions/{token}',
  operationId: 'getPublicWorkOrderSubmission',
  tags: [TAG],
  summary: 'The link’s non-confidential envelope (no amounts, no site details).',
  description: '`purposes` lists only the granted purposes usable now. `sessionValid` reflects an optional X-Submission-Session header.',
  security: SECURITY_PUBLIC,
  request: { params: tokenParam },
  responses: {
    200: jsonContent(
      z.object({
        organisationName: z.string(),
        propertyName: z.string(),
        workOrderReference: z.string(),
        workOrderTitle: z.string(),
        contractorName: z.string(),
        purposes,
        message: z.string().nullable(),
        expiresAt: z.string().datetime(),
        verified: z.boolean(),
        sessionValid: z.boolean(),
      }),
      'Envelope.',
    ),
    ...errors(404, 429),
  },
});

registry.registerPath({
  method: 'post',
  path: '/work-order-submissions/{token}/request-otp',
  operationId: 'requestWorkOrderSubmissionOtp',
  tags: [TAG],
  summary: 'Sends a 6-digit one-time code (10 minutes, 5 attempts) to the contractor’s email.',
  description:
    'A new code invalidates any earlier code and verification session. 202 with the truthful email outcome (`sent` is true only ' +
    'when emailStatus is SENT; SUPPRESSED when outbound email is disabled). 409 when the email provider fails (nothing stored).',
  security: SECURITY_PUBLIC,
  request: { params: tokenParam },
  responses: {
    202: jsonContent(z.object({ sent: z.boolean(), emailStatus: z.enum(['SENT', 'SUPPRESSED']) }), 'Code issued.'),
    ...errors(404, 409, 429),
  },
});

registry.registerPath({
  method: 'post',
  path: '/work-order-submissions/{token}/verify-otp',
  operationId: 'verifyWorkOrderSubmissionOtp',
  tags: [TAG],
  summary: 'Verifies (and consumes) the code; returns a 30-minute, browser-bound verification session.',
  description: '401 incorrect code (attempt counted); 409 no active code / too many attempts.',
  security: SECURITY_PUBLIC,
  request: { params: tokenParam, body: { content: { 'application/json': { schema: submissionOtpSchema } } } },
  responses: {
    200: jsonContent(z.object({ verified: z.literal(true), sessionToken: z.string(), sessionExpiresAt: z.string().datetime() }), 'Verified.'),
    ...errors(401, 404, 409, 422, 429),
  },
});

registry.registerPath({
  method: 'get',
  path: '/work-order-submissions/{token}/details',
  operationId: 'getWorkOrderSubmissionDetails',
  tags: [TAG],
  summary: 'Contractor-facing details, evidence requirements and the contractor’s own submissions.',
  description:
    'The commercial summary is the gross figures printed on the issued document (no budget or commitment data); null before ' +
    'issuance. completionRequirements is empty unless COMPLETION_FEEDBACK is usable now.',
  security: SECURITY_PUBLIC,
  request: { params: tokenParam, headers: sessionHeader },
  responses: {
    200: jsonContent(
      z.object({
        organisationName: z.string(),
        propertyName: z.string(),
        contractorName: z.string(),
        workOrder: z.object({
          reference: z.string(),
          title: z.string(),
          description: z.string(),
          status: z.string(),
          scheduledAt: z.string().datetime().nullable(),
          issuedDocumentVersion: z.number().int().nullable(),
        }),
        purposes,
        message: z.string().nullable(),
        expiresAt: z.string().datetime(),
        sessionExpiresAt: z.string().datetime().nullable(),
        commercialSummary: z
          .object({ currencyCode: z.string(), originalQuotation: z.string(), approvedVariations: z.string(), totalAuthorised: z.string() })
          .nullable(),
        completionRequirements: z.array(
          z.object({ kind: attachmentKind, label: z.string(), minimumCount: z.number().int(), mandatory: z.boolean(), description: z.string().nullable(), satisfiedCount: z.number().int() }),
        ),
        submissions: z.array(publicSubmissionSchema),
        pendingAttachments: z.array(z.object({ id: z.string(), kind: attachmentKind, kindLabel: z.string(), fileName: z.string(), contentType: z.string(), fileSize: z.number().int(), createdAt: z.string().datetime() })),
        limits: z.object({ maxFileSize: z.number().int(), submissionsRemaining: z.number().int(), uploadsRemaining: z.number().int() }),
      }),
      'Details.',
    ),
    ...errors(401, 404, 429),
  },
});

registry.registerPath({
  method: 'post',
  path: '/work-order-submissions/{token}/attachments/presign',
  operationId: 'presignWorkOrderSubmissionAttachment',
  tags: [TAG],
  summary: 'Presigned upload URL (SUPPLIER_INVOICE needs the INVOICE purpose; other kinds COMPLETION_FEEDBACK).',
  description: '403 SUBMISSION_PURPOSE_NOT_GRANTED; 409 SUBMISSION_LIMIT_REACHED (50 uploads per link); 422 EVIDENCE_FILE_INVALID.',
  security: SECURITY_PUBLIC,
  request: { params: tokenParam, headers: sessionHeader, body: { content: { 'application/json': { schema: publicPresignAttachmentSchema } } } },
  responses: { 200: jsonContent(presignResponse, 'PUT the bytes to uploadUrl, then register.'), ...errors(401, 403, 404, 409, 422, 429) },
});

registry.registerPath({
  method: 'post',
  path: '/work-order-submissions/{token}/attachments',
  operationId: 'registerWorkOrderSubmissionAttachment',
  tags: [TAG],
  summary: 'Registers an uploaded file (server verifies size, magic bytes and sha256; refuses and deletes on mismatch).',
  description: 'The upload stays a draft (not counted as evidence) until a submission claims it.',
  security: SECURITY_PUBLIC,
  request: { params: tokenParam, headers: sessionHeader, body: { content: { 'application/json': { schema: publicRegisterAttachmentSchema } } } },
  responses: {
    201: jsonContent(
      z.object({ attachmentId: z.string(), id: z.string(), kind: attachmentKind, kindLabel: z.string(), fileName: z.string(), contentType: z.string(), fileSize: z.number().int(), createdAt: z.string().datetime() }),
      'Registered.',
    ),
    ...errors(401, 403, 404, 409, 422, 429),
  },
});

const writeDescription =
  'Same Idempotency-Key + same body → 200 with the original submission (`replayed: true`); different body → 409 ' +
  'IDEMPOTENCY_KEY_REUSED. 409 SUBMISSION_LIMIT_REACHED after 20 submissions per link. attachmentIds must be this link’s own ' +
  'unclaimed uploads (422 otherwise). A submission never accepts the work, creates an invoice, approves, pays or closes out.';

registry.registerPath({
  method: 'post',
  path: '/work-order-submissions/{token}/progress',
  operationId: 'submitWorkOrderProgress',
  tags: [TAG],
  summary: 'Submits a progress update (COMPLETION_FEEDBACK purpose).',
  description: writeDescription,
  security: SECURITY_PUBLIC,
  request: { params: tokenParam, headers: writeHeaders, body: { content: { 'application/json': { schema: publicProgressSchema } } } },
  responses: { 201: jsonContent(publicSubmissionSchema, 'Created.'), 200: jsonContent(publicSubmissionSchema, 'Replay.'), ...errors(401, 403, 404, 409, 422, 429) },
});

registry.registerPath({
  method: 'post',
  path: '/work-order-submissions/{token}/completion',
  operationId: 'submitWorkOrderCompletion',
  tags: [TAG],
  summary: 'Submits a completion report (COMPLETION_FEEDBACK purpose); supersedes the previous open report.',
  description: writeDescription,
  security: SECURITY_PUBLIC,
  request: { params: tokenParam, headers: writeHeaders, body: { content: { 'application/json': { schema: publicCompletionSchema } } } },
  responses: { 201: jsonContent(publicSubmissionSchema, 'Created.'), 200: jsonContent(publicSubmissionSchema, 'Replay.'), ...errors(401, 403, 404, 409, 422, 429) },
});

registry.registerPath({
  method: 'post',
  path: '/work-order-submissions/{token}/invoices',
  operationId: 'submitWorkOrderInvoice',
  tags: [TAG],
  summary: 'Submits an invoice (INVOICE purpose): declared, unverified values plus the uploaded invoice document.',
  description:
    `${writeDescription} attachmentId must be a SUPPLIER_INVOICE uploaded through this link. 409 DUPLICATE_INVOICE_DOCUMENT when ` +
    'the same document (sha256) is already a non-rejected invoice document in the organisation. Never creates a supplier ' +
    'invoice or journal — staff convert or reject it.',
  security: SECURITY_PUBLIC,
  request: { params: tokenParam, headers: writeHeaders, body: { content: { 'application/json': { schema: publicInvoiceSchema } } } },
  responses: { 201: jsonContent(publicSubmissionSchema, 'Created.'), 200: jsonContent(publicSubmissionSchema, 'Replay.'), ...errors(401, 403, 404, 409, 422, 429) },
});
