import { z } from 'zod';
import {
  createQuoteSchema,
  rejectQuoteSchema,
  reviseQuoteSchema,
  setWorkflowModeSchema,
  submitQuoteSchema,
} from '../../modules/quotes/quotes.schemas.js';
import {
  awardQuoteRoundSchema,
  cancelQuoteRoundSchema,
  createFollowUpQuoteRoundSchema,
  createQuoteRoundSchema,
  inviteContractorsSchema,
  presignQuoteAttachmentSchema,
  quoteAttachmentDocumentTypes,
  registerQuoteAttachmentSchema,
  removeQuoteAttachmentSchema,
  replaceQuoteAttachmentSchema,
  rfqPublicSubmitSchema,
  updateComparisonNotesSchema,
} from '../../modules/quotes/quote-rounds.schemas.js';
import { createQuoteClarificationMessageSchema } from '../../modules/quotes/quote-clarification.schemas.js';
import { correctExtractedFieldSchema } from '../../modules/quotes/quote-extraction.schemas.js';
import { commonErrors, jsonContent } from '../components/common.schemas.js';
import {
  contractorQuoteSchema,
  contractorSchema,
  quoteRoundSchema,
} from '../components/entities.schemas.js';
import { registry, SECURITY_CUSTOMER, SECURITY_PUBLIC } from '../registry.js';

const TAG = 'Procurement';

const quoteIdParam = registry.register('QuoteIdParam', z.object({ id: z.string() }));
const quoteRoundIdParam = registry.register('QuoteRoundIdParam', z.object({ id: z.string() }));
const quoteRoundInvitationIdParam = registry.register(
  'QuoteRoundInvitationIdParam',
  z.object({ id: z.string() }),
);
const maintenanceRequestIdParam = registry.register(
  'QuoteMaintenanceRequestIdParam',
  z.object({ maintenanceRequestId: z.string() }),
);
const rfqTokenParam = registry.register('RfqTokenParam', z.object({ token: z.string() }));

const quoteClarificationMessageSchema = registry.register(
  'QuoteClarificationMessage',
  z.object({
    id: z.string(),
    quoteRoundInvitationId: z.string(),
    senderType: z.enum(['MANAGER', 'CONTRACTOR']),
    senderUserId: z.string().nullable(),
    body: z.string(),
    createdAt: z.string().datetime(),
  }),
);

const attachmentSchema = registry.register(
  'QuoteAttachment',
  z.object({
    id: z.string(),
    fileName: z.string(),
    contentType: z.string(),
    fileSize: z.number().int(),
    documentType: z.enum(quoteAttachmentDocumentTypes),
    uploadedByUserId: z.string().nullable().optional(),
    replacesAttachmentId: z.string().nullable().optional(),
    createdAt: z.string().datetime(),
    url: z.string().url().optional(),
    extractionId: z.string().nullable().optional(),
    extractionStatus: z
      .enum(['PENDING', 'PROCESSING', 'COMPLETED', 'REQUIRES_REVIEW', 'FAILED', 'SUPERSEDED'])
      .nullable()
      .optional(),
  }),
);

// --- Quotes ---

registry.registerPath({
  method: 'post',
  path: '/quotes',
  operationId: 'createQuote',
  tags: [TAG],
  summary: 'Records a quote directly against a Work Order (the pre-M11 "Direct Work" path).',
  description:
    'Requires `quotes.manage` on the work order’s property.' +
    ' The quote becomes the work order’s governing quote and its amount the authorised original (`estimatedCost`). ' +
    '409 `AUTHORISED_AMOUNT_FROZEN` once the work order is issued or cancelled — use a variation instead.',
  security: SECURITY_CUSTOMER,
  request: { body: { content: { 'application/json': { schema: createQuoteSchema } } } },
  responses: {
    201: jsonContent(contractorQuoteSchema, 'Created.'),
    401: commonErrors[401],
    403: commonErrors[403],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'get',
  path: '/quotes/{id}',
  operationId: 'getQuote',
  tags: [TAG],
  summary: 'Returns one quote.',
  description: 'Requires `quotes.view`.',
  security: SECURITY_CUSTOMER,
  request: { params: quoteIdParam },
  responses: {
    200: jsonContent(contractorQuoteSchema, 'The quote.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'patch',
  path: '/quotes/{id}/submit',
  operationId: 'submitQuote',
  tags: [TAG],
  summary: 'Records a contractor’s commercial response on their behalf (staff-entered).',
  description:
    'Requires `quotes.manage`. A contractor submitting through their own RFQ link uses the public endpoint instead.',
  security: SECURITY_CUSTOMER,
  request: {
    params: quoteIdParam,
    body: { content: { 'application/json': { schema: submitQuoteSchema } } },
  },
  responses: {
    200: jsonContent(contractorQuoteSchema, 'Submitted.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'patch',
  path: '/quotes/{id}/workflow-mode',
  operationId: 'setQuoteWorkflowMode',
  tags: [TAG],
  summary:
    'Chooses the Approval & Acceptance workflow for this quote (NONE/approval/signature/both).',
  description:
    'Requires `quotes.manage`. Must meet or exceed the organisation’s policy-required minimum.',
  security: SECURITY_CUSTOMER,
  request: {
    params: quoteIdParam,
    body: { content: { 'application/json': { schema: setWorkflowModeSchema } } },
  },
  responses: {
    200: jsonContent(contractorQuoteSchema, 'Updated.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'patch',
  path: '/quotes/{id}/decline',
  operationId: 'declineQuote',
  tags: [TAG],
  summary: 'Records that a contractor declined to quote.',
  security: SECURITY_CUSTOMER,
  request: { params: quoteIdParam },
  responses: {
    200: jsonContent(contractorQuoteSchema, 'Declined.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'patch',
  path: '/quotes/{id}/withdraw',
  operationId: 'withdrawQuote',
  tags: [TAG],
  summary: 'Withdraws a previously submitted quote.',
  security: SECURITY_CUSTOMER,
  request: { params: quoteIdParam },
  responses: {
    200: jsonContent(contractorQuoteSchema, 'Withdrawn.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
  },
});

registry.registerPath({
  method: 'post',
  path: '/quotes/{id}/approve',
  operationId: 'approveQuote',
  tags: [TAG],
  summary: 'Approves a quote under the native WaslProp Approval workflow.',
  description:
    'Requires `quotes.approve`. Only meaningful when workflowMode includes APPROVAL_ONLY.',
  security: SECURITY_CUSTOMER,
  request: { params: quoteIdParam },
  responses: {
    200: jsonContent(contractorQuoteSchema, 'Approved.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
  },
});

registry.registerPath({
  method: 'post',
  path: '/quotes/{id}/reject',
  operationId: 'rejectQuote',
  tags: [TAG],
  summary: 'Rejects a quote under the native WaslProp Approval workflow.',
  description: 'Requires `quotes.approve`.',
  security: SECURITY_CUSTOMER,
  request: {
    params: quoteIdParam,
    body: { content: { 'application/json': { schema: rejectQuoteSchema } } },
  },
  responses: {
    200: jsonContent(contractorQuoteSchema, 'Rejected.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'post',
  path: '/quotes/{id}/revise',
  operationId: 'reviseQuote',
  tags: [TAG],
  summary: 'Supersedes a quote with a brand-new commercial offer, starting a fresh workflow decision.',
  description:
    'Requires `quotes.manage`. Allowed only once the quote has real commercial content ' +
    '(SUBMITTED/UNDER_REVIEW/APPROVED/REJECTED). Marks the prior quote SUPERSEDED (never mutated), ' +
    'repoints the Work Order’s selectedQuoteId if it pointed at the prior quote, and automatically ' +
    're-raises any currently-PENDING committee approval request for the same job.' +
    ' Revising a work order’s governing quote before issuance also sets the work order’s authorised original (`estimatedCost`) to the revised amount.',
  security: SECURITY_CUSTOMER,
  request: {
    params: quoteIdParam,
    body: { content: { 'application/json': { schema: reviseQuoteSchema } } },
  },
  responses: {
    201: jsonContent(contractorQuoteSchema, 'The new, revised quote.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

// --- Quote Rounds (RFQ) ---

registry.registerPath({
  method: 'post',
  path: '/quote-rounds',
  operationId: 'createQuoteRound',
  tags: [TAG],
  summary:
    'Opens a new Request for Quote (RFQ) round for a maintenance request, inviting contractors immediately.',
  description:
    'Requires `quotes.manage` on the maintenance request’s property.' +
    ' 409 `MAINTENANCE_REQUEST_CLOSED_FOR_WORK` when the request is REJECTED, CANCELLED or CLOSED.',
  security: SECURITY_CUSTOMER,
  request: { body: { content: { 'application/json': { schema: createQuoteRoundSchema } } } },
  responses: {
    201: jsonContent(quoteRoundSchema, 'Opened and invitations sent.'),
    401: commonErrors[401],
    403: commonErrors[403],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'get',
  path: '/quote-rounds/by-request/{maintenanceRequestId}',
  operationId: 'getQuoteRoundByMaintenanceRequest',
  tags: [TAG],
  summary: 'Returns the RFQ round (if any) for a maintenance request.',
  description: 'Requires `quotes.view`.',
  security: SECURITY_CUSTOMER,
  request: { params: maintenanceRequestIdParam },
  responses: {
    200: jsonContent(quoteRoundSchema, 'The round.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'get',
  path: '/quote-rounds/by-request/{maintenanceRequestId}/eligible-contractors',
  operationId: 'getEligibleContractorsForRequest',
  tags: [TAG],
  summary:
    'Lists contractors eligible to be invited to quote on this request, based on trade and compliance.',
  description: 'Requires `quotes.manage`.',
  security: SECURITY_CUSTOMER,
  request: { params: maintenanceRequestIdParam },
  responses: {
    200: jsonContent(z.array(contractorSchema), 'Eligible contractors.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'get',
  path: '/quote-rounds/{id}',
  operationId: 'getQuoteRound',
  tags: [TAG],
  summary: 'Returns one RFQ round, including invitations and submitted quotes.',
  description: 'Requires `quotes.view`.',
  security: SECURITY_CUSTOMER,
  request: { params: quoteRoundIdParam },
  responses: {
    200: jsonContent(quoteRoundSchema, 'The round.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'post',
  path: '/quote-rounds/{id}/invitations',
  operationId: 'inviteContractors',
  tags: [TAG],
  summary: 'Invites additional contractors to an open RFQ round.',
  description: 'Requires `quotes.manage`.',
  security: SECURITY_CUSTOMER,
  request: {
    params: quoteRoundIdParam,
    body: { content: { 'application/json': { schema: inviteContractorsSchema } } },
  },
  responses: {
    200: jsonContent(quoteRoundSchema, 'Invitations sent.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'post',
  path: '/quote-rounds/{id}/award',
  operationId: 'awardQuoteRound',
  tags: [TAG],
  summary:
    'Awards the round to one contractor’s quote, re-checking eligibility and creating the Work Order.',
  description:
    'Requires `quotes.approve`. Fails with 409 if the chosen contractor no longer passes eligibility.' +
    ' 409 `MAINTENANCE_REQUEST_CLOSED_FOR_WORK` when the request is REJECTED, CANCELLED or CLOSED.',
  security: SECURITY_CUSTOMER,
  request: {
    params: quoteRoundIdParam,
    body: { content: { 'application/json': { schema: awardQuoteRoundSchema } } },
  },
  responses: {
    200: jsonContent(quoteRoundSchema, 'Awarded.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'post',
  path: '/quote-rounds/{id}/cancel',
  operationId: 'cancelQuoteRound',
  tags: [TAG],
  summary: 'Cancels an open RFQ round.',
  description: 'Requires `quotes.manage`.',
  security: SECURITY_CUSTOMER,
  request: {
    params: quoteRoundIdParam,
    body: { content: { 'application/json': { schema: cancelQuoteRoundSchema } } },
  },
  responses: {
    200: jsonContent(quoteRoundSchema, 'Cancelled.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'post',
  path: '/quote-rounds/{id}/follow-up',
  operationId: 'createFollowUpQuoteRound',
  tags: [TAG],
  summary: 'Opens a new RFQ round after a prior round’s rejection, re-running eligibility fresh.',
  description:
    'Requires `quotes.manage`. Only valid once the prior round is CANCELLED. Copies scope/title/' +
    'category/priority from the prior round; carries no approval or compliance state forward.' +
    ' 409 `MAINTENANCE_REQUEST_CLOSED_FOR_WORK` when the request is REJECTED, CANCELLED or CLOSED.',
  security: SECURITY_CUSTOMER,
  request: {
    params: quoteRoundIdParam,
    body: { content: { 'application/json': { schema: createFollowUpQuoteRoundSchema } } },
  },
  responses: {
    201: jsonContent(quoteRoundSchema, 'Opened and invitations sent.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'put',
  path: '/quote-rounds/{id}/comparison-notes',
  operationId: 'updateComparisonNotes',
  tags: [TAG],
  summary: 'Saves the manager’s editable comparison commentary for an RFQ round.',
  description:
    'Requires `quotes.manage`. Also pre-fills the committee submission pack’s manager-notes field ' +
    'at submission time.',
  security: SECURITY_CUSTOMER,
  request: {
    params: quoteRoundIdParam,
    body: { content: { 'application/json': { schema: updateComparisonNotesSchema } } },
  },
  responses: {
    200: jsonContent(quoteRoundSchema, 'Saved.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'post',
  path: '/quote-rounds/invitations/{id}/remind',
  operationId: 'sendQuoteRoundReminder',
  tags: [TAG],
  summary: 'Resends the RFQ invitation email to a contractor who has not yet responded.',
  description:
    'Requires `quotes.manage`. Refused (409) if the invitation’s quote is no longer REQUESTED, or ' +
    'inside the 24h reminder cooldown. Resends the identical RFQ email — the token is never reissued.',
  security: SECURITY_CUSTOMER,
  request: { params: quoteRoundInvitationIdParam },
  responses: {
    200: jsonContent(quoteRoundSchema, 'Reminder sent.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
  },
});

registry.registerPath({
  method: 'get',
  path: '/quote-rounds/invitations/{id}/clarifications',
  operationId: 'listQuoteClarifications',
  tags: [TAG],
  summary: 'Lists the clarification thread for one RFQ invitation (staff side).',
  description: 'Requires `quotes.manage`.',
  security: SECURITY_CUSTOMER,
  request: { params: quoteRoundInvitationIdParam },
  responses: {
    200: jsonContent(z.object({ items: z.array(quoteClarificationMessageSchema) }), 'The thread, oldest first.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'post',
  path: '/quote-rounds/invitations/{id}/clarifications',
  operationId: 'askQuoteClarification',
  tags: [TAG],
  summary: 'Posts a manager’s clarification question to the invited contractor.',
  description: 'Requires `quotes.manage`. Notifies the contractor by email.',
  security: SECURITY_CUSTOMER,
  request: {
    params: quoteRoundInvitationIdParam,
    body: { content: { 'application/json': { schema: createQuoteClarificationMessageSchema } } },
  },
  responses: {
    201: jsonContent(quoteClarificationMessageSchema, 'Posted.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'post',
  path: '/quote-rounds/quotes/{id}/attachments/presign',
  operationId: 'presignQuoteAttachment',
  tags: [TAG],
  summary: 'Requests a presigned upload URL for a quote document.',
  description: 'Requires `quotes.manage` (staff uploading on a contractor’s behalf).',
  security: SECURITY_CUSTOMER,
  request: {
    params: quoteIdParam,
    body: { content: { 'application/json': { schema: presignQuoteAttachmentSchema } } },
  },
  responses: {
    200: jsonContent(
      z.object({
        uploadUrl: z.string().url(),
        storageKey: z.string(),
        expiresInSeconds: z.number().int(),
      }),
      'Presigned upload.',
    ),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'post',
  path: '/quote-rounds/quotes/{id}/attachments',
  operationId: 'registerQuoteAttachment',
  tags: [TAG],
  summary: 'Registers a quote attachment after upload.',
  description:
    'Requires `quotes.manage`. Refused (409) once the quote reaches a terminal status (SUPERSEDED/DECLINED/WITHDRAWN/EXPIRED/NOT_SELECTED), or once the quote already holds the maximum number of active documents.',
  security: SECURITY_CUSTOMER,
  request: {
    params: quoteIdParam,
    body: { content: { 'application/json': { schema: registerQuoteAttachmentSchema } } },
  },
  responses: {
    201: jsonContent(attachmentSchema, 'Registered.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'get',
  path: '/quote-rounds/quotes/{id}/attachments',
  operationId: 'listQuoteAttachments',
  tags: [TAG],
  summary: 'Lists a quote’s active (non-removed) attachments.',
  description: 'Requires `quotes.view`.',
  security: SECURITY_CUSTOMER,
  request: { params: quoteIdParam },
  responses: {
    200: jsonContent(z.array(attachmentSchema), 'Attachments.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

const attachmentIdParam = registry.register(
  'QuoteAttachmentIdParam',
  z.object({ id: z.string(), attachmentId: z.string() }),
);

registry.registerPath({
  method: 'post',
  path: '/quote-rounds/quotes/{id}/attachments/{attachmentId}/replace',
  operationId: 'replaceQuoteAttachment',
  tags: [TAG],
  summary: 'Replaces a document, soft-deleting the one it supersedes.',
  description:
    'Requires `quotes.manage`. The replaced document is marked REMOVED, never deleted — its history stays available for audit. If this quote currently governs a PENDING committee approval request, replacing one of its documents re-raises that request via the same M3 material-change-resubmission mechanism `revise` uses.',
  security: SECURITY_CUSTOMER,
  request: {
    params: attachmentIdParam,
    body: { content: { 'application/json': { schema: replaceQuoteAttachmentSchema } } },
  },
  responses: {
    201: jsonContent(attachmentSchema, 'Replaced.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'delete',
  path: '/quote-rounds/quotes/{id}/attachments/{attachmentId}',
  operationId: 'removeQuoteAttachment',
  tags: [TAG],
  summary: 'Removes (soft-deletes) a document from a quote.',
  description:
    'Requires `quotes.manage`. Soft-delete only — the row and its S3 object are preserved for audit. If this quote currently governs a PENDING committee approval request, removing one of its documents re-raises that request.',
  security: SECURITY_CUSTOMER,
  request: {
    params: attachmentIdParam,
    body: { content: { 'application/json': { schema: removeQuoteAttachmentSchema } } },
  },
  responses: {
    200: jsonContent(attachmentSchema, 'Removed.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
  },
});

// --- M5 — AI Quotation Intelligence ---

const extractedFieldSchema = registry.register(
  'QuoteExtractedField',
  z.object({
    id: z.string(),
    fieldPath: z.string(),
    value: z.unknown(),
    currentValue: z.unknown(),
    confidenceScore: z.union([z.number(), z.string()]),
    confidence: z.enum(['HIGH', 'REVIEW', 'LOW']),
    sourceType: z.enum(['PDF_TEXT', 'OCR', 'VISION', 'AI_INTERPRETATION', 'CSV_PARSE', 'XLSX_PARSE', 'DERIVED']),
    sourcePage: z.number().int().nullable(),
    evidence: z.string().nullable(),
    extractionMethod: z.string(),
    acceptedAt: z.string().datetime().nullable(),
    acceptedByUserId: z.string().nullable(),
    createdAt: z.string().datetime(),
  }),
);

const quoteExtractionSchema = registry.register(
  'QuoteExtraction',
  z.object({
    id: z.string(),
    contractorQuoteAttachmentId: z.string(),
    contractorQuoteId: z.string(),
    status: z.enum(['PENDING', 'PROCESSING', 'COMPLETED', 'REQUIRES_REVIEW', 'FAILED', 'SUPERSEDED']),
    requestedByUserId: z.string(),
    requestedAt: z.string().datetime(),
    completedAt: z.string().datetime().nullable(),
    failureReason: z.string().nullable(),
    fields: z.array(extractedFieldSchema).optional(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  }),
);

const extractionIdParam = registry.register(
  'QuoteExtractionIdParam',
  z.object({ id: z.string(), extractionId: z.string() }),
);
const extractionFieldIdParam = registry.register(
  'QuoteExtractionFieldIdParam',
  z.object({ id: z.string(), extractionId: z.string(), fieldId: z.string() }),
);

registry.registerPath({
  method: 'post',
  path: '/quote-rounds/quotes/{id}/attachments/{attachmentId}/extraction',
  operationId: 'requestQuoteExtraction',
  tags: [TAG],
  summary: 'Requests (or re-requests) AI extraction of a quotation document.',
  description:
    'Requires `quotes.manage`. Never automatic — always this explicit action. Rejected (409) while an extraction is already PENDING/PROCESSING for this attachment, or once any of its fields has already been reviewed (accepted or corrected) — replace the document to get a genuinely fresh extraction instead.',
  security: SECURITY_CUSTOMER,
  request: { params: attachmentIdParam },
  responses: {
    201: jsonContent(quoteExtractionSchema, 'Extraction requested/queued.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
  },
});

registry.registerPath({
  method: 'get',
  path: '/quote-rounds/quotes/{id}/extractions/{extractionId}',
  operationId: 'getQuoteExtraction',
  tags: [TAG],
  summary: 'Reads one extraction and its extracted fields.',
  description: 'Requires `quotes.view`.',
  security: SECURITY_CUSTOMER,
  request: { params: extractionIdParam },
  responses: {
    200: jsonContent(quoteExtractionSchema, 'Extraction with fields.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'post',
  path: '/quote-rounds/quotes/{id}/extractions/{extractionId}/fields/{fieldId}/correct',
  operationId: 'correctQuoteExtractedField',
  tags: [TAG],
  summary: 'Records a human correction to one extracted field.',
  description:
    'Requires `quotes.manage`. Appends a ContractorQuoteFieldCorrection audit row (previous → new value, who, when, optional reason) before updating the field’s own currentValue; confidence is forced to HIGH since a human has now explicitly confirmed this value.',
  security: SECURITY_CUSTOMER,
  request: {
    params: extractionFieldIdParam,
    body: { content: { 'application/json': { schema: correctExtractedFieldSchema } } },
  },
  responses: {
    200: jsonContent(extractedFieldSchema, 'Corrected.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'post',
  path: '/quote-rounds/quotes/{id}/extractions/{extractionId}/fields/{fieldId}/accept',
  operationId: 'acceptQuoteExtractedField',
  tags: [TAG],
  summary: 'Confirms an extracted field is correct as extracted, with no change needed.',
  description:
    'Requires `quotes.manage`. Only a field with acceptedAt set (or a correction history) is ever eligible for promoteToQuote — an AI-only, never-reviewed value is never promoted.',
  security: SECURITY_CUSTOMER,
  request: { params: extractionFieldIdParam },
  responses: {
    200: jsonContent(extractedFieldSchema, 'Accepted.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'post',
  path: '/quote-rounds/quotes/{id}/extractions/{extractionId}/promote',
  operationId: 'promoteQuoteExtraction',
  tags: [TAG],
  summary: 'Promotes every accepted extracted field onto a new quote revision.',
  description:
    'Requires `quotes.manage`. Reuses QuotesService.reviseQuote wholesale — never mutates the quote in place — so this carries the exact same supersede-and-repoint-the-work-order and M3 approval-invalidation behaviour as a manual revision. Every non-promoted field is carried forward unchanged. A no-op (`promoted: false`, quote unchanged) when the accepted fields exactly match the quote’s existing values — an AI analysis alone never invalidates an approval.',
  security: SECURITY_CUSTOMER,
  request: { params: extractionIdParam },
  responses: {
    200: jsonContent(
      z.object({ promoted: z.boolean(), quote: contractorQuoteSchema }),
      'Promotion result.',
    ),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
  },
});

// --- M5 §1/§2/§6 — structured quote comparison ---

const comparisonSummarySchema = registry.register(
  'QuoteComparisonSummary',
  z.object({
    id: z.string(),
    maintenanceRequestId: z.string(),
    quoteIds: z.array(z.string()),
    aiGeneratedContent: z.unknown(),
    editedContent: z.unknown().nullable(),
    editedByUserId: z.string().nullable(),
    editedAt: z.string().datetime().nullable(),
    deterministicFindings: z.unknown(),
    status: z.enum(['DRAFT', 'REVIEWED', 'STALE', 'FINALISED']),
    staleAt: z.string().datetime().nullable(),
    reviewedAt: z.string().datetime().nullable(),
    reviewedByUserId: z.string().nullable(),
    supersededByComparisonId: z.string().nullable(),
    generatedByUserId: z.string(),
    generatedAt: z.string().datetime(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  }),
);

const comparisonMaintenanceRequestIdParam = registry.register(
  'QuoteComparisonMaintenanceRequestIdParam',
  z.object({ id: z.string() }),
);
const comparisonSummaryIdParam = registry.register(
  'QuoteComparisonSummaryIdParam',
  z.object({ id: z.string(), summaryId: z.string() }),
);
const updateComparisonSummaryBodySchema = registry.register(
  'UpdateQuoteComparisonSummaryInput',
  z.object({ content: z.record(z.unknown()) }),
);

registry.registerPath({
  method: 'get',
  path: '/maintenance-requests/{id}/comparison-summary',
  operationId: 'getQuoteComparisonSummary',
  tags: [TAG],
  summary: 'Reads the current (latest non-superseded) AI comparison summary for this request, if any.',
  description:
    'Requires `quotes.view`. Never triggers generation — returns `null` if none has ever been generated. M5’s own "never auto-reprocess on page refresh" rule applies here too: a manager must explicitly POST to the same path to generate or regenerate one.',
  security: SECURITY_CUSTOMER,
  request: { params: comparisonMaintenanceRequestIdParam },
  responses: {
    200: jsonContent(comparisonSummarySchema.nullable(), 'The current comparison summary, or null.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'post',
  path: '/maintenance-requests/{id}/comparison-summary',
  operationId: 'generateQuoteComparisonSummary',
  tags: [TAG],
  summary: 'Generates (or regenerates) the structured AI comparison summary for this request’s quotes.',
  description:
    'Requires `quotes.manage`. Skips the AI call entirely and returns the existing summary unchanged when nothing relevant (quotes, their documents, or extraction state) has changed since it was last generated. A summary already used in a committee submission (FINALISED) is never mutated in place — regenerating creates a fresh row and marks the old one superseded instead. Fails with 409 if there are no quotes on this request yet.',
  security: SECURITY_CUSTOMER,
  request: { params: comparisonMaintenanceRequestIdParam },
  responses: {
    201: jsonContent(comparisonSummarySchema, 'The generated (or unchanged, reused) comparison summary.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
  },
});

registry.registerPath({
  method: 'patch',
  path: '/maintenance-requests/{id}/comparison-summary/{summaryId}',
  operationId: 'updateQuoteComparisonSummary',
  tags: [TAG],
  summary: 'Records a manager’s edited copy of the comparison summary content.',
  description:
    'Requires `quotes.manage`. The original AI-generated content is never overwritten — this sets `editedContent` alongside it. Rejected (409) once the summary has been FINALISED into a committee submission.',
  security: SECURITY_CUSTOMER,
  request: {
    params: comparisonSummaryIdParam,
    body: { content: { 'application/json': { schema: updateComparisonSummaryBodySchema } } },
  },
  responses: {
    200: jsonContent(comparisonSummarySchema, 'Updated.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
  },
});

registry.registerPath({
  method: 'post',
  path: '/maintenance-requests/{id}/comparison-summary/{summaryId}/review',
  operationId: 'reviewQuoteComparisonSummary',
  tags: [TAG],
  summary: 'Marks a comparison summary as manager-reviewed.',
  description:
    'Requires `quotes.manage`. Rejected (409) if the summary is STALE (must be regenerated first) or already FINALISED.',
  security: SECURITY_CUSTOMER,
  request: { params: comparisonSummaryIdParam },
  responses: {
    200: jsonContent(comparisonSummarySchema, 'Reviewed.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
  },
});

// --- Public (token-based) RFQ contractor response ---

registry.registerPath({
  method: 'get',
  path: '/rfq/{token}',
  operationId: 'getRfqInvitation',
  tags: [TAG],
  summary:
    'Public — a contractor views an RFQ invitation via their secure link. No account required.',
  description:
    'Unauthenticated. Resolved purely from the high-entropy token in the URL — see Security → File Security.',
  security: SECURITY_PUBLIC,
  request: { params: rfqTokenParam },
  responses: {
    200: jsonContent(quoteRoundSchema, 'The RFQ (scoped to what a contractor should see).'),
    404: commonErrors[404],
    409: commonErrors[409],
  },
});

registry.registerPath({
  method: 'post',
  path: '/rfq/{token}/submit',
  operationId: 'submitRfqResponse',
  tags: [TAG],
  summary: 'Public — a contractor submits their quote through their secure link.',
  security: SECURITY_PUBLIC,
  request: {
    params: rfqTokenParam,
    body: { content: { 'application/json': { schema: rfqPublicSubmitSchema } } },
  },
  responses: {
    200: jsonContent(contractorQuoteSchema, 'Submitted.'),
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'post',
  path: '/rfq/{token}/decline',
  operationId: 'declineRfqResponse',
  tags: [TAG],
  summary: 'Public — a contractor declines to quote through their secure link.',
  security: SECURITY_PUBLIC,
  request: { params: rfqTokenParam },
  responses: {
    200: jsonContent(contractorQuoteSchema, 'Declined.'),
    404: commonErrors[404],
    409: commonErrors[409],
  },
});

registry.registerPath({
  method: 'post',
  path: '/rfq/{token}/attachments/presign',
  operationId: 'presignRfqAttachment',
  tags: [TAG],
  summary: 'Public — requests a presigned upload URL for a quote document, via the secure link.',
  security: SECURITY_PUBLIC,
  request: {
    params: rfqTokenParam,
    body: { content: { 'application/json': { schema: presignQuoteAttachmentSchema } } },
  },
  responses: {
    200: jsonContent(
      z.object({
        uploadUrl: z.string().url(),
        storageKey: z.string(),
        expiresInSeconds: z.number().int(),
      }),
      'Presigned upload.',
    ),
    404: commonErrors[404],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'post',
  path: '/rfq/{token}/attachments',
  operationId: 'registerRfqAttachment',
  tags: [TAG],
  summary: 'Public — registers a quote attachment after upload, via the secure link.',
  security: SECURITY_PUBLIC,
  request: {
    params: rfqTokenParam,
    body: { content: { 'application/json': { schema: registerQuoteAttachmentSchema } } },
  },
  responses: {
    201: jsonContent(attachmentSchema, 'Registered.'),
    403: commonErrors[403],
    404: commonErrors[404],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'get',
  path: '/rfq/{token}/clarifications',
  operationId: 'listRfqClarifications',
  tags: [TAG],
  summary: 'Public — a contractor views their own clarification thread via their secure link.',
  description:
    'Unauthenticated. Scoped entirely by the token — there is no id-based lookup path, so a ' +
    'contractor can never see another contractor’s thread.',
  security: SECURITY_PUBLIC,
  request: { params: rfqTokenParam },
  responses: {
    200: jsonContent(z.object({ items: z.array(quoteClarificationMessageSchema) }), 'The thread, oldest first.'),
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'post',
  path: '/rfq/{token}/clarifications',
  operationId: 'replyRfqClarification',
  tags: [TAG],
  summary: 'Public — a contractor replies in their clarification thread via their secure link.',
  description: 'Unauthenticated, rate-limited per token. Notifies organisation staff.',
  security: SECURITY_PUBLIC,
  request: {
    params: rfqTokenParam,
    body: { content: { 'application/json': { schema: createQuoteClarificationMessageSchema } } },
  },
  responses: {
    201: jsonContent(quoteClarificationMessageSchema, 'Posted.'),
    404: commonErrors[404],
    422: commonErrors[422],
    429: commonErrors[429],
  },
});
