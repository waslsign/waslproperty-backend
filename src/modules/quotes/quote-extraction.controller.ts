import type { Request, Response } from 'express';
import { UnauthorizedError } from '../../errors/AppError.js';
import { getPrismaClient } from '../../lib/prisma.js';
import { assertAiAvailable } from '../ai/ai.service.js';
import {
  acceptField,
  correctField,
  getExtraction,
  promoteToQuote,
  requestExtraction,
} from './quote-extraction.service.js';
import { correctExtractedFieldSchema } from './quote-extraction.schemas.js';

const prisma = getPrismaClient();

function requireAuth(req: Request) {
  if (!req.auth) throw new UnauthorizedError();
  return req.auth;
}

export async function requestQuoteExtraction(req: Request, res: Response) {
  const auth = requireAuth(req);
  // M5 final-acceptance §5 — quotes.manage (the route's own capability
  // gate) is not the same as the organisation's AI feature config/ai.use
  // capability; this call actually spends real AI usage, so it needs its
  // own server-side gate, not just the frontend disabling its button.
  await assertAiAvailable(prisma, auth);
  const extraction = await requestExtraction(
    prisma,
    auth.organisationId,
    auth.userId,
    req.params.id as string,
    req.params.attachmentId as string,
  );
  res.status(201).json(extraction);
}

export async function getQuoteExtraction(req: Request, res: Response) {
  const auth = requireAuth(req);
  const extraction = await getExtraction(
    prisma,
    auth.organisationId,
    req.params.id as string,
    req.params.extractionId as string,
  );
  res.json(extraction);
}

export async function correctQuoteExtractedField(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = correctExtractedFieldSchema.parse(req.body);
  const field = await correctField(
    prisma,
    auth.organisationId,
    auth.userId,
    req.params.id as string,
    req.params.extractionId as string,
    req.params.fieldId as string,
    input.value,
    input.reason,
  );
  res.json(field);
}

export async function acceptQuoteExtractedField(req: Request, res: Response) {
  const auth = requireAuth(req);
  const field = await acceptField(
    prisma,
    auth.organisationId,
    auth.userId,
    req.params.id as string,
    req.params.extractionId as string,
    req.params.fieldId as string,
  );
  res.json(field);
}

export async function promoteQuoteExtraction(req: Request, res: Response) {
  const auth = requireAuth(req);
  const result = await promoteToQuote(
    prisma,
    auth.organisationId,
    auth.userId,
    req.params.id as string,
    req.params.extractionId as string,
  );
  res.json(result);
}
