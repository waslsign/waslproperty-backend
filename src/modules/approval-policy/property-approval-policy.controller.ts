import type { Request, Response } from 'express';
import { UnauthorizedError } from '../../errors/AppError.js';
import { getPrismaClient } from '../../lib/prisma.js';
import { PropertyApprovalPolicyService } from './property-approval-policy.service.js';
import { CommitteeApprovalPolicyService } from './committee-approval-policy.service.js';
import {
  upsertCommitteeApprovalPolicySchema,
  upsertPropertyApprovalPolicySchema,
} from './property-approval-policy.schemas.js';

const propertyApprovalPolicyService = new PropertyApprovalPolicyService(getPrismaClient());
const committeeApprovalPolicyService = new CommitteeApprovalPolicyService(getPrismaClient());

function requireAuth(req: Request) {
  if (!req.auth) throw new UnauthorizedError();
  return req.auth;
}

export async function getPropertyApprovalPolicy(req: Request, res: Response) {
  const auth = requireAuth(req);
  const policy = await propertyApprovalPolicyService.getPolicy(
    auth.organisationId,
    req.params.propertyId as string,
  );
  res.json(policy);
}

export async function upsertPropertyApprovalPolicy(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = upsertPropertyApprovalPolicySchema.parse(req.body);
  const policy = await propertyApprovalPolicyService.upsertPolicy(
    auth.organisationId,
    auth.userId,
    req.params.propertyId as string,
    input,
  );
  res.json(policy);
}

export async function disablePropertyApprovalPolicy(req: Request, res: Response) {
  const auth = requireAuth(req);
  const policy = await propertyApprovalPolicyService.disable(
    auth.organisationId,
    auth.userId,
    req.params.propertyId as string,
  );
  res.json(policy);
}

export async function getCommitteeApprovalPolicy(req: Request, res: Response) {
  const auth = requireAuth(req);
  const policy = await committeeApprovalPolicyService.getPolicy(
    auth.organisationId,
    req.params.propertyId as string,
  );
  res.json(policy);
}

export async function upsertCommitteeApprovalPolicy(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = upsertCommitteeApprovalPolicySchema.parse(req.body);
  const policy = await committeeApprovalPolicyService.upsertPolicy(
    auth.organisationId,
    auth.userId,
    req.params.propertyId as string,
    input,
  );
  res.json(policy);
}
