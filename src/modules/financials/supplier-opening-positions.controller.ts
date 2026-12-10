import type { Request, Response } from 'express';
import { UnauthorizedError } from '../../errors/AppError.js';
import { getPrismaClient } from '../../lib/prisma.js';
import { OpeningJournalService } from './opening-journal.service.js';
import { bulkSetSupplierOpeningPositionsSchema, generateSupplierOpeningJournalSchema } from './supplier-opening-positions.schemas.js';
import { SupplierOpeningPositionService } from './supplier-opening-positions.service.js';

const supplierOpeningPositionService = new SupplierOpeningPositionService(getPrismaClient());
const openingJournalService = new OpeningJournalService(getPrismaClient());

function requireAuth(req: Request) {
  if (!req.auth) throw new UnauthorizedError();
  return req.auth;
}

export async function bulkSetSupplierOpeningPositions(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = bulkSetSupplierOpeningPositionsSchema.parse(req.body);
  const items = await supplierOpeningPositionService.bulkSet(auth.organisationId, auth.userId, req.params.propertyId as string, input);
  res.json({ items });
}

export async function listSupplierOpeningPositions(req: Request, res: Response) {
  const auth = requireAuth(req);
  const items = await supplierOpeningPositionService.list(auth.organisationId, req.params.propertyId as string);
  res.json({ items });
}

export async function generateSupplierOpeningJournal(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = generateSupplierOpeningJournalSchema.parse(req.body);
  const journal = await openingJournalService.generateSupplierOpeningJournal(
    auth.organisationId,
    auth.userId,
    req.params.propertyId as string,
    input,
  );
  res.status(201).json(journal);
}
