import { Router, type RequestHandler } from 'express';
import { asyncHandler } from '../../middlewares/asyncHandler.js';
import { createDemoEnquiryRateLimiters } from '../../middlewares/authRateLimit.js';
import { submitDemoEnquiry } from './website-enquiries.controller.js';

/**
 * Public marketing-website endpoints — unauthenticated, no organisation
 * scope. Mounted at /api/v1/public. CORS is the app-wide FRONTEND_URL
 * allowlist (app.ts); nothing here widens it.
 */
export function createPublicWebsiteRouter(
  rateLimiters: RequestHandler[] = createDemoEnquiryRateLimiters(),
) {
  const router = Router();
  router.post('/demo-enquiries', ...rateLimiters, asyncHandler(submitDemoEnquiry));
  return router;
}

export const publicWebsiteRouter = createPublicWebsiteRouter();
