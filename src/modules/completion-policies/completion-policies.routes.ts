import { Router } from 'express';
import { authenticate, requireOrgRole } from '../../middlewares/auth.middleware.js';
import { asyncHandler } from '../../middlewares/asyncHandler.js';
import { resolvePropertyReference } from '../../middlewares/resolvePublicReference.js';
import {
  deletePropertyCompletionPolicy,
  getOrganisationCompletionPolicy,
  getPropertyCompletionPolicy,
  putOrganisationCompletionPolicy,
  putPropertyCompletionPolicy,
} from './completion-policies.controller.js';

/**
 * M7 (design §6) — completion requirements configuration. Organisation-wide
 * business policy, so the same bar as Approval & Acceptance
 * (approval-policy.routes.ts): org OWNER/ADMIN only, not a capability.
 */
export const completionPoliciesRouter = Router();

completionPoliciesRouter.use(authenticate, requireOrgRole(['OWNER', 'ADMIN']));

completionPoliciesRouter.get('/organisation', asyncHandler(getOrganisationCompletionPolicy));
completionPoliciesRouter.put('/organisation', asyncHandler(putOrganisationCompletionPolicy));
completionPoliciesRouter.get('/properties/:propertyId', resolvePropertyReference('propertyId'), asyncHandler(getPropertyCompletionPolicy));
completionPoliciesRouter.put('/properties/:propertyId', resolvePropertyReference('propertyId'), asyncHandler(putPropertyCompletionPolicy));
completionPoliciesRouter.delete('/properties/:propertyId', resolvePropertyReference('propertyId'), asyncHandler(deletePropertyCompletionPolicy));
