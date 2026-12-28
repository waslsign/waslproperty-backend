import type { Request, Response } from 'express';
import { UnauthorizedError } from '../../errors/AppError.js';
import { getPrismaClient } from '../../lib/prisma.js';
import { completionPolicySchema } from './completion-policies.schemas.js';
import { CompletionPoliciesService } from './completion-policies.service.js';

const service = new CompletionPoliciesService(getPrismaClient());

function requireAuth(req: Request) {
  if (!req.auth) throw new UnauthorizedError();
  return req.auth;
}

export async function getOrganisationCompletionPolicy(req: Request, res: Response) {
  const auth = requireAuth(req);
  res.json(await service.getOrganisation(auth.organisationId));
}

export async function putOrganisationCompletionPolicy(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = completionPolicySchema.parse(req.body);
  res.json(await service.putOrganisation(auth.organisationId, auth.userId, input));
}

export async function getPropertyCompletionPolicy(req: Request, res: Response) {
  const auth = requireAuth(req);
  res.json(await service.getProperty(auth.organisationId, req.params.propertyId as string));
}

export async function putPropertyCompletionPolicy(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = completionPolicySchema.parse(req.body);
  res.json(await service.putProperty(auth.organisationId, auth.userId, req.params.propertyId as string, input));
}

export async function deletePropertyCompletionPolicy(req: Request, res: Response) {
  const auth = requireAuth(req);
  await service.deleteProperty(auth.organisationId, req.params.propertyId as string);
  res.status(204).send();
}
