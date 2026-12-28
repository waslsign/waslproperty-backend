import { Router } from 'express';
import { asyncHandler } from '../../middlewares/asyncHandler.js';
import {
  createWorkOrderSubmissionIpRateLimiter,
  createWorkOrderSubmissionOtpRateLimiter,
  createWorkOrderSubmissionUploadRateLimiter,
} from '../../middlewares/authRateLimit.js';
import {
  getPublicWorkOrderSubmission,
  getWorkOrderSubmissionDetails,
  presignWorkOrderSubmissionAttachment,
  registerWorkOrderSubmissionAttachment,
  requestWorkOrderSubmissionOtp,
  submitWorkOrderCompletion,
  submitWorkOrderInvoice,
  submitWorkOrderProgress,
  verifyWorkOrderSubmissionOtp,
} from './work-order-submission-access.controller.js';

/**
 * M7 (design §8.2) — public, unauthenticated, like the committee external
 * routes and the M6 document link: no `authenticate`; every handler resolves
 * scope purely from the token and fails closed with a uniform 404. The
 * contractor's emailed link is the frontend page
 * `${FRONTEND_URL}/external/work-order-submissions/:token`, which calls these.
 * A WorkOrderDocumentAccessToken (M6) is never accepted here.
 */
export const workOrderSubmissionAccessRouter = Router();

const ip = () => createWorkOrderSubmissionIpRateLimiter();
const otpLimiter = createWorkOrderSubmissionOtpRateLimiter();
const uploadLimiter = createWorkOrderSubmissionUploadRateLimiter();

workOrderSubmissionAccessRouter.get('/:token', ip(), asyncHandler(getPublicWorkOrderSubmission));
workOrderSubmissionAccessRouter.post('/:token/request-otp', ip(), otpLimiter, asyncHandler(requestWorkOrderSubmissionOtp));
workOrderSubmissionAccessRouter.post('/:token/verify-otp', ip(), asyncHandler(verifyWorkOrderSubmissionOtp));
workOrderSubmissionAccessRouter.get('/:token/details', ip(), asyncHandler(getWorkOrderSubmissionDetails));
workOrderSubmissionAccessRouter.post('/:token/attachments/presign', ip(), uploadLimiter, asyncHandler(presignWorkOrderSubmissionAttachment));
workOrderSubmissionAccessRouter.post('/:token/attachments', ip(), asyncHandler(registerWorkOrderSubmissionAttachment));
workOrderSubmissionAccessRouter.post('/:token/progress', ip(), asyncHandler(submitWorkOrderProgress));
workOrderSubmissionAccessRouter.post('/:token/completion', ip(), asyncHandler(submitWorkOrderCompletion));
workOrderSubmissionAccessRouter.post('/:token/invoices', ip(), asyncHandler(submitWorkOrderInvoice));
