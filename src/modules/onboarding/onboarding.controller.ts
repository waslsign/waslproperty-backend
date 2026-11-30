import type { Request, Response } from 'express';
import { UnauthorizedError } from '../../errors/AppError.js';
import { getPrismaClient } from '../../lib/prisma.js';
import { OnboardingSessionService } from './onboarding-session.service.js';
import { OnboardingDocumentService } from './onboarding-document.service.js';
import {
  createOnboardingSessionSchema,
  presignOnboardingDocumentSchema,
  reclassifyOnboardingDocumentSchema,
  registerOnboardingDocumentSchema,
  updateOnboardingGettingStartedSchema,
} from './onboarding.schemas.js';

const sessionService = new OnboardingSessionService(getPrismaClient());
const documentService = new OnboardingDocumentService(getPrismaClient());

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
