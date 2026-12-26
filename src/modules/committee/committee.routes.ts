import { Router } from 'express';
import { authenticate } from '../../middlewares/auth.middleware.js';
import { asyncHandler } from '../../middlewares/asyncHandler.js';
import { requireCapability } from '../../middlewares/authorize.middleware.js';
import { fromCommitteeApprovalRequestParam } from '../../middlewares/resolvePropertyId.js';
import {
  addCommitteeApprovalComment,
  getCommitteeApprovalRequest,
  listCommitteeApprovalComments,
} from './committee.controller.js';

/** Staff/manager-side detail read (design doc §11.3) — mounted at
 * `/committee-approval-requests`. Creation and the per-maintenance-request
 * list live nested under `/maintenance-requests/:id/committee-approval-
 * requests` instead (see maintenance.routes.ts) since they're naturally
 * scoped by job, not by request id. */
export const committeeRouter = Router();

committeeRouter.use(authenticate);

committeeRouter.get(
  '/:id',
  requireCapability('maintenance.manage', fromCommitteeApprovalRequestParam('id')),
  asyncHandler(getCommitteeApprovalRequest),
);
committeeRouter.get(
  '/:id/comments',
  requireCapability('maintenance.manage', fromCommitteeApprovalRequestParam('id')),
  asyncHandler(listCommitteeApprovalComments),
);
committeeRouter.post(
  '/:id/comments',
  requireCapability('maintenance.manage', fromCommitteeApprovalRequestParam('id')),
  asyncHandler(addCommitteeApprovalComment),
);
