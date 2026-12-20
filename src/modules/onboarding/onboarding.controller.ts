import type { Request, Response } from 'express';
import { NotFoundError, UnauthorizedError } from '../../errors/AppError.js';
import { getPrismaClient } from '../../lib/prisma.js';
import { presignGet } from '../../lib/s3.js';
import { OnboardingSessionService } from './onboarding-session.service.js';
import { OnboardingDocumentService } from './onboarding-document.service.js';
import { OnboardingExtractionReviewService } from './onboarding-extraction-review.service.js';
import { OnboardingAcceptanceReportService } from './onboarding-acceptance-report.service.js';
import { OnboardingPromotionService } from './onboarding-promotion.service.js';
import { retryExtraction } from './onboarding-extraction.service.js';
import {
  activateOnboardingSessionSchema,
  confirmOnboardingFinancialBudgetSchema,
  confirmOnboardingPeopleSchema,
  confirmOnboardingSchemeSchema,
  correctExtractedFieldSchema,
  createOnboardingSessionSchema,
  presignOnboardingDocumentSchema,
  reclassifyOnboardingDocumentSchema,
  registerOnboardingDocumentSchema,
  updateOnboardingGettingStartedSchema,
} from './onboarding.schemas.js';

const sessionService = new OnboardingSessionService(getPrismaClient());
const documentService = new OnboardingDocumentService(getPrismaClient());
const extractionReviewService = new OnboardingExtractionReviewService(getPrismaClient());
const acceptanceReportService = new OnboardingAcceptanceReportService(getPrismaClient());
const promotionService = new OnboardingPromotionService(getPrismaClient());

function requireAuth(req: Request) {
  if (!req.auth) throw new UnauthorizedError();
  return req.auth;
}

export async function createOnboardingSession(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = createOnboardingSessionSchema.parse(req.body);
  const session = await sessionService.create(auth.organisationId, auth, input);
  res.status(201).json(session);
}

export async function listOnboardingSessions(req: Request, res: Response) {
  const auth = requireAuth(req);
  const sessions = await sessionService.list(auth.organisationId);
  res.json(sessions);
}

export async function getOnboardingSession(req: Request, res: Response) {
  const auth = requireAuth(req);
  const result = await sessionService.getById(auth.organisationId, req.params.id as string);
  res.json(result);
}

export async function updateOnboardingGettingStarted(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = updateOnboardingGettingStartedSchema.parse(req.body);
  const session = await sessionService.updateGettingStarted(
    auth.organisationId,
    req.params.id as string,
    input,
  );
  res.json(session);
}

export async function cancelOnboardingSession(req: Request, res: Response) {
  const auth = requireAuth(req);
  const session = await sessionService.cancel(auth.organisationId, auth, req.params.id as string);
  res.json(session);
}

export async function submitOnboardingFinancialApproval(req: Request, res: Response) {
  const auth = requireAuth(req);
  const session = await sessionService.submitForFinancialApproval(
    auth.organisationId,
    auth.userId,
    req.params.id as string,
  );
  res.json(session);
}

export async function approveOnboardingFinancialApproval(req: Request, res: Response) {
  const auth = requireAuth(req);
  const session = await sessionService.approveFinancialApproval(
    auth.organisationId,
    auth.userId,
    req.params.id as string,
  );
  res.json(session);
}

export async function activateOnboardingSession(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = activateOnboardingSessionSchema.parse(req.body);
  const session = await sessionService.activate(auth.organisationId, auth.userId, req.params.id as string, input);
  res.json(session);
}

export async function presignOnboardingDocument(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = presignOnboardingDocumentSchema.parse(req.body);
  const result = await documentService.presign(
    auth.organisationId,
    req.params.id as string,
    input,
  );
  res.json(result);
}

export async function registerOnboardingDocument(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = registerOnboardingDocumentSchema.parse(req.body);
  const document = await documentService.register(
    auth.organisationId,
    req.params.id as string,
    auth,
    input,
  );
  res.status(201).json(document);
}

export async function listOnboardingDocuments(req: Request, res: Response) {
  const auth = requireAuth(req);
  const documents = await documentService.list(auth.organisationId, req.params.id as string);
  res.json(documents);
}

export async function retryOnboardingDocument(req: Request, res: Response) {
  const auth = requireAuth(req);
  const document = await documentService.retry(
    auth.organisationId,
    req.params.documentId as string,
  );
  res.json(document);
}

export async function reclassifyOnboardingDocument(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = reclassifyOnboardingDocumentSchema.parse(req.body);
  const document = await documentService.reclassify(
    auth.organisationId,
    req.params.documentId as string,
    input,
  );
  res.json(document);
}

export async function removeOnboardingDocument(req: Request, res: Response) {
  const auth = requireAuth(req);
  const result = await documentService.remove(
    auth.organisationId,
    req.params.documentId as string,
  );
  res.json(result);
}

export async function getOnboardingDocumentSourceUrl(req: Request, res: Response) {
  const auth = requireAuth(req);
  const prisma = getPrismaClient();
  const document = await prisma.onboardingDocument.findFirst({
    where: { id: req.params.documentId as string, organisationId: auth.organisationId },
  });
  if (!document) throw new NotFoundError('Onboarding document not found');
  const url = await presignGet(document.storageKey);
  res.json({ url });
}

export async function getOnboardingDocumentExtraction(req: Request, res: Response) {
  const auth = requireAuth(req);
  const result = await extractionReviewService.getExtraction(
    auth.organisationId,
    req.params.documentId as string,
  );
  res.json(result);
}

export async function retryOnboardingDocumentExtraction(req: Request, res: Response) {
  const auth = requireAuth(req);
  const document = await retryExtraction(
    getPrismaClient(),
    auth.organisationId,
    req.params.documentId as string,
  );
  res.json(document);
}

export async function correctOnboardingExtractedField(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = correctExtractedFieldSchema.parse(req.body);
  const field = await extractionReviewService.correctField(
    auth.organisationId,
    req.params.documentId as string,
    req.params.fieldId as string,
    auth.userId,
    input,
  );
  res.json(field);
}

export async function getOnboardingReconciliation(req: Request, res: Response) {
  const auth = requireAuth(req);
  const result = await extractionReviewService.getReconciliation(
    auth.organisationId,
    req.params.id as string,
  );
  res.json(result);
}

/** Phase 7 — SP98390 acceptance reporting. Composes the existing
 * reconciliation checks rather than duplicating them. */
export async function getOnboardingAcceptanceReport(req: Request, res: Response) {
  const auth = requireAuth(req);
  const result = await acceptanceReportService.build(auth.organisationId, req.params.id as string);
  res.json(result);
}

export async function getOnboardingSchemeDraft(req: Request, res: Response) {
  const auth = requireAuth(req);
  const draft = await promotionService.getSchemeDraft(auth.organisationId, req.params.id as string);
  res.json(draft);
}

export async function confirmOnboardingScheme(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = confirmOnboardingSchemeSchema.parse(req.body);
  const result = await promotionService.confirmScheme(
    auth.organisationId,
    auth.userId,
    req.params.id as string,
    input,
  );
  res.json(result);
}

export async function getOnboardingPeopleDraft(req: Request, res: Response) {
  const auth = requireAuth(req);
  const draft = await promotionService.getPeopleDraft(auth.organisationId, req.params.id as string);
  res.json(draft);
}

export async function getOnboardingFinancialDraft(req: Request, res: Response) {
  const auth = requireAuth(req);
  const draft = await promotionService.getFinancialDraft(auth.organisationId, req.params.id as string);
  res.json(draft);
}

export async function confirmOnboardingPeople(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = confirmOnboardingPeopleSchema.parse(req.body);
  const result = await promotionService.confirmPeople(
    auth.organisationId,
    auth.userId,
    req.params.id as string,
    input,
  );
  res.json(result);
}

export async function confirmOnboardingFinancialBudget(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = confirmOnboardingFinancialBudgetSchema.parse(req.body);
  const result = await promotionService.confirmFinancialBudget(
    auth.organisationId,
    auth.userId,
    req.params.id as string,
    input,
  );
  res.json(result);
}
