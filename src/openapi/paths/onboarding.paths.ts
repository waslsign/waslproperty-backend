import { z } from 'zod';
import {
  createOnboardingSessionSchema,
  presignOnboardingDocumentSchema,
  reclassifyOnboardingDocumentSchema,
  registerOnboardingDocumentSchema,
  updateOnboardingGettingStartedSchema,
} from '../../modules/onboarding/onboarding.schemas.js';
import { commonErrors, jsonContent } from '../components/common.schemas.js';
import { registry, SECURITY_CUSTOMER } from '../registry.js';

/**
 * Intelligent Scheme Onboarding — Phase 1 foundation. See
 * docs/architecture/onboarding-phase0-assessment.md and
 * docs/architecture/onboarding-implementation-backlog.md §1.
 */

const TAG = 'Scheme Onboarding (Phase 1)';

const sessionIdPathParam = registry.register(
  'OnboardingSessionIdPathParam',
  z.object({ id: z.string() }),
);
const sessionDocumentIdPathParam = registry.register(
  'OnboardingSessionDocumentIdPathParam',
  z.object({ id: z.string(), documentId: z.string() }),
);

const onboardingSessionSchema = z.object({
  id: z.string(),
  organisationId: z.string(),
  createdByUserId: z.string(),
  type: z.enum(['NEW_SCHEME', 'EXISTING_SCHEME_MIGRATION']),
  status: z.enum([
    'DRAFT',
    'PROCESSING_DOCUMENTS',
    'READY_FOR_REVIEW',
    'REQUIRES_ATTENTION',
    'AWAITING_FINANCIAL_APPROVAL',
    'READY_TO_ACTIVATE',
    'ACTIVATING',
    'ACTIVE',
    'ACTIVATION_FAILED',
    'CANCELLED',
  ]),
  stateJurisdiction: z.string().nullable(),
  schemeType: z.enum(['RESIDENTIAL', 'COMMERCIAL', 'MIXED_USE']).nullable(),
  previousManagementProvider: z.string().nullable(),
  managementCommencementDate: z.string().nullable(),
  financialMigrationCutoverDate: z.string().nullable(),
  assignedStrataManagerUserId: z.string().nullable(),
  assignedFinancialReviewerUserId: z.string().nullable(),
  propertyId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const onboardingDocumentSchema = z.object({
  id: z.string(),
  onboardingSessionId: z.string(),
  fileName: z.string(),
  contentType: z.string(),
  fileSize: z.number(),
  category: z.string(),
  categoryConfidence: z.string().nullable(),
  status: z.enum([
    'UPLOADED',
    'SCANNING',
    'QUEUED_FOR_CLASSIFICATION',
    'CLASSIFYING',
    'CLASSIFIED',
    'NEEDS_REVIEW',
    'FAILED',
  ]),
  lastError: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

registry.registerPath({
  method: 'post',
  path: '/onboarding-sessions',
  operationId: 'createOnboardingSession',
  tags: [TAG],
  summary: 'Start a new scheme onboarding session (new scheme or existing-scheme migration).',
  security: SECURITY_CUSTOMER,
  request: { body: { content: { 'application/json': { schema: createOnboardingSessionSchema } } } },
  responses: {
    201: jsonContent(onboardingSessionSchema, 'Created onboarding session.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'get',
  path: '/onboarding-sessions',
  operationId: 'listOnboardingSessions',
  tags: [TAG],
  summary: 'List this organisation\'s onboarding sessions, most recent first.',
  security: SECURITY_CUSTOMER,
  responses: {
    200: jsonContent(z.array(onboardingSessionSchema), 'Onboarding sessions.'),
    401: commonErrors[401],
    403: commonErrors[403],
  },
});

registry.registerPath({
  method: 'get',
  path: '/onboarding-sessions/{id}',
  operationId: 'getOnboardingSession',
  tags: [TAG],
  summary: 'Get one onboarding session and its documents.',
  security: SECURITY_CUSTOMER,
  request: { params: sessionIdPathParam },
  responses: {
    200: jsonContent(
      z.object({ session: onboardingSessionSchema, documents: z.array(onboardingDocumentSchema) }),
      'Onboarding session detail.',
    ),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'patch',
  path: '/onboarding-sessions/{id}/getting-started',
  operationId: 'updateOnboardingGettingStarted',
  tags: [TAG],
  summary: 'Save Step 1 "Getting started" fields — one real save per step, never a client-only draft.',
  security: SECURITY_CUSTOMER,
  request: {
    params: sessionIdPathParam,
    body: { content: { 'application/json': { schema: updateOnboardingGettingStartedSchema } } },
  },
  responses: {
    200: jsonContent(onboardingSessionSchema, 'Updated onboarding session.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'post',
  path: '/onboarding-sessions/{id}/cancel',
  operationId: 'cancelOnboardingSession',
  tags: [TAG],
  summary: 'Cancel an onboarding session — a terminal state, never resumable.',
  security: SECURITY_CUSTOMER,
  request: { params: sessionIdPathParam },
  responses: {
    200: jsonContent(onboardingSessionSchema, 'Cancelled onboarding session.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
  },
});

registry.registerPath({
  method: 'post',
  path: '/onboarding-sessions/{id}/documents/presign',
  operationId: 'presignOnboardingDocument',
  tags: [TAG],
  summary: 'Get a short-lived S3 PUT URL for one document upload — bytes never pass through the backend.',
  security: SECURITY_CUSTOMER,
  request: {
    params: sessionIdPathParam,
    body: { content: { 'application/json': { schema: presignOnboardingDocumentSchema } } },
  },
  responses: {
    200: jsonContent(
      z.object({ storageKey: z.string(), uploadUrl: z.string() }),
      'Presigned upload details.',
    ),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'post',
  path: '/onboarding-sessions/{id}/documents',
  operationId: 'registerOnboardingDocument',
  tags: [TAG],
  summary:
    'Register an uploaded document and enqueue it for classification. Rejects an exact ' +
    'byte-for-byte re-upload within the same session.',
  security: SECURITY_CUSTOMER,
  request: {
    params: sessionIdPathParam,
    body: { content: { 'application/json': { schema: registerOnboardingDocumentSchema } } },
  },
  responses: {
    201: jsonContent(onboardingDocumentSchema, 'Registered document.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'get',
  path: '/onboarding-sessions/{id}/documents',
  operationId: 'listOnboardingDocuments',
  tags: [TAG],
  summary: 'List documents uploaded to an onboarding session, with live classification status.',
  security: SECURITY_CUSTOMER,
  request: { params: sessionIdPathParam },
  responses: {
    200: jsonContent(z.array(onboardingDocumentSchema), 'Session documents.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'post',
  path: '/onboarding-sessions/{id}/documents/{documentId}/retry',
  operationId: 'retryOnboardingDocument',
  tags: [TAG],
  summary: 'Re-enqueue classification for a FAILED or NEEDS_REVIEW document.',
  security: SECURITY_CUSTOMER,
  request: { params: sessionDocumentIdPathParam },
  responses: {
    200: jsonContent(onboardingDocumentSchema, 'Document re-queued for classification.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
  },
});

registry.registerPath({
  method: 'patch',
  path: '/onboarding-sessions/{id}/documents/{documentId}/reclassify',
  operationId: 'reclassifyOnboardingDocument',
  tags: [TAG],
  summary: "A human's manual category correction — always maximum confidence, by definition.",
  security: SECURITY_CUSTOMER,
  request: {
    params: sessionDocumentIdPathParam,
    body: { content: { 'application/json': { schema: reclassifyOnboardingDocumentSchema } } },
  },
  responses: {
    200: jsonContent(onboardingDocumentSchema, 'Reclassified document.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'delete',
  path: '/onboarding-sessions/{id}/documents/{documentId}',
  operationId: 'removeOnboardingDocument',
  tags: [TAG],
  summary: 'Remove a document from an onboarding session (the S3 object itself is left in place).',
  security: SECURITY_CUSTOMER,
  request: { params: sessionDocumentIdPathParam },
  responses: {
    200: jsonContent(z.object({ id: z.string() }), 'Removed document id.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});
