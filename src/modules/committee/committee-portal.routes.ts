import { Router } from 'express';
import { authenticate } from '../../middlewares/auth.middleware.js';
import { asyncHandler } from '../../middlewares/asyncHandler.js';
import { requireCapability } from '../../middlewares/authorize.middleware.js';
import { fromCommitteeApprovalRequestParam } from '../../middlewares/resolvePropertyId.js';
import {
  addCommitteeApprovalCommentPortal,
  getCommitteeApprovalRequest,
  getCommitteeApprovalRequestAttachment,
  listCommitteeApprovalComments,
  listMyCommitteeApprovalRequests,
  recordCommitteeDecision,
} from './committee.controller.js';

/** The authenticated committee portal (design doc §11.4) — mounted at
 * `/committee/approval-requests`. Deliberately a separate router/prefix
 * from the staff-side one in committee.routes.ts, gated by the narrow
 * `committee.view`/`committee.decide` capabilities rather than
 * `maintenance.manage` — never `quotes.view`/`work_orders.view` directly,
 * since those would leak non-committee-scoped data (see that section's own
 * note). This router always requires a session; see
 * committee-external-access.routes.ts for the unauthenticated, token+OTP
 * counterpart (§11.5) — both ultimately call the same
 * CommitteeDecisionService.recordDecision internal method (§9.3). */
export const committeePortalRouter = Router();

committeePortalRouter.use(authenticate);

committeePortalRouter.get(
  '/',
  requireCapability('committee.view'),
  asyncHandler(listMyCommitteeApprovalRequests),
);
committeePortalRouter.get(
  '/:id',
  requireCapability('committee.view', fromCommitteeApprovalRequestParam('id')),
  asyncHandler(getCommitteeApprovalRequest),
);
committeePortalRouter.get(
  '/:id/attachments/:attachmentId',
  requireCapability('committee.view', fromCommitteeApprovalRequestParam('id')),
  asyncHandler(getCommitteeApprovalRequestAttachment),
);
committeePortalRouter.post(
  '/:id/decide',
  requireCapability('committee.decide', fromCommitteeApprovalRequestParam('id')),
  asyncHandler(recordCommitteeDecision),
);
committeePortalRouter.post(
  '/:id/comments',
  requireCapability('committee.view', fromCommitteeApprovalRequestParam('id')),
  asyncHandler(addCommitteeApprovalCommentPortal),
);
committeePortalRouter.get(
  '/:id/comments',
  requireCapability('committee.view', fromCommitteeApprovalRequestParam('id')),
  asyncHandler(listCommitteeApprovalComments),
);
