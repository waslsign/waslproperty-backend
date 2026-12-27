import { z } from 'zod';
import {
  addCommitteeApprovalCommentSchema,
  createCommitteeApprovalRequestSchema,
  externalCommitteeOtpSchema,
  recordCommitteeDecisionSchema,
} from '../../modules/committee/committee.schemas.js';
import { commonErrors, jsonContent } from '../components/common.schemas.js';
import { registry, SECURITY_CUSTOMER } from '../registry.js';

const TAG = 'Committee Approvals';

const maintenanceRequestIdParam = registry.register(
  'CommitteeMaintenanceRequestIdParam',
  z.object({ id: z.string() }),
);
const variationIdParam = registry.register(
  'CommitteeVariationIdParam',
  z.object({ id: z.string() }),
);
const committeeRequestIdParam = registry.register(
  'CommitteeApprovalRequestIdParam',
  z.object({ id: z.string() }),
);
const committeeTokenParam = registry.register(
  'CommitteeApprovalTokenParam',
  z.object({ token: z.string() }),
);

const committeeApprovalRequestSchema = registry.register(
  'CommitteeApprovalRequest',
  z.object({
    id: z.string(),
    organisationId: z.string(),
    propertyId: z.string(),
    maintenanceRequestId: z.string(),
    submissionPackId: z.string(),
    status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'EXPIRED', 'SUPERSEDED']),
    outcome: z
      .enum([
        'QUOTE_APPROVED',
        'ALL_QUOTES_REJECTED',
        'JOB_REJECTED',
        'VARIATION_APPROVED',
        'VARIATION_REJECTED',
        'EXPIRED_NO_QUORUM',
        'SUPERSEDED_BY_MATERIAL_CHANGE',
      ])
      .nullable(),
    requiredApprovalCount: z.number().int(),
    approvalPolicySnapshot: z.record(z.unknown()),
    supersededByRequestId: z.string().nullable(),
    createdByUserId: z.string(),
    createdAt: z.string().datetime(),
    expiresAt: z.string().datetime().nullable(),
    decidedAt: z.string().datetime().nullable(),
  }),
);

const committeeDecisionResultSchema = registry.register(
  'CommitteeDecisionResult',
  z.object({
    decision: z.object({
      id: z.string(),
      requestId: z.string(),
      propertyMembershipId: z.string(),
      decisionType: z.enum([
        'APPROVE_QUOTE',
        'REJECT_ALL_QUOTES',
        'REJECT_JOB',
        'APPROVE_VARIATION',
        'REJECT_VARIATION',
        'ABSTAIN',
      ]),
      approvedQuoteId: z.string().nullable(),
      approvedVariationId: z.string().nullable(),
      rejectionReason: z.string().nullable(),
      conflictOfInterest: z.boolean(),
      comment: z.string().nullable(),
      channel: z.enum(['PORTAL', 'EXTERNAL_LINK']),
      decidedAt: z.string().datetime(),
    }),
    resolved: z
      .object({
        status: z.enum(['APPROVED', 'REJECTED']),
        outcome: z.string(),
        approvedQuoteId: z.string().optional(),
        approvedVariationId: z.string().optional(),
      })
      .nullable(),
  }),
);

const committeeApprovalCommentSchema = registry.register(
  'CommitteeApprovalComment',
  z.object({
    id: z.string(),
    requestId: z.string(),
    propertyMembershipId: z.string().nullable(),
    authorUserId: z.string().nullable(),
    body: z.string(),
    channel: z.enum(['PORTAL', 'EXTERNAL_LINK']),
    createdAt: z.string().datetime(),
  }),
);

const committeeExternalPreviewSchema = registry.register(
  'CommitteeExternalApprovalPreview',
  z.object({
    organisationName: z.string(),
    propertyName: z.string(),
    memberName: z.string(),
    request: z.object({
      id: z.string(),
      status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'EXPIRED', 'SUPERSEDED']),
      outcome: z.string().nullable(),
      requiredApprovalCount: z.number().int(),
      expiresAt: z.string().datetime().nullable(),
    }),
    verified: z.boolean(),
  }),
);

const committeeExternalFullPackSchema = registry.register('CommitteeExternalApprovalPack', z.record(z.unknown()));

registry.registerPath({
  method: 'post',
  path: '/maintenance-requests/{id}/committee-approval-requests',
  operationId: 'createCommitteeApprovalRequest',
  tags: [TAG],
  summary: 'Prepares a submission pack and opens a committee approval request for this job, in one action.',
  description:
    'M3 — requires `maintenance.manage` on this request’s property. Combines pack preparation ' +
    '(a frozen, versioned snapshot of scope/financials/budget availability/quotes) and request ' +
    'creation into the single action the design calls for — never a separate prepare-then-submit ' +
    'pair of calls. Re-calling this while a PENDING request already exists for the same job ' +
    'supersedes it (material-change resubmission): the prior request moves to SUPERSEDED and a ' +
    'fresh eligible-approver snapshot is taken from currently-effective COMMITTEE_MEMBER ' +
    'memberships. Fails with 409 if the amount does not actually require committee approval under ' +
    'the resolved org/property approval policy.',
  security: SECURITY_CUSTOMER,
  request: {
    params: maintenanceRequestIdParam,
    body: { content: { 'application/json': { schema: createCommitteeApprovalRequestSchema } } },
  },
  responses: {
    201: jsonContent(committeeApprovalRequestSchema, 'Created.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'get',
  path: '/maintenance-requests/{id}/committee-approval-requests',
  operationId: 'listCommitteeApprovalRequestsForMaintenanceRequest',
  tags: [TAG],
  summary: 'Lists every committee approval request (all versions, including superseded) for this job.',
  description: 'M3 — requires `maintenance.manage` on this request’s property.',
  security: SECURITY_CUSTOMER,
  request: { params: maintenanceRequestIdParam },
  responses: {
    200: jsonContent(z.object({ data: z.array(committeeApprovalRequestSchema) }), 'Requests, newest first.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'post',
  path: '/work-order-variations/{id}/committee-approval-requests',
  operationId: 'createVariationCommitteeApprovalRequest',
  tags: [TAG],
  summary: 'Prepares a submission pack and opens a committee approval request for this work order variation, in one action.',
  description:
    'M3 chokepoint #3 — requires `maintenance.manage` on the variation’s property. The ' +
    'variation-subject counterpart of POST /maintenance-requests/{id}/committee-approval-requests: ' +
    'resolved against the REVISED TOTAL authorised Work Order exposure (original amount + every ' +
    'other APPROVED variation + this one), never this variation’s delta in isolation, so a sequence ' +
    'of smaller variations can never bypass a threshold calibrated against total exposure. Fails ' +
    'with 409 if the revised total does not actually require committee approval under the resolved ' +
    'org/property approval policy, or if the variation is not currently PENDING_APPROVAL.',
  security: SECURITY_CUSTOMER,
  request: {
    params: variationIdParam,
    body: { content: { 'application/json': { schema: createCommitteeApprovalRequestSchema } } },
  },
  responses: {
    201: jsonContent(committeeApprovalRequestSchema, 'Created.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'get',
  path: '/work-order-variations/{id}/committee-approval-requests',
  operationId: 'listCommitteeApprovalRequestsForVariation',
  tags: [TAG],
  summary: 'Lists every committee approval request (all versions, including superseded) for this work order variation.',
  description: 'M3 chokepoint #3 — requires `maintenance.manage` on the variation’s property.',
  security: SECURITY_CUSTOMER,
  request: { params: variationIdParam },
  responses: {
    200: jsonContent(z.object({ data: z.array(committeeApprovalRequestSchema) }), 'Requests, newest first.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'get',
  path: '/committee-approval-requests/{id}',
  operationId: 'getCommitteeApprovalRequest',
  tags: [TAG],
  summary: 'Gets a committee approval request, its submission pack, eligible approvers, and decisions cast so far (staff/manager view).',
  description: 'M3 — requires `maintenance.manage` on the request’s property.',
  security: SECURITY_CUSTOMER,
  request: { params: committeeRequestIdParam },
  responses: {
    200: jsonContent(z.record(z.unknown()), 'The request with its pack, eligible approvers, and decisions.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'get',
  path: '/committee/approval-requests',
  operationId: 'listMyCommitteeApprovalRequests',
  tags: [TAG],
  summary: 'The committee portal’s "my queue" — pending requests the caller is currently entitled to decide.',
  description:
    'M3 — requires `committee.view`. Scoped entirely from the caller’s own currently-effective ' +
    'COMMITTEE_MEMBER PropertyMembership rows, never a blanket list of every request in the ' +
    'organisation.',
  security: SECURITY_CUSTOMER,
  responses: {
    200: jsonContent(z.object({ data: z.array(committeeApprovalRequestSchema) }), 'Pending requests, newest first.'),
    401: commonErrors[401],
    403: commonErrors[403],
  },
});

registry.registerPath({
  method: 'get',
  path: '/committee/approval-requests/{id}',
  operationId: 'getMyCommitteeApprovalRequest',
  tags: [TAG],
  summary: 'Gets a committee approval request, its submission pack, eligible approvers, and decisions cast so far (committee-member portal view).',
  description:
    'M3 — requires `committee.view` on the request’s property (granted to COMMITTEE_MEMBER by default).',
  security: SECURITY_CUSTOMER,
  request: { params: committeeRequestIdParam },
  responses: {
    200: jsonContent(z.record(z.unknown()), 'The request with its pack, eligible approvers, and decisions.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

const committeeAttachmentIdParam = registry.register(
  'CommitteeApprovalRequestAttachmentIdParam',
  z.object({ id: z.string(), attachmentId: z.string() }),
);

registry.registerPath({
  method: 'get',
  path: '/committee/approval-requests/{id}/attachments/{attachmentId}',
  operationId: 'getCommitteeApprovalRequestAttachment',
  tags: [TAG],
  summary: 'Retrieves one document from a committee approval request’s own submission pack.',
  description:
    'M4 follow-up — requires `committee.view` on the request’s property. Authorised purely against ' +
    'the request’s own frozen submissionPack.quotesSnapshot attachmentIds — never a live query of the ' +
    'underlying quote’s current attachments — so a document added after this pack was prepared, or ' +
    'belonging to a different quote, is never reachable here even if it later appears in a newer, ' +
    'superseding pack. The unauthenticated OTP-token path has the equivalent GET ' +
    '/committee-approval/{token}/attachments/{attachmentId} (M5 §7), gated by that token’s own OTP ' +
    'verification instead of a logged-in session.',
  security: SECURITY_CUSTOMER,
  request: { params: committeeAttachmentIdParam },
  responses: {
    200: jsonContent(
      z.object({
        id: z.string(),
        fileName: z.string(),
        contentType: z.string(),
        documentType: z.string(),
        url: z.string().url(),
      }),
      'The document’s metadata and a freshly presigned, short-lived download URL.',
    ),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'post',
  path: '/committee/approval-requests/{id}/decide',
  operationId: 'recordCommitteeDecision',
  tags: [TAG],
  summary: 'Casts one committee member’s decision on a pending approval request.',
  description:
    'M3 — requires `committee.decide` on the request’s property. Re-verifies the caller’s committee ' +
    'authority live (not from the original eligible-approver snapshot alone) before counting the ' +
    'decision. Tallies independently per target (APPROVE_QUOTE grouped by approvedQuoteId; ' +
    'APPROVE_VARIATION grouped by approvedVariationId; REJECT_ALL_QUOTES/REJECT_JOB/REJECT_VARIATION ' +
    'each tallied separately; ABSTAIN counts toward nothing). Which decision types are valid depends ' +
    'on the request’s own subject (a quote-subject request only accepts APPROVE_QUOTE/' +
    'REJECT_ALL_QUOTES/REJECT_JOB; a variation-subject request only accepts APPROVE_VARIATION/' +
    'REJECT_VARIATION) — the wrong pair for a given request fails with 409. Once a tally reaches the ' +
    'request’s requiredApprovalCount, the request resolves and the quote/variation is approved or ' +
    'rejected via the same code path the single-actor approve()/reject() methods use, attributed to ' +
    'the committee rather than a single approver. Fails with 409 once the request is no longer ' +
    'PENDING (already resolved, or lazily expired on this read), and 403 if the caller already cast ' +
    'a decision or was not an eligible approver when the request was opened.',
  security: SECURITY_CUSTOMER,
  request: {
    params: committeeRequestIdParam,
    body: { content: { 'application/json': { schema: recordCommitteeDecisionSchema } } },
  },
  responses: {
    201: jsonContent(committeeDecisionResultSchema, 'Decision recorded.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

for (const basePath of ['/committee-approval-requests', '/committee/approval-requests']) {
  const isPortal = basePath.startsWith('/committee/');
  registry.registerPath({
    method: 'get',
    path: `${basePath}/{id}/comments`,
    operationId: isPortal ? 'listCommitteeApprovalCommentsPortal' : 'listCommitteeApprovalComments',
    tags: [TAG],
    summary: 'Lists the clarification/comment thread on a committee approval request.',
    description: isPortal
      ? 'M3 — requires `committee.view` on the request’s property.'
      : 'M3 — requires `maintenance.manage` on the request’s property.',
    security: SECURITY_CUSTOMER,
    request: { params: committeeRequestIdParam },
    responses: {
      200: jsonContent(
        z.object({ data: z.array(committeeApprovalCommentSchema) }),
        'Comments, oldest first.',
      ),
      401: commonErrors[401],
      403: commonErrors[403],
      404: commonErrors[404],
    },
  });

  registry.registerPath({
    method: 'post',
    path: `${basePath}/{id}/comments`,
    operationId: isPortal ? 'addCommitteeApprovalCommentPortal' : 'addCommitteeApprovalComment',
    tags: [TAG],
    summary: isPortal
      ? 'A committee member posts a clarification question/comment (never a decision — no OTP, no quorum impact).'
      : 'The manager posts a clarification reply on a committee approval request.',
    description:
      'M3 §11.3/§11.4 — a comment is never counted toward quorum and carries no decision weight; ' +
      'see POST /committee-approval/{token}/comments for the external, token-based counterpart ' +
      '(§11.5), which also never requires the OTP step.',
    security: SECURITY_CUSTOMER,
    request: {
      params: committeeRequestIdParam,
      body: { content: { 'application/json': { schema: addCommitteeApprovalCommentSchema } } },
    },
    responses: {
      201: jsonContent(committeeApprovalCommentSchema, 'Comment recorded.'),
      401: commonErrors[401],
      403: commonErrors[403],
      404: commonErrors[404],
      422: commonErrors[422],
    },
  });
}

registry.registerPath({
  method: 'get',
  path: '/committee-approval/{token}',
  operationId: 'getPublicCommitteeApproval',
  tags: [TAG],
  summary: 'Public, unauthenticated — a minimal, non-confidential preview (no amounts, no scope/quote/variation detail, no documents).',
  description:
    'M3 §9.2 step 2/§11.5, tightened per the client’s explicit instruction that confidential ' +
    'submission details/documents sit behind OTP verification: this endpoint only confirms that a ' +
    'decision is pending, for whom, and its non-sensitive status/expiry — never the pack’s actual ' +
    'content. Resolves purely from the high-entropy token in the URL (mirrors GET /rfq/{token}); ' +
    'fails with 404 if the link is invalid, revoked, expired, or the underlying committee membership ' +
    'is no longer currently effective. `verified` reflects whether this token’s OTP has already been ' +
    'confirmed (via POST .../verify-otp, or by having already decided) — see GET .../details.',
  request: { params: committeeTokenParam },
  responses: {
    200: jsonContent(committeeExternalPreviewSchema, 'The non-confidential preview this token is scoped to.'),
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'get',
  path: '/committee-approval/{token}/details',
  operationId: 'getVerifiedCommitteeApprovalPack',
  tags: [TAG],
  summary: 'Public, unauthenticated, OTP-gated — the full submission pack (scope, quotes/variation, budget impact, financial allocation).',
  description:
    'M3 §9.2/§11.5 — requires this token’s OTP to have already been verified (POST .../verify-otp); ' +
    'otherwise 401. Document CONTENT is not inlined in this response — only the attachment ids the ' +
    'snapshot already carries; see GET .../attachments/{attachmentId} (M5 §7) for the documents ' +
    'themselves, gated by this same OTP verification.',
  request: { params: committeeTokenParam },
  responses: {
    200: jsonContent(committeeExternalFullPackSchema, 'The full submission pack this token is scoped to.'),
    401: commonErrors[401],
    404: commonErrors[404],
  },
});

const committeeTokenAttachmentParam = registry.register(
  'CommitteeExternalTokenAttachmentIdParam',
  z.object({ token: z.string(), attachmentId: z.string() }),
);

registry.registerPath({
  method: 'get',
  path: '/committee-approval/{token}/attachments/{attachmentId}',
  operationId: 'getVerifiedCommitteeApprovalAttachment',
  tags: [TAG],
  summary: 'Public, unauthenticated, OTP-gated — one document from this token’s own submission pack.',
  description:
    'M5 §7 — closes the M3/M4 limitation where the external OTP path never exposed document content ' +
    'at all. Requires this token’s OTP to have already been verified (POST .../verify-otp), exactly ' +
    'like GET .../details; authorised purely against the frozen submissionPack.quotesSnapshot ' +
    'attachmentIds the same way the authenticated portal’s own ' +
    'GET /committee/approval-requests/{id}/attachments/{attachmentId} is — a document added to the ' +
    'quote after this pack was prepared is never reachable here either.',
  request: { params: committeeTokenAttachmentParam },
  responses: {
    200: jsonContent(
      z.object({
        id: z.string(),
        fileName: z.string(),
        contentType: z.string(),
        documentType: z.string(),
        url: z.string().url(),
      }),
      'The document’s metadata and a freshly presigned, short-lived download URL.',
    ),
    401: commonErrors[401],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'post',
  path: '/committee-approval/{token}/request-otp',
  operationId: 'requestCommitteeOtp',
  tags: [TAG],
  summary: 'Sends a 6-digit one-time verification code to this token’s own committee member email.',
  description:
    'M3 §9.2 step 3 — the email address is always the exact PropertyContact.email the token was ' +
    'issued against, never a client-supplied address, which is what makes this a verification step ' +
    'rather than just a second contact point. Rate-limited both per-token (5/hour) and per-IP ' +
    '(defense in depth) — see authRateLimit.ts. The code expires in 10 minutes and allows at most 5 ' +
    'verification attempts before a new one must be requested.',
  request: { params: committeeTokenParam },
  responses: {
    201: jsonContent(z.object({ sent: z.literal(true) }), 'Verification code sent.'),
    404: commonErrors[404],
    409: commonErrors[409],
    429: commonErrors[429],
  },
});

registry.registerPath({
  method: 'post',
  path: '/committee-approval/{token}/verify-otp',
  operationId: 'verifyCommitteeOtp',
  tags: [TAG],
  summary: 'Verifies a requested code WITHOUT consuming it, unlocking GET .../details.',
  description:
    'Deliberately non-destructive — leaves the OTP intact so the exact same code can still be used ' +
    'for POST .../decide afterwards (which performs its own, separate, single-use consume). An ' +
    'incorrect code increments this token’s attempt budget, same as POST .../decide does.',
  request: {
    params: committeeTokenParam,
    body: { content: { 'application/json': { schema: externalCommitteeOtpSchema } } },
  },
  responses: {
    201: jsonContent(z.object({ verified: z.literal(true) }), 'Code verified.'),
    401: commonErrors[401],
    404: commonErrors[404],
    409: commonErrors[409],
    429: commonErrors[429],
  },
});

registry.registerPath({
  method: 'post',
  path: '/committee-approval/{token}/decide',
  operationId: 'decideCommitteeApprovalExternal',
  tags: [TAG],
  summary: 'The combined verify-and-decide step for an external, unauthenticated committee member.',
  description:
    'M3 §9.2 step 4/§9.3 — ONE request, ONE transaction: the OTP is verified (hash + expiry + ' +
    'attempt budget) and atomically consumed (single-use — cleared on success, so it can never be ' +
    'replayed even within its own expiry window) before the decision tally ever runs, inside the ' +
    'same row lock. Calls the exact same CommitteeDecisionService internal tallying/dispatch logic ' +
    'the authenticated portal’s POST /committee/approval-requests/{id}/decide uses. Returns 401 for ' +
    'an incorrect code (without touching any decision state) and 429 under the per-IP rate limit.',
  request: {
    params: committeeTokenParam,
    body: {
      content: {
        'application/json': {
          schema: recordCommitteeDecisionSchema.and(externalCommitteeOtpSchema),
        },
      },
    },
  },
  responses: {
    201: jsonContent(committeeDecisionResultSchema, 'Decision recorded.'),
    401: commonErrors[401],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
    429: commonErrors[429],
  },
});

registry.registerPath({
  method: 'post',
  path: '/committee-approval/{token}/comments',
  operationId: 'addCommitteeApprovalCommentExternal',
  tags: [TAG],
  summary: 'An external, unauthenticated committee member posts a clarification question/comment.',
  description: 'M3 §11.5 — "no OTP required — a question is not a binding decision."',
  request: {
    params: committeeTokenParam,
    body: { content: { 'application/json': { schema: addCommitteeApprovalCommentSchema } } },
  },
  responses: {
    201: jsonContent(committeeApprovalCommentSchema, 'Comment recorded.'),
    404: commonErrors[404],
    422: commonErrors[422],
  },
});
