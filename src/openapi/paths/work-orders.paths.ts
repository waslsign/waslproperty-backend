import { z } from 'zod';
import {
  acknowledgeWorkOrderSchema,
  assignContractorSchema,
  cancelWorkOrderSchema,
  createWorkOrderSchema,
  issueWorkOrderSchema,
  revokeDocumentAccessSchema,
  updateCostSchema,
  updateStatusSchema as updateWorkOrderStatusSchema,
  workOrderQuerySchema,
} from '../../modules/work-orders/work-orders.schemas.js';
import {
  createVariationSchema,
  presignVariationAttachmentSchema,
  registerVariationAttachmentSchema,
  rejectVariationSchema,
  setVariationWorkflowModeSchema,
} from '../../modules/work-orders/work-order-variations.schemas.js';
import { commonErrors, jsonContent, paginatedSchema } from '../components/common.schemas.js';
import {
  commercialSummarySchema,
  contractorEligibilitySchema,
  workOrderCancellationAssessmentSchema,
  workOrderIssuanceDeliveryAttemptSchema,
  workOrderIssuanceDeliveryResultSchema,
  publicWorkOrderDocumentDownloadSchema,
  publicWorkOrderDocumentSchema,
  workOrderDocumentAccessTokenSchema,
  workOrderIssuanceDocumentListSchema,
  workOrderIssuancePreviewSchema,
  workOrderSchema,
  workOrderVariationSchema,
} from '../components/entities.schemas.js';
import { registry, SECURITY_CUSTOMER } from '../registry.js';

const TAG_WO = 'Work Orders';
const TAG_VAR = 'Variations';

const workOrderIdParam = registry.register('WorkOrderIdParam', z.object({ id: z.string() }));
const workOrderIdPathParam = registry.register(
  'WorkOrderIdPathParam',
  z.object({ workOrderId: z.string() }),
);
const maintenanceRequestIdParam = registry.register(
  'WorkOrderMaintenanceRequestIdParam',
  z.object({ maintenanceRequestId: z.string() }),
);
const variationIdParam = registry.register('VariationIdParam', z.object({ id: z.string() }));

const variationAttachmentSchema = registry.register(
  'VariationAttachment',
  z.object({
    id: z.string(),
    fileName: z.string(),
    contentType: z.string(),
    fileSize: z.number().int(),
    createdAt: z.string().datetime(),
  }),
);

// --- Work Orders ---

registry.registerPath({
  method: 'get',
  path: '/work-orders',
  operationId: 'listWorkOrders',
  tags: [TAG_WO],
  summary: 'Lists work orders visible to the caller.',
  description:
    'Requires `work_orders.view`. Never resident-visible — work orders carry cost/contractor data.',
  security: SECURITY_CUSTOMER,
  request: { query: workOrderQuerySchema },
  responses: {
    200: jsonContent(paginatedSchema(workOrderSchema, 'WorkOrders'), 'Visible work orders.'),
    401: commonErrors[401],
    403: commonErrors[403],
  },
});

registry.registerPath({
  method: 'post',
  path: '/work-orders',
  operationId: 'createWorkOrder',
  tags: [TAG_WO],
  summary: 'Creates a work order directly against a maintenance request (Direct Work path).',
  description:
    'Requires `work_orders.manage` on the maintenance request’s property.' +
    ' 409 `MAINTENANCE_REQUEST_CLOSED_FOR_WORK` when the request is REJECTED, CANCELLED or CLOSED.',
  security: SECURITY_CUSTOMER,
  request: { body: { content: { 'application/json': { schema: createWorkOrderSchema } } } },
  responses: {
    201: jsonContent(workOrderSchema, 'Created.'),
    401: commonErrors[401],
    403: commonErrors[403],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'get',
  path: '/work-orders/by-request/{maintenanceRequestId}',
  operationId: 'getWorkOrderByMaintenanceRequest',
  tags: [TAG_WO],
  summary: 'Returns the work order (if any) for a maintenance request.',
  description: 'Requires `work_orders.view`.',
  security: SECURITY_CUSTOMER,
  request: { params: maintenanceRequestIdParam },
  responses: {
    200: jsonContent(workOrderSchema, 'The work order.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'get',
  path: '/work-orders/{id}',
  operationId: 'getWorkOrder',
  tags: [TAG_WO],
  summary: 'Returns one work order.',
  description: 'Requires `work_orders.view`.',
  security: SECURITY_CUSTOMER,
  request: { params: workOrderIdParam },
  responses: {
    200: jsonContent(workOrderSchema, 'The work order.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'patch',
  path: '/work-orders/{id}/status',
  operationId: 'updateWorkOrderStatus',
  tags: [TAG_WO],
  summary: 'Transitions a work order’s status.',
  description:
    'Requires `work_orders.manage`. Never reaches ISSUED or CANCELLED — those go through the dedicated ' +
    'issuance and cancellation actions. A contractor-assigned READY work order must be issued before ' +
    'it can be scheduled.',
  security: SECURITY_CUSTOMER,
  request: {
    params: workOrderIdParam,
    body: { content: { 'application/json': { schema: updateWorkOrderStatusSchema } } },
  },
  responses: {
    200: jsonContent(workOrderSchema, 'Updated.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'get',
  path: '/work-orders/{id}/contractor-eligibility',
  operationId: 'getWorkOrderContractorEligibility',
  tags: [TAG_WO],
  summary: 'Checks whether the currently assigned contractor still passes eligibility.',
  description:
    'Requires `work_orders.manage`. Eligibility is re-evaluated server-side, never cached from award time.',
  security: SECURITY_CUSTOMER,
  request: { params: workOrderIdParam },
  responses: {
    200: jsonContent(contractorEligibilitySchema, 'Eligibility result.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'patch',
  path: '/work-orders/{id}/contractor',
  operationId: 'assignWorkOrderContractor',
  tags: [TAG_WO],
  summary: 'Assigns (or reassigns) the contractor on a work order.',
  description: 'Requires `work_orders.manage`. Re-checks eligibility server-side before assigning.',
  security: SECURITY_CUSTOMER,
  request: {
    params: workOrderIdParam,
    body: { content: { 'application/json': { schema: assignContractorSchema } } },
  },
  responses: {
    200: jsonContent(workOrderSchema, 'Assigned.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'patch',
  path: '/work-orders/{id}/cost',
  operationId: 'updateWorkOrderCost',
  tags: [TAG_WO],
  summary: 'Records estimated and/or actual cost on a work order.',
  description:
    'Requires `work_orders.manage`. M7 (design §2.3 D4, §13.4): `estimatedCost` (the authorised original ' +
    'amount) is frozen from ISSUED onward and on CANCELLED — 409 `AUTHORISED_AMOUNT_FROZEN` (record a ' +
    'variation instead); `actualCost` is refused once a purchase commitment or a linked supplier invoice ' +
    'exists — 409 `ACTUAL_COST_DERIVED`; a financially closed work order — 409 `WORK_ORDER_FINANCIALLY_CLOSED`.',
  security: SECURITY_CUSTOMER,
  request: {
    params: workOrderIdParam,
    body: { content: { 'application/json': { schema: updateCostSchema } } },
  },
  responses: {
    200: jsonContent(workOrderSchema, 'Updated.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'get',
  path: '/work-orders/{id}/issuance/preview',
  operationId: 'previewWorkOrderIssuance',
  tags: [TAG_WO],
  summary: 'Previews the formal issuance document and eligibility/budget checks without issuing.',
  description:
    'Requires `work_orders.issue`. Runs the same checklist issuance itself re-validates, read-only — ' +
    'commits nothing (no commitment, no document, no status change). M6 final remediation: returns ' +
    '`siteDetails` (suggested site contact/access with a per-field source) and `financialAllocation` ' +
    '(applicability + every missing allocation item, reported here with 200 so the UI can show it as a ' +
    'checklist; issuance itself refuses an incomplete allocation with 422). M7 (ADR-035): ' +
    '`financialAllocation` adds `gstRegistrationStatus`, `valuationBasis`, `commitmentAmount`, `warnings` ' +
    '(GST_REGISTRATION_NOT_DECLARED) and the `GST_BREAKOUT` missing item.',
  security: SECURITY_CUSTOMER,
  request: { params: workOrderIdParam },
  responses: {
    200: jsonContent(workOrderIssuancePreviewSchema, 'Preview.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
  },
});

registry.registerPath({
  method: 'post',
  path: '/work-orders/{id}/issuance',
  operationId: 'issueWorkOrder',
  tags: [TAG_WO],
  summary: 'Formally issues a Ready work order: generates the issuance document, creates the ' +
    'purchase commitment (or reconciles a pre-existing one) and delivers it to the contractor.',
  description:
    'Requires `work_orders.issue`, distinct from `work_orders.manage`. Atomic — re-validates every ' +
    'mandatory authorisation fresh rather than trusting status === READY alone. M6 final remediation: ' +
    '`siteDetailsConfirmed: true` is required (422 otherwise) and the site fields are printed exactly as ' +
    'submitted. For a financially managed property (FinancialConfiguration ACTIVE) with a positive ' +
    'authorised total, an incomplete allocation is a 422 whose `error.details.missing` lists every missing ' +
    'item ({ code: FUND | EXPENSE_ACCOUNT | BUDGET_LINE | CURRENCY | ACCOUNTING_PERIOD, message }); the ' +
    'commitment is always created (origin WORK_ORDER_ISSUANCE) or a legacy manual one reconciled ' +
    '(LEGACY_RECONCILIATION event). Over budget under RESTRICT needs `overrideReason` AND ' +
    '`financials.approve` (403 otherwise, nothing written); a scheme policy requiring committee approval ' +
    'for over-budget spend without an APPROVED committee request is a 409 regardless of override. ' +
    'M7: the commitment is valued on the basis the scheme’s GST registration on the issuance date implies ' +
    '(REGISTERED → GST_EXCLUSIVE at the ex-GST authorised total; missing breakout → 422 item GST_BREAKOUT); ' +
    'an APPROVED committee request counts for over-budget issuance only if it approved these exact quote ' +
    'terms on the same budget line and a shortfall at least as large as the current one — otherwise 409 ' +
    '`OVER_BUDGET_COMMITTEE_APPROVAL_STALE` (details: committeeRequestId, packShortfall, currentShortfall).',
  security: SECURITY_CUSTOMER,
  request: {
    params: workOrderIdParam,
    body: { content: { 'application/json': { schema: issueWorkOrderSchema } } },
  },
  responses: {
    200: jsonContent(workOrderSchema, 'Issued.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'get',
  path: '/work-orders/{id}/issuance/delivery-attempts',
  operationId: 'listWorkOrderIssuanceDeliveryAttempts',
  tags: [TAG_WO],
  summary: 'Lists every delivery attempt (automatic send + manual resends) for a work order’s issuance documents.',
  description: 'Requires `work_orders.issue`. Newest first; append-only, never mutated.',
  security: SECURITY_CUSTOMER,
  request: { params: workOrderIdParam },
  responses: {
    200: jsonContent(z.array(workOrderIssuanceDeliveryAttemptSchema), 'Delivery attempts.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'post',
  path: '/work-orders/{id}/issuance/resend',
  operationId: 'resendWorkOrderIssuanceDocument',
  tags: [TAG_WO],
  summary: 'Resends the current issuance document to the contractor.',
  description:
    'Requires `work_orders.issue`. Only ever creates another delivery attempt — never a new document, ' +
    'work order, or commitment. Sends the latest GENERATED version with a fresh contractor access link. ' +
    '409 while a newer version is PENDING (it is delivered automatically once generated) or FAILED ' +
    '(retry generation first), and for a cancelled work order.',
  security: SECURITY_CUSTOMER,
  request: { params: workOrderIdParam },
  responses: {
    200: jsonContent(workOrderIssuanceDeliveryResultSchema, 'Resent.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
  },
});

registry.registerPath({
  method: 'post',
  path: '/work-orders/{id}/issuance/acknowledgement',
  operationId: 'acknowledgeWorkOrder',
  tags: [TAG_WO],
  summary: 'Records the contractor’s acknowledgement of an issued work order (manager-entered fact).',
  description:
    'Requires `work_orders.issue`. Recorded once — a second recording is rejected (409), never overwritten. ' +
    'Never inferred from delivery success.',
  security: SECURITY_CUSTOMER,
  request: {
    params: workOrderIdParam,
    body: { content: { 'application/json': { schema: acknowledgeWorkOrderSchema } } },
  },
  responses: {
    200: jsonContent(workOrderSchema, 'Acknowledged.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'get',
  path: '/work-orders/{id}/issuance/documents',
  operationId: 'listWorkOrderIssuanceDocuments',
  tags: [TAG_WO],
  summary: 'Lists every formal issuance document version for a work order, newest first, with generation state.',
  description:
    'Requires `work_orders.view`. Versions are immutable snapshots. M6 final remediation: returns which ' +
    'version is current (latest GENERATED) and whether a newer revised version is PENDING or FAILED.',
  security: SECURITY_CUSTOMER,
  request: { params: workOrderIdParam },
  responses: {
    200: jsonContent(workOrderIssuanceDocumentListSchema, 'Document versions and version state.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'get',
  path: '/work-orders/{id}/issuance/documents/{documentId}/download',
  operationId: 'downloadWorkOrderIssuanceDocument',
  tags: [TAG_WO],
  summary: 'Returns a short-lived presigned download URL for one issuance document version.',
  description:
    'Requires `work_orders.view`. The URL expires after 5 minutes. Any GENERATED version, including ' +
    'historical ones; 409 for a PENDING/FAILED version (nothing stored yet).',
  security: SECURITY_CUSTOMER,
  request: { params: z.object({ id: z.string(), documentId: z.string() }) },
  responses: {
    200: jsonContent(z.object({ url: z.string().url() }), 'Download URL.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
  },
});

registry.registerPath({
  method: 'post',
  path: '/work-orders/{id}/issuance/documents/{documentId}/retry-generation',
  operationId: 'retryWorkOrderIssuanceDocumentGeneration',
  tags: [TAG_WO],
  summary: 'Re-queues a FAILED revised document version for durable generation (and automatic delivery).',
  description:
    'Requires `work_orders.issue`. Only a FAILED version can be retried (409 otherwise); it becomes PENDING ' +
    'and a new WORK_ORDER_DOCUMENT_GENERATION job is enqueued. Returns the document list.',
  security: SECURITY_CUSTOMER,
  request: { params: z.object({ id: z.string(), documentId: z.string() }) },
  responses: {
    200: jsonContent(workOrderIssuanceDocumentListSchema, 'Document versions after the retry was queued.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
  },
});

registry.registerPath({
  method: 'get',
  path: '/work-orders/{id}/issuance/access-tokens',
  operationId: 'listWorkOrderDocumentAccessTokens',
  tags: [TAG_WO],
  summary: 'Lists the contractor document access links minted for this work order (state only, never the token).',
  description: 'Requires `work_orders.issue`. One link per delivery attempt, scoped to that attempt’s exact document version.',
  security: SECURITY_CUSTOMER,
  request: { params: workOrderIdParam },
  responses: {
    200: jsonContent(z.array(workOrderDocumentAccessTokenSchema), 'Access links.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'post',
  path: '/work-orders/{id}/issuance/access-tokens/revoke',
  operationId: 'revokeWorkOrderDocumentAccessTokens',
  tags: [TAG_WO],
  summary: 'Revokes one contractor document access link (tokenId), or every active link of the work order.',
  description:
    'Requires `work_orders.issue`. Links are also revoked automatically when the work order is cancelled or its ' +
    'contractor changes. Staff keep authenticated access to every version.',
  security: SECURITY_CUSTOMER,
  request: {
    params: workOrderIdParam,
    body: { content: { 'application/json': { schema: revokeDocumentAccessSchema } } },
  },
  responses: {
    200: jsonContent(z.object({ revokedCount: z.number().int() }), 'Revoked.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    422: commonErrors[422],
  },
});

const workOrderDocumentTokenParam = registry.register(
  'WorkOrderDocumentTokenParam',
  z.object({ token: z.string() }),
);

registry.registerPath({
  method: 'get',
  path: '/work-order-documents/{token}',
  operationId: 'getPublicWorkOrderDocument',
  tags: [TAG_WO],
  summary: 'Public, unauthenticated — the contractor document link’s non-confidential envelope.',
  description:
    'M6 final remediation (design doc §20.8). Called by the frontend page /external/work-order-documents/{token} ' +
    'that the contractor email links to. Resolves purely from the token (sha256-hashed at rest); 404 when the ' +
    'link is unknown, revoked, expired, the work order is cancelled or reassigned, or the document no longer ' +
    'matches the token’s work order/organisation/contractor. No amounts or site details.',
  request: { params: workOrderDocumentTokenParam },
  responses: {
    200: jsonContent(publicWorkOrderDocumentSchema, 'The document version this link is scoped to.'),
    404: commonErrors[404],
    429: commonErrors[429],
  },
});

registry.registerPath({
  method: 'post',
  path: '/work-order-documents/{token}/download',
  operationId: 'downloadPublicWorkOrderDocument',
  tags: [TAG_WO],
  summary: 'Public, unauthenticated — authorises the link, audits the access, returns a 60-second download URL.',
  description:
    'M6 final remediation (design doc §20.8). Same checks as GET; on success records lastAccessedAt/accessCount ' +
    'and a WORK_ORDER_DOCUMENT_ACCESSED activity, then returns a presigned URL valid for 60 seconds for exactly ' +
    'this link’s document version. Rate-limited per IP and per link.',
  request: { params: workOrderDocumentTokenParam },
  responses: {
    200: jsonContent(publicWorkOrderDocumentDownloadSchema, 'Short-lived download URL.'),
    404: commonErrors[404],
    429: commonErrors[429],
  },
});

registry.registerPath({
  method: 'post',
  path: '/work-orders/{id}/cancel',
  operationId: 'cancelWorkOrder',
  tags: [TAG_WO],
  summary: 'Cancels a work order, with an explicit obligation assessment when a commitment is outstanding.',
  description:
    'Requires `work_orders.manage`, plus `work_orders.issue` once the work order is issued or has a ' +
    'purchase commitment. A reason is mandatory. When the work order has an OPEN commitment with an ' +
    'outstanding amount > 0, `obligationAssessment` is required (422 otherwise; also 422 when sent with ' +
    'nothing outstanding). Retained = workPerformed + cancellationCharges + materials + otherObligations ' +
    '(must be ≤ outstanding; otherObligationsDescription required when otherObligationsAmount > 0); the ' +
    'release (outstanding − retained) is computed by the server. A release > 0 requires ' +
    '`financials.manage` AND `financials.approve` (403 otherwise — cancel with full retention instead). ' +
    '`expectedReleaseAmount`, if sent, must equal the server figure (409 otherwise). The retained amount ' +
    'stays outstanding on the OPEN commitment for M7 invoice matching. Unknown fields (including the ' +
    'removed `releaseCommitmentAmount`) are rejected.',
  security: SECURITY_CUSTOMER,
  request: {
    params: workOrderIdParam,
    body: { content: { 'application/json': { schema: cancelWorkOrderSchema } } },
  },
  responses: {
    200: jsonContent(workOrderSchema, 'Cancelled.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'get',
  path: '/work-orders/{id}/cancellation-assessment',
  operationId: 'getWorkOrderCancellationAssessment',
  tags: [TAG_WO],
  summary: 'Returns the cancellation obligation assessment recorded for a work order, or null.',
  description:
    'Requires `work_orders.manage` AND `financials.view` (M7 design §18.3 — internal staff only; a lot owner, ' +
    'committee member or facility manager gets 403). Internal financial figures — never embedded in the work-order payload. ' +
    'Insert-only; null when the work order was cancelled without an outstanding commitment, or is not cancelled.',
  security: SECURITY_CUSTOMER,
  request: { params: workOrderIdParam },
  responses: {
    200: jsonContent(workOrderCancellationAssessmentSchema.nullable(), 'Assessment, or null.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

// --- Work Order Variations ---

registry.registerPath({
  method: 'get',
  path: '/work-order-variations/work-order/{workOrderId}',
  operationId: 'listVariations',
  tags: [TAG_VAR],
  summary: 'Lists the variations recorded against a work order.',
  description: 'Requires `work_orders.view`.',
  security: SECURITY_CUSTOMER,
  request: { params: workOrderIdPathParam },
  responses: {
    200: jsonContent(z.array(workOrderVariationSchema), 'Variations.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'get',
  path: '/work-order-variations/work-order/{workOrderId}/commercial-summary',
  operationId: 'getCommercialSummary',
  tags: [TAG_VAR],
  summary: 'Returns the work order’s authorised total (original cost + approved variations).',
  description: 'Requires `work_orders.view`. Always computed at read time, never stored.',
  security: SECURITY_CUSTOMER,
  request: { params: workOrderIdPathParam },
  responses: {
    200: jsonContent(commercialSummarySchema, 'Commercial summary.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'post',
  path: '/work-order-variations/work-order/{workOrderId}',
  operationId: 'createVariation',
  tags: [TAG_VAR],
  summary: 'Records a new variation (scope/cost change) against a work order.',
  description:
    'Requires `work_orders.manage`. The required workflow mode is resolved once, immediately, ' +
    'from the organisation’s Approval Policy, evaluating the variation amount itself. M7 (ADR-035 §4): ' +
    'optional `amountDeltaExclGst` + `gstAmountDelta` (both or neither, summing to `amountDelta`); ' +
    'required when the work order’s commitment is GST_EXCLUSIVE or the scheme is GST-registered today ' +
    '(422 `VARIATION_GST_BREAKOUT_REQUIRED`). Refused after financial closeout (409 ' +
    '`WORK_ORDER_FINANCIALLY_CLOSED`). Authorisation adjusts the commitment by the delta on its own basis.',
  security: SECURITY_CUSTOMER,
  request: {
    params: workOrderIdPathParam,
    body: { content: { 'application/json': { schema: createVariationSchema } } },
  },
  responses: {
    201: jsonContent(workOrderVariationSchema, 'Created.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'patch',
  path: '/work-order-variations/{id}/workflow-mode',
  operationId: 'setVariationWorkflowMode',
  tags: [TAG_VAR],
  summary: 'Chooses the Approval & Acceptance workflow for this variation.',
  description: 'Requires `work_orders.manage`.',
  security: SECURITY_CUSTOMER,
  request: {
    params: variationIdParam,
    body: { content: { 'application/json': { schema: setVariationWorkflowModeSchema } } },
  },
  responses: {
    200: jsonContent(workOrderVariationSchema, 'Updated.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'post',
  path: '/work-order-variations/{id}/approve',
  operationId: 'approveVariation',
  tags: [TAG_VAR],
  summary: 'Approves a variation under the native WaslProp Approval workflow.',
  description: 'Requires `quotes.approve`.',
  security: SECURITY_CUSTOMER,
  request: { params: variationIdParam },
  responses: {
    200: jsonContent(workOrderVariationSchema, 'Approved.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
  },
});

registry.registerPath({
  method: 'post',
  path: '/work-order-variations/{id}/reject',
  operationId: 'rejectVariation',
  tags: [TAG_VAR],
  summary: 'Rejects a variation.',
  description: 'Requires `quotes.approve`.',
  security: SECURITY_CUSTOMER,
  request: {
    params: variationIdParam,
    body: { content: { 'application/json': { schema: rejectVariationSchema } } },
  },
  responses: {
    200: jsonContent(workOrderVariationSchema, 'Rejected.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'post',
  path: '/work-order-variations/{id}/cancel',
  operationId: 'cancelVariation',
  tags: [TAG_VAR],
  summary: 'Cancels a pending variation.',
  description: 'Requires `work_orders.manage`.',
  security: SECURITY_CUSTOMER,
  request: { params: variationIdParam },
  responses: {
    200: jsonContent(workOrderVariationSchema, 'Cancelled.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'post',
  path: '/work-order-variations/{id}/attachments/presign',
  operationId: 'presignVariationAttachment',
  tags: [TAG_VAR],
  summary: 'Requests a presigned upload URL for a variation document.',
  description: 'Requires `work_orders.manage`.',
  security: SECURITY_CUSTOMER,
  request: {
    params: variationIdParam,
    body: { content: { 'application/json': { schema: presignVariationAttachmentSchema } } },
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
  path: '/work-order-variations/{id}/attachments',
  operationId: 'registerVariationAttachment',
  tags: [TAG_VAR],
  summary: 'Registers a variation attachment after upload.',
  description: 'Requires `work_orders.manage`.',
  security: SECURITY_CUSTOMER,
  request: {
    params: variationIdParam,
    body: { content: { 'application/json': { schema: registerVariationAttachmentSchema } } },
  },
  responses: {
    201: jsonContent(variationAttachmentSchema, 'Registered.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'get',
  path: '/work-order-variations/{id}/attachments',
  operationId: 'listVariationAttachments',
  tags: [TAG_VAR],
  summary: 'Lists a variation’s attachments.',
  description: 'Requires `work_orders.view`.',
  security: SECURITY_CUSTOMER,
  request: { params: variationIdParam },
  responses: {
    200: jsonContent(z.array(variationAttachmentSchema), 'Attachments.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});
