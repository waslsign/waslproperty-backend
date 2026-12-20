import { Router } from 'express';
import { authenticate } from '../../middlewares/auth.middleware.js';
import { requireCapability } from '../../middlewares/authorize.middleware.js';
import { asyncHandler } from '../../middlewares/asyncHandler.js';
import {
  activateOnboardingSession,
  approveOnboardingFinancialApproval,
  cancelOnboardingSession,
  confirmOnboardingFinancialBudget,
  confirmOnboardingPeople,
  confirmOnboardingScheme,
  correctOnboardingExtractedField,
  createOnboardingSession,
  getOnboardingAcceptanceReport,
  getOnboardingDocumentExtraction,
  getOnboardingDocumentSourceUrl,
  getOnboardingFinancialDraft,
  getOnboardingPeopleDraft,
  getOnboardingReconciliation,
  getOnboardingSchemeDraft,
  getOnboardingSession,
  listOnboardingDocuments,
  listOnboardingSessions,
  presignOnboardingDocument,
  reclassifyOnboardingDocument,
  registerOnboardingDocument,
  removeOnboardingDocument,
  retryOnboardingDocument,
  retryOnboardingDocumentExtraction,
  submitOnboardingFinancialApproval,
  updateOnboardingGettingStarted,
} from './onboarding.controller.js';

export const onboardingRouter = Router();

/** No resolvePropertyId — same shape as property-documents.routes.ts: a
 * NEW_SCHEME session has no Property yet, and EXISTING_SCHEME_MIGRATION's
 * ownership of the property it names is checked inside the service
 * (OnboardingSessionService.create), not at the route layer. */
onboardingRouter.use(authenticate);

/** Phase 5 — registered ahead of the onboarding.manage blanket `.use`
 * below so an onboarding.approve holder who does NOT also hold
 * onboarding.manage can still reach this one action. See
 * capabilities.ts's own doc comment on why these are deliberately
 * separate capabilities despite the same person often holding both. */
onboardingRouter.post(
  '/:id/approve-financial-approval',
  requireCapability('onboarding.approve'),
  asyncHandler(approveOnboardingFinancialApproval),
);

onboardingRouter.use(requireCapability('onboarding.manage'));

onboardingRouter.post('/', asyncHandler(createOnboardingSession));
onboardingRouter.get('/', asyncHandler(listOnboardingSessions));
onboardingRouter.get('/:id', asyncHandler(getOnboardingSession));
onboardingRouter.patch('/:id/getting-started', asyncHandler(updateOnboardingGettingStarted));
onboardingRouter.post('/:id/cancel', asyncHandler(cancelOnboardingSession));

onboardingRouter.post('/:id/documents/presign', asyncHandler(presignOnboardingDocument));
onboardingRouter.post('/:id/documents', asyncHandler(registerOnboardingDocument));
onboardingRouter.get('/:id/documents', asyncHandler(listOnboardingDocuments));
onboardingRouter.post('/:id/documents/:documentId/retry', asyncHandler(retryOnboardingDocument));
onboardingRouter.patch(
  '/:id/documents/:documentId/reclassify',
  asyncHandler(reclassifyOnboardingDocument),
);
onboardingRouter.delete(
  '/:id/documents/:documentId',
  asyncHandler(removeOnboardingDocument),
);
onboardingRouter.get(
  '/:id/documents/:documentId/source-url',
  asyncHandler(getOnboardingDocumentSourceUrl),
);
onboardingRouter.get(
  '/:id/documents/:documentId/extraction',
  asyncHandler(getOnboardingDocumentExtraction),
);
onboardingRouter.post(
  '/:id/documents/:documentId/extraction/retry',
  asyncHandler(retryOnboardingDocumentExtraction),
);
onboardingRouter.patch(
  '/:id/documents/:documentId/fields/:fieldId',
  asyncHandler(correctOnboardingExtractedField),
);
onboardingRouter.get('/:id/reconciliation', asyncHandler(getOnboardingReconciliation));
// Phase 7 — SP98390 acceptance reporting.
onboardingRouter.get('/:id/acceptance-report', asyncHandler(getOnboardingAcceptanceReport));

onboardingRouter.get('/:id/scheme-draft', asyncHandler(getOnboardingSchemeDraft));
onboardingRouter.post('/:id/confirm-scheme', asyncHandler(confirmOnboardingScheme));
onboardingRouter.get('/:id/people-draft', asyncHandler(getOnboardingPeopleDraft));
onboardingRouter.post('/:id/confirm-people', asyncHandler(confirmOnboardingPeople));
onboardingRouter.get('/:id/financial-draft', asyncHandler(getOnboardingFinancialDraft));
onboardingRouter.post('/:id/confirm-financial-budget', asyncHandler(confirmOnboardingFinancialBudget));

onboardingRouter.post(
  '/:id/submit-financial-approval',
  asyncHandler(submitOnboardingFinancialApproval),
);

onboardingRouter.post('/:id/activate', asyncHandler(activateOnboardingSession));
