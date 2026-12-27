import type { Request, Response } from 'express';
import { ForbiddenError, UnauthorizedError } from '../../errors/AppError.js';
import { getPrismaClient } from '../../lib/prisma.js';
import { CommitteeApprovalRequestService } from './committee-approval-request.service.js';
import { CommitteeCommentService } from './committee-comment.service.js';
import { CommitteeDecisionService } from './committee-decision.service.js';
import {
  addCommitteeApprovalCommentSchema,
  createCommitteeApprovalRequestSchema,
  recordCommitteeDecisionSchema,
} from './committee.schemas.js';

const requestsService = new CommitteeApprovalRequestService(getPrismaClient());
const decisionsService = new CommitteeDecisionService(getPrismaClient());
const commentsService = new CommitteeCommentService(getPrismaClient());

function requireAuth(req: Request) {
  if (!req.auth) throw new UnauthorizedError();
  return req.auth;
}

export async function createCommitteeApprovalRequest(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = createCommitteeApprovalRequestSchema.parse(req.body);
  const request = await requestsService.createRequest(
    auth.organisationId,
    auth.userId,
    req.params.id as string,
    input,
  );
  res.status(201).json(request);
}

export async function listCommitteeApprovalRequestsForMaintenanceRequest(
  req: Request,
  res: Response,
) {
  const auth = requireAuth(req);
  const requests = await requestsService.listForMaintenanceRequest(
    auth.organisationId,
    req.params.id as string,
  );
  res.json({ data: requests });
}

export async function createVariationCommitteeApprovalRequest(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = createCommitteeApprovalRequestSchema.parse(req.body);
  const request = await requestsService.createVariationRequest(
    auth.organisationId,
    auth.userId,
    req.params.id as string,
    input,
  );
  res.status(201).json(request);
}

export async function listCommitteeApprovalRequestsForVariation(req: Request, res: Response) {
  const auth = requireAuth(req);
  const requests = await requestsService.listForVariation(auth.organisationId, req.params.id as string);
  res.json({ data: requests });
}

export async function getCommitteeApprovalRequest(req: Request, res: Response) {
  const auth = requireAuth(req);
  const request = await requestsService.getById(auth.organisationId, req.params.id as string);
  res.json(request);
}

export async function getCommitteeApprovalRequestAttachment(req: Request, res: Response) {
  const auth = requireAuth(req);
  const attachment = await requestsService.getAttachment(
    auth.organisationId,
    req.params.id as string,
    req.params.attachmentId as string,
  );
  res.json(attachment);
}

export async function listMyCommitteeApprovalRequests(req: Request, res: Response) {
  const auth = requireAuth(req);
  if (!auth.propertyContactId) {
    throw new ForbiddenError('Only a resident committee member has a committee queue');
  }
  const requests = await requestsService.listForContact(
    auth.organisationId,
    auth.propertyContactId,
    req.query.history === 'true',
  );
  res.json({ data: requests });
}

export async function recordCommitteeDecision(req: Request, res: Response) {
  const auth = requireAuth(req);
  if (!auth.propertyContactId) {
    throw new ForbiddenError('Only a resident committee member may cast a committee decision');
  }
  const input = recordCommitteeDecisionSchema.parse(req.body);
  const result = await decisionsService.recordDecision(
    auth.organisationId,
    auth.propertyContactId,
    req.params.id as string,
    input,
    'PORTAL',
  );
  res.status(201).json(result);
}

export async function addCommitteeApprovalComment(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = addCommitteeApprovalCommentSchema.parse(req.body);
  const comment = await commentsService.addManagerComment(
    auth.organisationId,
    auth.userId,
    req.params.id as string,
    input.comment,
  );
  res.status(201).json(comment);
}

export async function addCommitteeApprovalCommentPortal(req: Request, res: Response) {
  const auth = requireAuth(req);
  if (!auth.propertyContactId) {
    throw new ForbiddenError('Only a resident committee member may comment here');
  }
  const input = addCommitteeApprovalCommentSchema.parse(req.body);
  const comment = await commentsService.addPortalComment(
    auth.organisationId,
    auth.propertyContactId,
    req.params.id as string,
    input.comment,
  );
  res.status(201).json(comment);
}

export async function listCommitteeApprovalComments(req: Request, res: Response) {
  const auth = requireAuth(req);
  const comments = await commentsService.list(auth.organisationId, req.params.id as string);
  res.json({ data: comments });
}
