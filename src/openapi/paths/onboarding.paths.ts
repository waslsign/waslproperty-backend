import { z } from 'zod';
import {
  activateOnboardingSessionSchema,
  confirmOnboardingFinancialBudgetSchema,
  confirmOnboardingPeopleSchema,
  confirmOnboardingSchemeSchema,
  correctExtractedFieldSchema,
  createOnboardingSessionSchema,
  presignOnboardingDocumentSchema,
  reclassifyOnboardingDocumentSchema,
  registerOnboardingDocumentSchema,
  updateOnboardingGettingStartedSchema,
} from '../../modules/onboarding/onboarding.schemas.js';
import { commonErrors, jsonContent } from '../components/common.schemas.js';
import { registry, SECURITY_CUSTOMER } from '../registry.js';

/**
 * Intelligent Scheme Onboarding — Phase 1 foundation (session/document
 * lifecycle, classification) and Phase 2 (document intelligence:
 * extraction, provenance, correction, cross-document reconciliation). See
 * docs/architecture/onboarding-phase0-assessment.md,
 * docs/architecture/onboarding-implementation-backlog.md §1-2, and
 * docs/architecture/onboarding-phase2-completion-report.md.
 */

const TAG = 'Scheme Onboarding (Phase 1)';
const TAG_PHASE2 = 'Scheme Onboarding (Phase 2 — Document Intelligence)';
const TAG_PHASE3 = 'Scheme Onboarding (Phase 3 — Scheme, Lots, People)';

const sessionIdPathParam = registry.register(
  'OnboardingSessionIdPathParam',
  z.object({ id: z.string() }),
);
const sessionDocumentIdPathParam = registry.register(
  'OnboardingSessionDocumentIdPathParam',
  z.object({ id: z.string(), documentId: z.string() }),
);
const sessionDocumentFieldIdPathParam = registry.register(
  'OnboardingSessionDocumentFieldIdPathParam',
  z.object({ id: z.string(), documentId: z.string(), fieldId: z.string() }),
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
  financialApprovalSubmittedByUserId: z.string().nullable(),
  financialApprovalSubmittedAt: z.string().datetime().nullable(),
  financialApprovalApprovedByUserId: z.string().nullable(),
  financialApprovalApprovedAt: z.string().datetime().nullable(),
  financialApprovalInvalidatedAt: z.string().datetime().nullable(),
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
  extractionStatus: z.enum([
    'NOT_APPLICABLE',
    'PENDING',
    'EXTRACTING',
    'EXTRACTED',
    'NEEDS_REVIEW',
    'FAILED',
  ]),
  extractionError: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const extractedFieldCorrectionSchema = z.object({
  id: z.string(),
  fieldId: z.string(),
  previousValue: z.unknown(),
  newValue: z.unknown(),
  correctedByUserId: z.string(),
  correctedAt: z.string(),
  reason: z.string().nullable(),
});

const extractedFieldSchema = z.object({
  id: z.string(),
  onboardingDocumentId: z.string(),
  fieldPath: z.string(),
  value: z.unknown(),
  confidenceScore: z.string(),
  confidence: z.enum(['HIGH', 'REVIEW', 'LOW']),
  sourceType: z.enum([
    'PDF_TEXT',
    'OCR',
    'VISION',
    'AI_INTERPRETATION',
    'DERIVED',
    'CSV_PARSE',
    'XLSX_PARSE',
  ]),
  sourcePage: z.number().nullable(),
  sourceSheet: z.string().nullable(),
  sourceRow: z.number().nullable(),
  evidence: z.string().nullable(),
  extractionMethod: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  corrections: z.array(extractedFieldCorrectionSchema),
});

const validationIssueSchema = z.object({
  id: z.string(),
  onboardingDocumentId: z.string(),
  code: z.string(),
  severity: z.enum(['INFO', 'REVIEW', 'BLOCKING']),
  message: z.string(),
  fieldPath: z.string().nullable(),
  resolvedByUserId: z.string().nullable(),
  resolvedAt: z.string().nullable(),
  createdAt: z.string(),
});

const documentSimilaritySchema = z.object({
  id: z.string(),
  documentId: z.string(),
  similarToDocumentId: z.string(),
  similarityScore: z.string(),
  relationship: z.enum(['NEAR_DUPLICATE', 'POSSIBLE_NEWER_VERSION']),
  createdAt: z.string(),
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

registry.registerPath({
  method: 'get',
  path: '/onboarding-sessions/{id}/documents/{documentId}/source-url',
  operationId: 'getOnboardingDocumentSourceUrl',
  tags: [TAG_PHASE2],
  summary: 'Get a short-lived S3 GET URL to preview/download the original document.',
  security: SECURITY_CUSTOMER,
  request: { params: sessionDocumentIdPathParam },
  responses: {
    200: jsonContent(z.object({ url: z.string() }), 'Presigned download URL.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'get',
  path: '/onboarding-sessions/{id}/documents/{documentId}/extraction',
  operationId: 'getOnboardingDocumentExtraction',
  tags: [TAG_PHASE2],
  summary: 'Get one document\'s extracted fields, validation issues, and near-duplicate flags.',
  security: SECURITY_CUSTOMER,
  request: { params: sessionDocumentIdPathParam },
  responses: {
    200: jsonContent(
      z.object({
        document: onboardingDocumentSchema,
        fields: z.array(extractedFieldSchema),
        issues: z.array(validationIssueSchema),
        similarities: z.array(documentSimilaritySchema),
      }),
      'Document extraction detail.',
    ),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'post',
  path: '/onboarding-sessions/{id}/documents/{documentId}/extraction/retry',
  operationId: 'retryOnboardingDocumentExtraction',
  tags: [TAG_PHASE2],
  summary: 'Re-enqueue extraction for a FAILED or NEEDS_REVIEW document — separate from /retry, which retries classification.',
  security: SECURITY_CUSTOMER,
  request: { params: sessionDocumentIdPathParam },
  responses: {
    200: jsonContent(onboardingDocumentSchema, 'Document re-queued for extraction.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
  },
});

registry.registerPath({
  method: 'patch',
  path: '/onboarding-sessions/{id}/documents/{documentId}/fields/{fieldId}',
  operationId: 'correctOnboardingExtractedField',
  tags: [TAG_PHASE2],
  summary:
    "A human's correction to one extracted field — appends to its correction history and " +
    'becomes the current value, always at HIGH confidence.',
  security: SECURITY_CUSTOMER,
  request: {
    params: sessionDocumentFieldIdPathParam,
    body: { content: { 'application/json': { schema: correctExtractedFieldSchema } } },
  },
  responses: {
    200: jsonContent(extractedFieldSchema, 'Corrected field.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'get',
  path: '/onboarding-sessions/{id}/reconciliation',
  operationId: 'getOnboardingReconciliation',
  tags: [TAG_PHASE2],
  summary:
    'Cross-document conflict view for a session — groups extracted fields by category + field ' +
    'path and flags any group with more than one distinct value. Never merges a conflict, only reports it.',
  security: SECURITY_CUSTOMER,
  request: { params: sessionIdPathParam },
  responses: {
    200: jsonContent(
      z.object({
        conflicts: z.array(
          z.object({
            category: z.string(),
            fieldPath: z.string(),
            entries: z.array(
              z.object({ documentId: z.string(), fileName: z.string(), value: z.unknown() }),
            ),
          }),
        ),
        totalFieldsCompared: z.number(),
      }),
      'Reconciliation conflicts.',
    ),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

const draftFieldValueSchema = z.object({
  suggested: z.unknown().nullable(),
  conflict: z.boolean(),
  sources: z.array(z.object({ documentId: z.string(), fileName: z.string(), value: z.unknown() })),
});

registry.registerPath({
  method: 'get',
  path: '/onboarding-sessions/{id}/scheme-draft',
  operationId: 'getOnboardingSchemeDraft',
  tags: [TAG_PHASE3],
  summary:
    'An auto-populated, conflict-aware scheme identity + lot list, merged across every document ' +
    "in the session's already-reviewed/corrected extracted fields — never auto-picks a value " +
    'when documents genuinely disagree.',
  security: SECURITY_CUSTOMER,
  request: { params: sessionIdPathParam },
  responses: {
    200: jsonContent(
      z.object({
        propertyId: z.string().nullable(),
        identity: z.record(z.string(), draftFieldValueSchema.or(z.object({ suggested: z.unknown() }))),
        lots: z.array(
          z.object({
            lotNumber: z.string(),
            unitsOfEntitlement: z.number().nullable(),
            conflict: z.boolean(),
            sources: z.array(
              z.object({ documentId: z.string(), fileName: z.string(), value: z.unknown() }),
            ),
            spaceId: z.string().nullable(),
          }),
        ),
      }),
      'Scheme draft.',
    ),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'post',
  path: '/onboarding-sessions/{id}/confirm-scheme',
  operationId: 'confirmOnboardingScheme',
  tags: [TAG_PHASE3],
  summary:
    'Promotes the reviewed scheme draft into a real Property (created INACTIVE — not yet ' +
    'operationally visible) and its lots, composing PropertiesService.create + ' +
    'StrataService.enable/bulkSetLots. Idempotent/resumable; never calls completeSetup() — ' +
    'activation is a later phase.',
  security: SECURITY_CUSTOMER,
  request: {
    params: sessionIdPathParam,
    body: { content: { 'application/json': { schema: confirmOnboardingSchemeSchema } } },
  },
  responses: {
    200: jsonContent(
      z.object({ session: z.unknown(), property: z.unknown(), strataSummary: z.unknown() }),
      'Scheme confirmed.',
    ),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'get',
  path: '/onboarding-sessions/{id}/people-draft',
  operationId: 'getOnboardingPeopleDraft',
  tags: [TAG_PHASE3],
  summary:
    'Owners and tenants extracted from the Strata/Lot Roll, resolved against the confirmed lots, ' +
    "plus the session's already-assigned strata manager/financial reviewer. A tenant is only " +
    "surfaced when the roll's own tenant columns name one for that lot — never inferred from an " +
    'occupancy-type column alone. Requires the scheme to already be confirmed (propertyId set).',
  security: SECURITY_CUSTOMER,
  request: { params: sessionIdPathParam },
  responses: {
    200: jsonContent(
      z.object({
        owners: z.array(z.unknown()),
        existingOwners: z.array(z.unknown()),
        tenants: z.array(z.unknown()),
        existingTenants: z.array(z.unknown()),
        assignedStrataManager: z.unknown().nullable(),
        assignedFinancialReviewer: z.unknown().nullable(),
      }),
      'People draft.',
    ),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
  },
});

registry.registerPath({
  method: 'get',
  path: '/onboarding-sessions/{id}/financial-draft',
  operationId: 'getOnboardingFinancialDraft',
  tags: [TAG_PHASE3],
  summary:
    'Financial year/cutover dates, fund opening balances, lot opening positions, and supplier ' +
    'opening balances extracted from the uploaded financial documents (Approved Budget/Levy ' +
    'Schedule, Fund Balance Statement, Levy & Arrears Report, Creditors & Aged Payables) — used ' +
    'only to pre-fill the Financial Setup step\'s empty fields, never to override a value already ' +
    'recorded against the property. Requires the scheme to already be confirmed (propertyId set).',
  security: SECURITY_CUSTOMER,
  request: { params: sessionIdPathParam },
  responses: {
    200: jsonContent(
      z.object({
        financialYearStartDate: draftFieldValueSchema,
        financialYearEndDate: draftFieldValueSchema,
        funds: z.array(
          z.object({
            fundName: z.string(),
            openingBalance: z.number().nullable(),
            conflict: z.boolean(),
            asOfDate: z.string().nullable(),
            sources: z.array(
              z.object({ documentId: z.string(), fileName: z.string(), value: z.unknown() }),
            ),
          }),
        ),
        lotPositions: z.array(
          z.object({
            lotNumber: z.string(),
            spaceId: z.string().nullable(),
            amountOwing: z.number().nullable(),
            asOfDate: z.string().nullable(),
            documentId: z.string(),
            fileName: z.string(),
            needsReview: z.boolean(),
          }),
        ),
        suppliers: z.array(
          z.object({
            supplierName: z.string(),
            invoiceReference: z.string().nullable(),
            amount: z.number().nullable(),
            documentId: z.string(),
            fileName: z.string(),
          }),
        ),
        // Read-only — never writes to the ledger. A Budget can only be
        // created once FinancialConfiguration is ACTIVE (i.e. after this
        // session's own Activate step), so these are surfaced here purely
        // to pre-fill the post-activation confirm-financial-budget review
        // screen; see that endpoint below.
        budgetLines: z.array(
          z.object({
            fundName: z.string().nullable(),
            category: z.string(),
            plannedAmount: z.number().nullable(),
            documentId: z.string(),
            fileName: z.string(),
          }),
        ),
        levyInstallments: z.array(
          z.object({
            dueDate: z.string(),
            amount: z.number().nullable(),
            fundName: z.string().nullable(),
            documentId: z.string(),
            fileName: z.string(),
          }),
        ),
      }),
      'Financial draft.',
    ),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
  },
});

registry.registerPath({
  method: 'post',
  path: '/onboarding-sessions/{id}/confirm-financial-budget',
  operationId: 'confirmOnboardingFinancialBudget',
  tags: [TAG_PHASE3],
  summary:
    'Post-activation only. Turns the read-only budgetLines/levyInstallments draft from ' +
    'financial-draft into a real FinancialBudget (created as `source: IMPORTED`, then ' +
    'DRAFT -> APPROVED -> ACTIVE) and, optionally, a real Regular LevySchedule — once a human ' +
    'reviewer has confirmed the fund/lineType/accountId mapping the extracted draft has no ' +
    'notion of (which line is REVENUE vs EXPENDITURE, and which REVENUE line is levy income). ' +
    'Reuses FinancialBudgetsService/LevyService exactly as the ordinary Budgets/Levies features ' +
    'would — no financial validation is reimplemented here. `levySchedule` is optional: a ' +
    'reviewer may confirm the budget now and raise the levy separately later via the normal ' +
    'Levies feature.',
  security: SECURITY_CUSTOMER,
  request: {
    params: sessionIdPathParam,
    body: { content: { 'application/json': { schema: confirmOnboardingFinancialBudgetSchema } } },
  },
  responses: {
    200: jsonContent(
      z.object({ budget: z.unknown(), levySchedule: z.unknown().nullable() }),
      'Budget (and optional levy schedule) confirmed and created.',
    ),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'post',
  path: '/onboarding-sessions/{id}/confirm-people',
  operationId: 'confirmOnboardingPeople',
  tags: [TAG_PHASE3],
  summary:
    'Upserts one OWNER membership per submitted owner (idempotent — a resubmission patches an ' +
    "already-created owner's share rather than erroring) and ends (never deletes) any " +
    'previously-confirmed owner no longer in the list. Email is optional; role is always OWNER. ' +
    '`tenants` is optional and independent of owners: when omitted, existing tenant memberships ' +
    'are left untouched; when submitted (even as an empty array), it is treated as the full ' +
    'desired tenant state and reconciled the same way (upsert-by-lot, end any tenant no longer ' +
    'listed).',
  security: SECURITY_CUSTOMER,
  request: {
    params: sessionIdPathParam,
    body: { content: { 'application/json': { schema: confirmOnboardingPeopleSchema } } },
  },
  responses: {
    200: jsonContent(z.object({ memberships: z.array(z.unknown()) }), 'People confirmed.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

const TAG_PHASE5 = 'Scheme Onboarding (Phase 5 — Reconciliation & Financial Approval)';

registry.registerPath({
  method: 'post',
  path: '/onboarding-sessions/{id}/submit-financial-approval',
  operationId: 'submitOnboardingFinancialApproval',
  tags: [TAG_PHASE5],
  summary: 'Submits this session’s confirmed scheme for financial approval.',
  description:
    'Requires `onboarding.manage`. Requires the scheme to already be confirmed (propertyId set) ' +
    'and its financial reconciliation (FinancialsService.getReconciliation) to pass — rejected ' +
    '(422) with the reconciliation errors otherwise. Moves the session to ' +
    'AWAITING_FINANCIAL_APPROVAL. Idempotent and re-runnable: submitting again while already ' +
    'AWAITING_FINANCIAL_APPROVAL or READY_TO_ACTIVATE re-validates reconciliation and refreshes ' +
    'the submitted-by/at stamp (a READY_TO_ACTIVATE session correctly drops back to ' +
    'AWAITING_FINANCIAL_APPROVAL — a fresh submission needs its own fresh approval). By explicit ' +
    'design the same user may later also approve (see .../approve-financial-approval) — this ' +
    'action enforces only that reconciliation genuinely passes, never who submits.',
  security: SECURITY_CUSTOMER,
  request: { params: sessionIdPathParam },
  responses: {
    200: jsonContent(onboardingSessionSchema, 'Submitted for financial approval.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'post',
  path: '/onboarding-sessions/{id}/approve-financial-approval',
  operationId: 'approveOnboardingFinancialApproval',
  tags: [TAG_PHASE5],
  summary: 'Grants financial approval for a session awaiting it.',
  description:
    'Requires `onboarding.approve` (gated separately from `onboarding.manage` — see ' +
    'capabilities.ts). Requires `status === AWAITING_FINANCIAL_APPROVAL` (409 otherwise) and ' +
    're-validates reconciliation (422 if it has since broken). By explicit client decision this ' +
    'does NOT require the approver to differ from financialApprovalSubmittedByUserId — the same ' +
    'onboarding operator may submit and approve. Moves the session to READY_TO_ACTIVATE. Any ' +
    'later correction to the property’s financial data (through Financials or Accounts Payable) ' +
    'clears the approval and reopens the session at AWAITING_FINANCIAL_APPROVAL.',
  security: SECURITY_CUSTOMER,
  request: { params: sessionIdPathParam },
  responses: {
    200: jsonContent(onboardingSessionSchema, 'Financial approval granted.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

const TAG_PHASE6 = 'Scheme Onboarding (Phase 6 — Activation)';

registry.registerPath({
  method: 'post',
  path: '/onboarding-sessions/{id}/activate',
  operationId: 'activateOnboardingSession',
  tags: [TAG_PHASE6],
  summary: 'Activates a session that has been financially approved.',
  description:
    'Requires `onboarding.manage` — activation is the mechanical execution of a decision already ' +
    'approved via `approve-financial-approval`, not a separate approval tier. Requires ' +
    '`status === READY_TO_ACTIVATE` (409 otherwise) and re-validates reconciliation (422 if it ' +
    'has since broken). Idempotent: calling it again once already ACTIVE returns the session ' +
    'unchanged. Composes StrataService.completeSetup, FinancialsService.activate, and ' +
    'OpeningJournalService.generate/generateSupplierOpeningJournal (each already idempotent) — ' +
    'the latter two only called when the property actually has a nonzero opening position to ' +
    'post. `lotFundSplits` is required (422 with the exact missing/mismatched lots otherwise, ' +
    'via OpeningJournalService\'s own existing validation — never fabricated here) only when a ' +
    'nonzero LotOpeningPosition exists. Flips Property.status and the session itself to ACTIVE — ' +
    'the property becomes visible in property lists, dashboards, maintenance, and ' +
    'communications/"my properties" for the first time.',
  security: SECURITY_CUSTOMER,
  request: {
    params: sessionIdPathParam,
    body: { content: { 'application/json': { schema: activateOnboardingSessionSchema } } },
  },
  responses: {
    200: jsonContent(onboardingSessionSchema, 'Activated.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

const TAG_PHASE7 = 'Scheme Onboarding (Phase 7 — SP98390 Acceptance)';

registry.registerPath({
  method: 'get',
  path: '/onboarding-sessions/{id}/acceptance-report',
  operationId: 'getOnboardingAcceptanceReport',
  tags: [TAG_PHASE7],
  summary: 'Composed acceptance report for this session — document coverage, discrepancies, financial reconciliation, ownership provisionality.',
  description:
    'Composes existing checks rather than a new engine: `extractionDiscrepancies` reuses ' +
    'GET .../reconciliation verbatim; `financialReconciliation` reuses ' +
    'FinancialsService.getReconciliation (null until the session has a property with financial ' +
    'setup started). `documentCoverage` diffs the 14 expected onboarding document categories ' +
    'against what this session actually has. `ownership.jointLotsWithUnverifiedSplit` lists any ' +
    'lot with more than one ACTIVE owner where at least one has no recorded ownership share — ' +
    'never defaulted. `humanVerificationChecklist` lists the acceptance criteria this report ' +
    'cannot assert automatically (rescinded-motion legal status, accrued-interest exclusion), so ' +
    'they are surfaced honestly rather than faked.',
  security: SECURITY_CUSTOMER,
  request: { params: sessionIdPathParam },
  responses: {
    200: jsonContent(z.record(z.unknown()), 'Acceptance report.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});
