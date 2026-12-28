import { Router } from 'express';
import {
  createWorkOrderDocumentAccessIpRateLimiter,
  createWorkOrderDocumentDownloadRateLimiter,
} from '../../middlewares/authRateLimit.js';
import { asyncHandler } from '../../middlewares/asyncHandler.js';
import {
  downloadPublicWorkOrderDocument,
  getPublicWorkOrderDocument,
} from './work-order-document-access.controller.js';

/**
 * M6 final remediation (design doc §20.8) — public, unauthenticated, like
 * committee-external-access.routes.ts and rfq-public.routes.ts: no
 * `authenticate`; every handler resolves scope purely from the token. The
 * contractor's emailed link is the frontend page
 * `${FRONTEND_URL}/external/work-order-documents/:token`, which calls these.
 */
export const workOrderDocumentAccessRouter = Router();

const viewIpLimiter = createWorkOrderDocumentAccessIpRateLimiter();
const downloadIpLimiter = createWorkOrderDocumentAccessIpRateLimiter();
const downloadTokenLimiter = createWorkOrderDocumentDownloadRateLimiter();

workOrderDocumentAccessRouter.get('/:token', viewIpLimiter, asyncHandler(getPublicWorkOrderDocument));
workOrderDocumentAccessRouter.post(
  '/:token/download',
  downloadIpLimiter,
  downloadTokenLimiter,
  asyncHandler(downloadPublicWorkOrderDocument),
);
