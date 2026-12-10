import type { Request, Response } from 'express';
import { UnauthorizedError } from '../../errors/AppError.js';
import { getPrismaClient } from '../../lib/prisma.js';
import {
  bulkSetMigratedPeriodSummaryLinesSchema,
  generateMigratedPeriodSummaryJournalSchema,
} from './migrated-period-summary.schemas.js';
import { MigratedPeriodSummaryService } from './migrated-period-summary.service.js';
import { OpeningJournalService } from './opening-journal.service.js';

const migratedPeriodSummaryService = new MigratedPeriodSummaryService(getPrismaClient());
const openingJournalService = new OpeningJournalService(getPrismaClient());

function requireAuth(req: Request) {
  if (!req.auth) throw new UnauthorizedError();
  return req.auth;
}

export async function bulkSetMigratedPeriodSummaryLines(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = bulkSetMigratedPeriodSummaryLinesSchema.parse(req.body);
  const items = await migratedPeriodSummaryService.bulkSet(auth.organisationId, auth.userId, req.params.propertyId as string, input);
  res.json({ items });
}

export async function listMigratedPeriodSummaryLines(req: Request, res: Response) {
  const auth = requireAuth(req);
  const items = await migratedPeriodSummaryService.list(auth.organisationId, req.params.propertyId as string);
  res.json({ items });
}

export async function generateMigratedPeriodSummaryJournal(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = generateMigratedPeriodSummaryJournalSchema.parse(req.body);
  const journal = await openingJournalService.generateMigratedPeriodSummaryJournal(
    auth.organisationId,
    auth.userId,
    req.params.propertyId as string,
    input,
  );
  res.status(201).json(journal);
}
