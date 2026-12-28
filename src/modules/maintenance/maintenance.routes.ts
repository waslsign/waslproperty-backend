import { Router } from 'express';
import { authenticate } from '../../middlewares/auth.middleware.js';
import { requireCapability } from '../../middlewares/authorize.middleware.js';
import { fromMaintenanceRequestParam } from '../../middlewares/resolvePropertyId.js';
import { resolveMaintenanceRequestReference } from '../../middlewares/resolvePublicReference.js';
import { asyncHandler } from '../../middlewares/asyncHandler.js';
import {
  createCommitteeApprovalRequest,
  listCommitteeApprovalRequestsForMaintenanceRequest,
} from '../committee/committee.controller.js';
import {
  listMaintenanceAttachments,
  presignMaintenanceAttachments,
  registerMaintenanceAttachments,
} from './attachments.controller.js';
import {
  generateQuoteComparisonSummary,
  getQuoteComparisonSummary,
  reviewQuoteComparisonSummary,
  updateQuoteComparisonSummary,
} from '../quotes/quote-comparison.controller.js';
import {
  allocateMaintenanceRequestFinancials,
  assignMaintenanceRequest,
  createMaintenanceRequest,
  getMaintenanceRequest,
  getMaintenanceRequestBudgetAvailability,
  listMaintenanceRequests,
  rejectMaintenanceRequest,
  updateMaintenanceRequest,
  updateMaintenanceRequestStatus,
} from './maintenance.controller.js';
import { submitMaintenanceCompletionFeedback } from './completion-feedback.controller.js';

export const maintenanceRouter = Router();

maintenanceRouter.use(authenticate);

// Scoping (org staff full visibility vs. a resident's own reports only vs.
// a property-scoped manager's assigned properties) happens inside
// MaintenanceService — see its list()/getById() for the full resolution.
maintenanceRouter.get('/', asyncHandler(listMaintenanceRequests));
maintenanceRouter.post('/', asyncHandler(createMaintenanceRequest));
maintenanceRouter.get(
  '/:id',
  resolveMaintenanceRequestReference('id'),
  asyncHandler(getMaintenanceRequest),
);
// M7 (design §18.5) — reporter completion feedback. No capability: the
// service admits only the request's own reporter (404 for anyone else).
maintenanceRouter.post(
  '/:id/completion-feedback',
  resolveMaintenanceRequestReference('id'),
  asyncHandler(submitMaintenanceCompletionFeedback),
);
maintenanceRouter.patch(
  '/:id/status',
  resolveMaintenanceRequestReference('id'),
  requireCapability('maintenance.manage', fromMaintenanceRequestParam('id')),
  asyncHandler(updateMaintenanceRequestStatus),
);
maintenanceRouter.patch(
  '/:id',
  resolveMaintenanceRequestReference('id'),
  requireCapability('maintenance.manage', fromMaintenanceRequestParam('id')),
  asyncHandler(updateMaintenanceRequest),
);
maintenanceRouter.patch(
  '/:id/assign',
  resolveMaintenanceRequestReference('id'),
  requireCapability('maintenance.manage', fromMaintenanceRequestParam('id')),
  asyncHandler(assignMaintenanceRequest),
);
// M4 §9 — distinct from the generic status patch above: always requires a
// reason, and refuses outright once a linked work order has reached
// READY or beyond (see MaintenanceService.reject's own doc comment).
maintenanceRouter.patch(
  '/:id/reject',
  resolveMaintenanceRequestReference('id'),
  requireCapability('maintenance.manage', fromMaintenanceRequestParam('id')),
  asyncHandler(rejectMaintenanceRequest),
);
// M2 (maintenance-financial integration) — financials.manage/financials.
// view, deliberately never maintenance.manage/maintenance.view (client's
// M2 §8: the two are never implied by each other).
maintenanceRouter.patch(
  '/:id/financial-allocation',
  resolveMaintenanceRequestReference('id'),
  requireCapability('financials.manage', fromMaintenanceRequestParam('id')),
  asyncHandler(allocateMaintenanceRequestFinancials),
);
maintenanceRouter.get(
  '/:id/budget-availability',
  resolveMaintenanceRequestReference('id'),
  requireCapability('financials.view', fromMaintenanceRequestParam('id')),
  asyncHandler(getMaintenanceRequestBudgetAvailability),
);

// M3 — committee approval request creation combines pack preparation and
// request creation into one manager action (design doc §11.3); re-calling
// this on a request with an existing PENDING committee request supersedes
// it (material-change resubmission), see CommitteeApprovalRequestService.
maintenanceRouter.post(
  '/:id/committee-approval-requests',
  resolveMaintenanceRequestReference('id'),
  requireCapability('maintenance.manage', fromMaintenanceRequestParam('id')),
  asyncHandler(createCommitteeApprovalRequest),
);
maintenanceRouter.get(
  '/:id/committee-approval-requests',
  resolveMaintenanceRequestReference('id'),
  requireCapability('maintenance.manage', fromMaintenanceRequestParam('id')),
  asyncHandler(listCommitteeApprovalRequestsForMaintenanceRequest),
);

maintenanceRouter.post(
  '/:id/attachments/presign',
  resolveMaintenanceRequestReference('id'),
  asyncHandler(presignMaintenanceAttachments),
);
maintenanceRouter.post(
  '/:id/attachments',
  resolveMaintenanceRequestReference('id'),
  asyncHandler(registerMaintenanceAttachments),
);
maintenanceRouter.get(
  '/:id/attachments',
  resolveMaintenanceRequestReference('id'),
  asyncHandler(listMaintenanceAttachments),
);

// M5 §1/§2/§6 — structured quote comparison. quotes.view/quotes.manage
// (never maintenance.view/maintenance.manage), matching
// get_quote_comparison_facts' own requiredCapability and M2's own
// financials.*-vs-maintenance.* precedent: viewing/generating a
// comparison of commercial quote terms is a quotes capability, not a
// maintenance-request capability, even though it is scoped by
// maintenanceRequestId in the URL.
maintenanceRouter.get(
  '/:id/comparison-summary',
  resolveMaintenanceRequestReference('id'),
  requireCapability('quotes.view', fromMaintenanceRequestParam('id')),
  asyncHandler(getQuoteComparisonSummary),
);
maintenanceRouter.post(
  '/:id/comparison-summary',
  resolveMaintenanceRequestReference('id'),
  requireCapability('quotes.manage', fromMaintenanceRequestParam('id')),
  asyncHandler(generateQuoteComparisonSummary),
);
maintenanceRouter.patch(
  '/:id/comparison-summary/:summaryId',
  resolveMaintenanceRequestReference('id'),
  requireCapability('quotes.manage', fromMaintenanceRequestParam('id')),
  asyncHandler(updateQuoteComparisonSummary),
);
maintenanceRouter.post(
  '/:id/comparison-summary/:summaryId/review',
  resolveMaintenanceRequestReference('id'),
  requireCapability('quotes.manage', fromMaintenanceRequestParam('id')),
  asyncHandler(reviewQuoteComparisonSummary),
);
