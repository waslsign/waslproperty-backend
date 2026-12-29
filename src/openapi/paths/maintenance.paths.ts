import { z } from 'zod';
import {
  presignAttachmentsSchema,
  registerAttachmentsSchema,
} from '../../modules/maintenance/attachments.schemas.js';
import {
  allocateMaintenanceRequestFinancialsSchema,
  assignMaintenanceRequestSchema,
  createMaintenanceRequestSchema,
  maintenanceRequestQuerySchema,
  rejectMaintenanceRequestSchema,
  updateMaintenanceRequestSchema,
  updateStatusSchema,
} from '../../modules/maintenance/maintenance.schemas.js';
import { commonErrors, jsonContent, paginatedSchema } from '../components/common.schemas.js';
import { budgetAvailabilitySchema, maintenanceRequestSchema } from '../components/entities.schemas.js';
import { registry, SECURITY_CUSTOMER } from '../registry.js';
import { completionFeedbackSchema } from '../../modules/maintenance/completion-feedback.controller.js';

const TAG = 'Maintenance';

const requestIdParam = registry.register('MaintenanceRequestIdParam', z.object({ id: z.string() }));

const presignedUploadSchema = registry.register(
  'PresignedUpload',
  z.object({
    uploadUrl: z.string().url().openapi({
      description:
        'Synthetic example — a real presigned S3 PUT URL is time-limited and single-use.',
      example: 'https://s3.example.com/wasl-property-uploads/<storage-key>?X-Amz-Signature=...',
    }),
    storageKey: z.string().openapi({ example: 'org_abc123/maintenance/mr_xyz/photo-1.jpg' }),
    expiresInSeconds: z.number().int(),
  }),
);

const attachmentSchema = registry.register(
  'MaintenanceAttachment',
  z.object({
    id: z.string(),
    fileName: z.string(),
    contentType: z.string(),
    fileSize: z.number().int(),
    width: z.number().int().nullable(),
    height: z.number().int().nullable(),
    createdAt: z.string().datetime(),
  }),
);

registry.registerPath({
  method: 'get',
  path: '/maintenance-requests',
  operationId: 'listMaintenanceRequests',
  tags: [TAG],
  summary: 'Lists maintenance requests visible to the caller.',
  description:
    'Three visibility tiers, resolved server-side: org staff see every request; a property-scoped ' +
    'manager with `maintenance.view` sees requests on their assigned properties; everyone else ' +
    '(a resident/tenant, or a role stripped of `maintenance.view`) sees only requests they personally reported. ' +
    '`mine=true` (the resident My Requests view) narrows any tier to the requests the caller personally reported, ' +
    'and adds the reporter-safe `residentWorkOrderStatus` progress label to each.',
  security: SECURITY_CUSTOMER,
  request: { query: maintenanceRequestQuerySchema },
  responses: {
    200: jsonContent(
      paginatedSchema(maintenanceRequestSchema, 'MaintenanceRequests'),
      'Visible maintenance requests.',
    ),
    401: commonErrors[401],
  },
});

registry.registerPath({
  method: 'post',
  path: '/maintenance-requests',
  operationId: 'createMaintenanceRequest',
  tags: [TAG],
  summary: 'Reports a new maintenance issue.',
  description:
    'Available to anyone with a property-scoped relationship to the space — no route-level capability gate.',
  security: SECURITY_CUSTOMER,
  request: {
    body: { content: { 'application/json': { schema: createMaintenanceRequestSchema } } },
  },
  responses: {
    201: jsonContent(maintenanceRequestSchema, 'Created.'),
    401: commonErrors[401],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'get',
  path: '/maintenance-requests/{id}',
  operationId: 'getMaintenanceRequest',
  tags: [TAG],
  summary: 'Returns one maintenance request. Accepts either its public reference or internal id.',
  security: SECURITY_CUSTOMER,
  request: { params: requestIdParam },
  responses: {
    200: jsonContent(maintenanceRequestSchema, 'The request.'),
    401: commonErrors[401],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'patch',
  path: '/maintenance-requests/{id}',
  operationId: 'updateMaintenanceRequest',
  tags: [TAG],
  summary: 'Updates a maintenance request’s details.',
  description:
    'Requires `maintenance.manage` on this request’s property. Rejected once the request is ' +
    'CLOSED or CANCELLED (REQ-11-04).',
  security: SECURITY_CUSTOMER,
  request: {
    params: requestIdParam,
    body: { content: { 'application/json': { schema: updateMaintenanceRequestSchema } } },
  },
  responses: {
    200: jsonContent(maintenanceRequestSchema, 'Updated.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'patch',
  path: '/maintenance-requests/{id}/assign',
  operationId: 'assignMaintenanceRequest',
  tags: [TAG],
  summary: 'Assigns, reassigns, or unassigns a maintenance request to/from a staff member.',
  description:
    'Requires `maintenance.manage` on this request’s property. The assignee (if not null) must ' +
    'belong to this organisation and already hold at least `maintenance.view` on this property. ' +
    'Rejected once the request is CLOSED or CANCELLED (REQ-11-04), and when REJECTED ' +
    '(409 `MAINTENANCE_REQUEST_CLOSED_FOR_WORK`).',
  security: SECURITY_CUSTOMER,
  request: {
    params: requestIdParam,
    body: { content: { 'application/json': { schema: assignMaintenanceRequestSchema } } },
  },
  responses: {
    200: jsonContent(maintenanceRequestSchema, 'Updated.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'patch',
  path: '/maintenance-requests/{id}/status',
  operationId: 'updateMaintenanceRequestStatus',
  tags: [TAG],
  summary: 'Transitions a maintenance request’s status.',
  description: 'Requires `maintenance.manage` on this request’s property.',
  security: SECURITY_CUSTOMER,
  request: {
    params: requestIdParam,
    body: { content: { 'application/json': { schema: updateStatusSchema } } },
  },
  responses: {
    200: jsonContent(maintenanceRequestSchema, 'Updated.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'patch',
  path: '/maintenance-requests/{id}/reject',
  operationId: 'rejectMaintenanceRequest',
  tags: [TAG],
  summary: 'Rejects a maintenance request as a dedicated terminal state, with a mandatory reason.',
  description:
    'Requires `maintenance.manage` on this request’s property. Refused (409) if any linked Work ' +
    'Order has already reached READY or beyond — rejecting never silently cancels a contractual ' +
    'or financial commitment already in motion. The generic status endpoint refuses REJECTED; this ' +
    'is the only path to it. Notifies the original reporter with the reason.',
  security: SECURITY_CUSTOMER,
  request: {
    params: requestIdParam,
    body: { content: { 'application/json': { schema: rejectMaintenanceRequestSchema } } },
  },
  responses: {
    200: jsonContent(maintenanceRequestSchema, 'Rejected.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'patch',
  path: '/maintenance-requests/{id}/financial-allocation',
  operationId: 'allocateMaintenanceRequestFinancials',
  tags: [TAG],
  summary: 'Sets or clears this request’s financial allocation (fund, expense account, budget line, estimate).',
  description:
    'M2 — requires `financials.manage` on this request’s property, deliberately independent of ' +
    '`maintenance.manage` (the two are never implied by each other). Every field is independently ' +
    'nullable: omit a key to leave it unchanged, send null to clear it. Allowed before, during, or ' +
    'after quoting. Rejected once the request is CLOSED or CANCELLED.',
  security: SECURITY_CUSTOMER,
  request: {
    params: requestIdParam,
    body: { content: { 'application/json': { schema: allocateMaintenanceRequestFinancialsSchema } } },
  },
  responses: {
    200: jsonContent(maintenanceRequestSchema, 'Updated.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'get',
  path: '/maintenance-requests/{id}/budget-availability',
  operationId: 'getMaintenanceRequestBudgetAvailability',
  tags: [TAG],
  summary: 'Computes available budget for this request’s current financial allocation.',
  description:
    'M2 — requires `financials.view` on this request’s property. `Available = plannedAmount - ' +
    'actual(posted GL, accrual basis) - outstandingCommitments(open PurchaseCommitment rows)`, ' +
    'computed fresh, never stored. Never a misleading $0 — returns an explicit `noAllocation` or ' +
    '`noApprovedBudget` case instead.',
  security: SECURITY_CUSTOMER,
  request: { params: requestIdParam },
  responses: {
    200: jsonContent(budgetAvailabilitySchema, 'Budget availability for this request’s allocation.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'post',
  path: '/maintenance-requests/{id}/attachments/presign',
  operationId: 'presignMaintenanceAttachments',
  tags: [TAG],
  summary: 'Requests presigned upload URLs for one or more photos.',
  description:
    'Step 1 of the upload flow: request a presigned URL → PUT the file directly to S3 → ' +
    'register the uploaded object (next endpoint).',
  security: SECURITY_CUSTOMER,
  request: {
    params: requestIdParam,
    body: { content: { 'application/json': { schema: presignAttachmentsSchema } } },
  },
  responses: {
    200: jsonContent(z.array(presignedUploadSchema), 'One presigned upload per requested file.'),
    401: commonErrors[401],
    404: commonErrors[404],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'post',
  path: '/maintenance-requests/{id}/attachments',
  operationId: 'registerMaintenanceAttachments',
  tags: [TAG],
  summary: 'Registers attachments after they have been uploaded directly to S3.',
  security: SECURITY_CUSTOMER,
  request: {
    params: requestIdParam,
    body: { content: { 'application/json': { schema: registerAttachmentsSchema } } },
  },
  responses: {
    201: jsonContent(z.array(attachmentSchema), 'Registered.'),
    401: commonErrors[401],
    404: commonErrors[404],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'get',
  path: '/maintenance-requests/{id}/attachments',
  operationId: 'listMaintenanceAttachments',
  tags: [TAG],
  summary: 'Lists a maintenance request’s photo attachments.',
  security: SECURITY_CUSTOMER,
  request: { params: requestIdParam },
  responses: {
    200: jsonContent(z.array(attachmentSchema), 'Attachments.'),
    401: commonErrors[401],
    404: commonErrors[404],
  },
});

// M7 (maintenance-m7-architecture-design.md §18.5) — reporter feedback.
registry.registerPath({
  method: 'post',
  path: '/maintenance-requests/{id}/completion-feedback',
  operationId: 'submitMaintenanceCompletionFeedback',
  tags: [TAG],
  summary: 'The reporter rates the completed work (1–5, optional comment) — once.',
  description:
    'Only the request’s own reporter; anyone else (or another organisation) gets 404. 409 before completion acceptance, when ' +
    'the applicable completion policy does not request reporter feedback, or when feedback was already given. Activity ' +
    'MAINTENANCE_COMPLETION_FEEDBACK_RECEIVED (maintenance.manage only); in-app notification to staff.',
  security: SECURITY_CUSTOMER,
  request: { params: requestIdParam, body: { content: { 'application/json': { schema: completionFeedbackSchema } } } },
  responses: {
    201: jsonContent(
      z.object({ id: z.string(), rating: z.number().int(), comment: z.string().nullable(), createdAt: z.string().datetime() }),
      'Feedback recorded.',
    ),
    401: commonErrors[401],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});
