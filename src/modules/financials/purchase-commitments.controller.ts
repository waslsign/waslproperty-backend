import type { Request, Response } from 'express';
import { UnauthorizedError } from '../../errors/AppError.js';
import { getPrismaClient } from '../../lib/prisma.js';
import { PurchaseCommitmentService } from './purchase-commitment.service.js';
import {
  adjustPurchaseCommitmentSchema,
  consumePurchaseCommitmentSchema,
  createPurchaseCommitmentSchema,
  releaseOrCancelPurchaseCommitmentSchema,
} from './purchase-commitments.schemas.js';

const commitmentService = new PurchaseCommitmentService(getPrismaClient());

function requireAuth(req: Request) {
  if (!req.auth) throw new UnauthorizedError();
  return req.auth;
}

export async function createPurchaseCommitment(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = createPurchaseCommitmentSchema.parse(req.body);
  const commitment = await commitmentService.createCommitment(auth.organisationId, auth, input);
  res.status(201).json(commitment);
}

export async function getPurchaseCommitment(req: Request, res: Response) {
  const auth = requireAuth(req);
  const commitment = await commitmentService.get(auth.organisationId, req.params.id as string);
  res.json(commitment);
}

export async function getPurchaseCommitmentByWorkOrder(req: Request, res: Response) {
  const auth = requireAuth(req);
  const commitment = await commitmentService.getByWorkOrderId(auth.organisationId, req.params.workOrderId as string);
  res.json(commitment);
}

export async function adjustPurchaseCommitment(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = adjustPurchaseCommitmentSchema.parse(req.body);
  const commitment = await commitmentService.adjustCommitment(auth.organisationId, auth, req.params.id as string, input);
  res.json(commitment);
}

export async function consumePurchaseCommitment(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = consumePurchaseCommitmentSchema.parse(req.body);
  const commitment = await commitmentService.consumeCommitment(
    auth.organisationId,
    auth.userId,
    req.params.id as string,
    input,
  );
  res.json(commitment);
}

export async function releasePurchaseCommitment(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = releaseOrCancelPurchaseCommitmentSchema.parse(req.body);
  const commitment = await commitmentService.releaseCommitment(auth.organisationId, auth, req.params.id as string, input);
  res.json(commitment);
}

export async function cancelPurchaseCommitment(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = releaseOrCancelPurchaseCommitmentSchema.parse(req.body);
  const commitment = await commitmentService.cancelCommitment(auth.organisationId, auth, req.params.id as string, input);
  res.json(commitment);
}
