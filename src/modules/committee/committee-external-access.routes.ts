import { Router } from 'express';
import { createCommitteeExternalIpRateLimiter, createCommitteeOtpRequestRateLimiter } from '../../middlewares/authRateLimit.js';
import { asyncHandler } from '../../middlewares/asyncHandler.js';
import {
  addCommitteeApprovalCommentExternal,
  decideCommitteeApprovalExternal,
  getPublicCommitteeApproval,
  getVerifiedCommitteeApprovalAttachment,
  getVerifiedCommitteeApprovalPack,
  requestCommitteeOtp,
  verifyCommitteeOtp,
} from './committee-external-access.controller.js';

/**
 * Public, unauthenticated — mirrors rfq-public.routes.ts exactly (design
 * doc §9.2/§11.5): no `authenticate` middleware at all, every handler
 * resolves identity and scope purely from the high-entropy token in the
 * URL. GET .../{token} and commenting never require the OTP step and
 * never return confidential pack content (see
 * CommitteeExternalAccessService.getPreview's own doc comment); the full
 * pack is only available from GET .../{token}/details once this token's
 * OTP has been verified, and `/decide` always re-verifies regardless.
 */
export const committeeExternalAccessRouter = Router();

const otpRequestLimiter = createCommitteeOtpRequestRateLimiter();
const otpRequestIpLimiter = createCommitteeExternalIpRateLimiter();
const verifyIpLimiter = createCommitteeExternalIpRateLimiter();
const decideIpLimiter = createCommitteeExternalIpRateLimiter();

committeeExternalAccessRouter.get('/:token', asyncHandler(getPublicCommitteeApproval));
committeeExternalAccessRouter.get('/:token/details', asyncHandler(getVerifiedCommitteeApprovalPack));
committeeExternalAccessRouter.get(
  '/:token/attachments/:attachmentId',
  asyncHandler(getVerifiedCommitteeApprovalAttachment),
);
committeeExternalAccessRouter.post(
  '/:token/request-otp',
  otpRequestIpLimiter,
  otpRequestLimiter,
  asyncHandler(requestCommitteeOtp),
);
committeeExternalAccessRouter.post(
  '/:token/verify-otp',
  verifyIpLimiter,
  asyncHandler(verifyCommitteeOtp),
);
committeeExternalAccessRouter.post(
  '/:token/decide',
  decideIpLimiter,
  asyncHandler(decideCommitteeApprovalExternal),
);
committeeExternalAccessRouter.post('/:token/comments', asyncHandler(addCommitteeApprovalCommentExternal));
