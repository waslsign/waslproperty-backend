import type { Request, Response } from 'express';
import { UnauthorizedError } from '../../errors/AppError.js';
import { getPrismaClient } from '../../lib/prisma.js';
import { assertAiAvailable } from '../ai/ai.service.js';
import {
  generateComparisonSummary,
  getComparisonSummary,
  markReviewed,
  updateComparisonSummary,
} from './quote-comparison-ai.service.js';
import { updateComparisonSummarySchema } from './quote-comparison.schemas.js';

const prisma = getPrismaClient();

function requireAuth(req: Request) {
  if (!req.auth) throw new UnauthorizedError();
  return req.auth;
}

export async function getQuoteComparisonSummary(req: Request, res: Response) {
  const auth = requireAuth(req);
  const summary = await getComparisonSummary(prisma, auth.organisationId, req.params.id as string);
  res.json(summary);
}

export async function generateQuoteComparisonSummary(req: Request, res: Response) {
  const auth = requireAuth(req);
  // M5 final-acceptance §5 — quotes.manage (the route's own capability
  // gate) is not the same as the organisation's AI feature config/ai.use
  // capability; this call actually spends real AI usage, so it needs its
  // own server-side gate, not just the frontend disabling its button.
  await assertAiAvailable(prisma, auth);
  const summary = await generateComparisonSummary(prisma, auth.organisationId, auth.userId, req.params.id as string);
  res.status(201).json(summary);
}

export async function updateQuoteComparisonSummary(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = updateComparisonSummarySchema.parse(req.body);
  const summary = await updateComparisonSummary(
    prisma,
    auth.organisationId,
    auth.userId,
    req.params.id as string,
    req.params.summaryId as string,
    input.content,
  );
  res.json(summary);
}

export async function reviewQuoteComparisonSummary(req: Request, res: Response) {
  const auth = requireAuth(req);
  const summary = await markReviewed(
    prisma,
    auth.organisationId,
    auth.userId,
    req.params.id as string,
    req.params.summaryId as string,
  );
  res.json(summary);
}
