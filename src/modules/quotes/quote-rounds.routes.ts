import { Router } from 'express';
import { authenticate } from '../../middlewares/auth.middleware.js';
import { requireCapability } from '../../middlewares/authorize.middleware.js';
import {
  fromMaintenanceRequestParam,
  fromQuoteParam,
  fromQuoteRoundInvitationParam,
  fromQuoteRoundParam,
} from '../../middlewares/resolvePropertyId.js';
import {
  resolveMaintenanceRequestReference,
  resolveQuoteRoundReference,
} from '../../middlewares/resolvePublicReference.js';
import { getPrismaClient } from '../../lib/prisma.js';
import { asyncHandler } from '../../middlewares/asyncHandler.js';
import {
  askQuoteClarification,
  awardQuoteRound,
  cancelQuoteRound,
  createFollowUpQuoteRound,
  createQuoteRound,
  getEligibleContractorsForRequest,
  getQuoteRound,
  getQuoteRoundByMaintenanceRequest,
  inviteContractors,
  listQuoteAttachments,
  listQuoteClarifications,
  presignQuoteAttachment,
  registerQuoteAttachment,
  removeQuoteAttachment,
  replaceQuoteAttachment,
  sendQuoteRoundReminder,
  updateComparisonNotes,
} from './quote-rounds.controller.js';
import {
  acceptQuoteExtractedField,
  correctQuoteExtractedField,
  getQuoteExtraction,
  promoteQuoteExtraction,
  requestQuoteExtraction,
} from './quote-extraction.controller.js';

export const quoteRoundsRouter = Router();

const prisma = getPrismaClient();

quoteRoundsRouter.use(authenticate);

quoteRoundsRouter.post(
  '/',
  requireCapability('quotes.manage', async (req) => {
    const maintenanceRequestId = req.body?.maintenanceRequestId as string | undefined;
    if (!maintenanceRequestId || !req.auth) return undefined;
    const request = await prisma.maintenanceRequest.findFirst({
      where: { id: maintenanceRequestId, organisationId: req.auth.organisationId },
      select: { propertyId: true },
    });
    return request?.propertyId;
  }),
  asyncHandler(createQuoteRound),
);
quoteRoundsRouter.get(
  '/by-request/:maintenanceRequestId',
  resolveMaintenanceRequestReference('maintenanceRequestId'),
  requireCapability('quotes.view', fromMaintenanceRequestParam('maintenanceRequestId')),
  asyncHandler(getQuoteRoundByMaintenanceRequest),
);
quoteRoundsRouter.get(
  '/by-request/:maintenanceRequestId/eligible-contractors',
  resolveMaintenanceRequestReference('maintenanceRequestId'),
  requireCapability('quotes.manage', fromMaintenanceRequestParam('maintenanceRequestId')),
  asyncHandler(getEligibleContractorsForRequest),
);
quoteRoundsRouter.get(
  '/:id',
  resolveQuoteRoundReference('id'),
  requireCapability('quotes.view', fromQuoteRoundParam('id')),
  asyncHandler(getQuoteRound),
);
quoteRoundsRouter.post(
  '/:id/invitations',
  resolveQuoteRoundReference('id'),
  requireCapability('quotes.manage', fromQuoteRoundParam('id')),
  asyncHandler(inviteContractors),
);
quoteRoundsRouter.post(
  '/:id/award',
  resolveQuoteRoundReference('id'),
  requireCapability('quotes.approve', fromQuoteRoundParam('id')),
  asyncHandler(awardQuoteRound),
);
quoteRoundsRouter.post(
  '/:id/cancel',
  resolveQuoteRoundReference('id'),
  requireCapability('quotes.manage', fromQuoteRoundParam('id')),
  asyncHandler(cancelQuoteRound),
);
quoteRoundsRouter.post(
  '/:id/follow-up',
  resolveQuoteRoundReference('id'),
  requireCapability('quotes.manage', fromQuoteRoundParam('id')),
  asyncHandler(createFollowUpQuoteRound),
);
quoteRoundsRouter.put(
  '/:id/comparison-notes',
  resolveQuoteRoundReference('id'),
  requireCapability('quotes.manage', fromQuoteRoundParam('id')),
  asyncHandler(updateComparisonNotes),
);
quoteRoundsRouter.post(
  '/invitations/:id/remind',
  requireCapability('quotes.manage', fromQuoteRoundInvitationParam('id')),
  asyncHandler(sendQuoteRoundReminder),
);
quoteRoundsRouter.get(
  '/invitations/:id/clarifications',
  requireCapability('quotes.manage', fromQuoteRoundInvitationParam('id')),
  asyncHandler(listQuoteClarifications),
);
quoteRoundsRouter.post(
  '/invitations/:id/clarifications',
  requireCapability('quotes.manage', fromQuoteRoundInvitationParam('id')),
  asyncHandler(askQuoteClarification),
);

// Quote document attachments — keyed by quoteId, not roundId, so these
// live under the same resolver quotesRouter already uses.
quoteRoundsRouter.post(
  '/quotes/:id/attachments/presign',
  requireCapability('quotes.manage', fromQuoteParam('id')),
  asyncHandler(presignQuoteAttachment),
);
quoteRoundsRouter.post(
  '/quotes/:id/attachments',
  requireCapability('quotes.manage', fromQuoteParam('id')),
  asyncHandler(registerQuoteAttachment),
);
quoteRoundsRouter.get(
  '/quotes/:id/attachments',
  requireCapability('quotes.view', fromQuoteParam('id')),
  asyncHandler(listQuoteAttachments),
);
quoteRoundsRouter.post(
  '/quotes/:id/attachments/:attachmentId/replace',
  requireCapability('quotes.manage', fromQuoteParam('id')),
  asyncHandler(replaceQuoteAttachment),
);
quoteRoundsRouter.delete(
  '/quotes/:id/attachments/:attachmentId',
  requireCapability('quotes.manage', fromQuoteParam('id')),
  asyncHandler(removeQuoteAttachment),
);

// M5 — AI Quotation Intelligence. Same quotes.view/quotes.manage gating as
// the attachments above — no separate AI-specific capability, mirroring
// onboarding's own single onboarding.manage gate for its extraction
// trigger.
quoteRoundsRouter.post(
  '/quotes/:id/attachments/:attachmentId/extraction',
  requireCapability('quotes.manage', fromQuoteParam('id')),
  asyncHandler(requestQuoteExtraction),
);
quoteRoundsRouter.get(
  '/quotes/:id/extractions/:extractionId',
  requireCapability('quotes.view', fromQuoteParam('id')),
  asyncHandler(getQuoteExtraction),
);
quoteRoundsRouter.post(
  '/quotes/:id/extractions/:extractionId/fields/:fieldId/correct',
  requireCapability('quotes.manage', fromQuoteParam('id')),
  asyncHandler(correctQuoteExtractedField),
);
quoteRoundsRouter.post(
  '/quotes/:id/extractions/:extractionId/fields/:fieldId/accept',
  requireCapability('quotes.manage', fromQuoteParam('id')),
  asyncHandler(acceptQuoteExtractedField),
);
quoteRoundsRouter.post(
  '/quotes/:id/extractions/:extractionId/promote',
  requireCapability('quotes.manage', fromQuoteParam('id')),
  asyncHandler(promoteQuoteExtraction),
);
