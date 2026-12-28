import type { Request, Response } from 'express';
import { UnauthorizedError } from '../../errors/AppError.js';
import { getPrismaClient } from '../../lib/prisma.js';
import {
  createContractorSupplierLinkSchema,
  endContractorSupplierLinkSchema,
  listContractorSupplierLinksQuerySchema,
} from './contractor-supplier-links.schemas.js';
import { ContractorSupplierLinksService } from './contractor-supplier-links.service.js';

const service = new ContractorSupplierLinksService(getPrismaClient());

function requireAuth(req: Request) {
  if (!req.auth) throw new UnauthorizedError();
  return req.auth;
}

/** M7 (design §5) — financials.view. */
export async function listContractorSupplierLinks(req: Request, res: Response) {
  const auth = requireAuth(req);
  const query = listContractorSupplierLinksQuerySchema.parse(req.query);
  res.json(await service.list(auth.organisationId, req.params.propertyId as string, query));
}

/** M7 (design §5) — financials.manage. */
export async function createContractorSupplierLink(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = createContractorSupplierLinkSchema.parse(req.body);
  res.status(201).json(await service.create(auth.organisationId, auth.userId, req.params.propertyId as string, input));
}

/** M7 (design §5) — financials.manage. */
export async function endContractorSupplierLink(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = endContractorSupplierLinkSchema.parse(req.body);
  res.json(await service.end(auth.organisationId, auth.userId, req.params.propertyId as string, req.params.linkId as string, input.reason));
}
