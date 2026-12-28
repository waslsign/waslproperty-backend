import type { Request, Response } from 'express';
import { UnauthorizedError } from '../../errors/AppError.js';
import { getPrismaClient } from '../../lib/prisma.js';
import { WorkOrderCloseoutService } from './work-order-closeout.service.js';
import { WorkOrderHistoryService } from './work-order-history.service.js';
import { financialCloseoutSchema } from './work-order-invoices.schemas.js';

/**
 * M7 phase B3b — maintenance-m7-architecture-design.md §3.3 (financial
 * status), §16 (closeout), §21 (history).
 */
const prisma = getPrismaClient();
const closeouts = new WorkOrderCloseoutService(prisma);
const history = new WorkOrderHistoryService(prisma);

function requireAuth(req: Request) {
  if (!req.auth) throw new UnauthorizedError();
  return req.auth;
}

const id = (req: Request) => req.params.id as string;

export async function getWorkOrderFinancialStatus(req: Request, res: Response) {
  const auth = requireAuth(req);
  res.json(await closeouts.financialStatus(auth.organisationId, id(req)));
}

export async function getWorkOrderFinancialCloseout(req: Request, res: Response) {
  const auth = requireAuth(req);
  res.json(await closeouts.readiness(auth.organisationId, auth, id(req)));
}

export async function recordWorkOrderFinancialCloseout(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = financialCloseoutSchema.parse(req.body);
  res.status(201).json(await closeouts.closeOut(auth.organisationId, auth, id(req), input));
}

export async function getWorkOrderHistory(req: Request, res: Response) {
  const auth = requireAuth(req);
  res.json(await history.getHistory(auth.organisationId, auth, id(req)));
}
