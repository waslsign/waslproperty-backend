import type { Request, Response } from 'express';
import { UnauthorizedError } from '../../errors/AppError.js';
import { getPrismaClient } from '../../lib/prisma.js';
import { WorkOrderAttachmentsService } from './work-order-attachments.service.js';
import { WorkOrderCompletionService } from './work-order-completion.service.js';
import {
  acceptCompletionSchema,
  createSubmissionLinkSchema,
  grantRequirementExceptionSchema,
  presignWorkOrderAttachmentSchema,
  recordCompletionSchema,
  recordProgressSchema,
  registerWorkOrderAttachmentSchema,
  rejectAttachmentSchema,
  requestChangesSchema,
  revokeSubmissionLinkSchema,
} from './work-order-completion.schemas.js';
import { WorkOrderSubmissionLinksService } from './work-order-submission-links.service.js';

const prisma = getPrismaClient();
const completion = new WorkOrderCompletionService(prisma);
const attachments = new WorkOrderAttachmentsService(prisma);
const links = new WorkOrderSubmissionLinksService(prisma);

function requireAuth(req: Request) {
  if (!req.auth) throw new UnauthorizedError();
  return req.auth;
}

const id = (req: Request) => req.params.id as string;

export async function getWorkOrderCompletion(req: Request, res: Response) {
  const auth = requireAuth(req);
  res.json(await completion.getCompletion(auth.organisationId, auth, id(req)));
}

export async function recordWorkOrderProgress(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = recordProgressSchema.parse(req.body);
  res.status(201).json(await completion.recordProgress(auth.organisationId, auth, id(req), input));
}

export async function recordWorkOrderCompletionSubmission(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = recordCompletionSchema.parse(req.body);
  res.status(201).json(await completion.recordStaffCompletion(auth.organisationId, auth, id(req), input));
}

export async function requestWorkOrderCompletionChanges(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = requestChangesSchema.parse(req.body);
  res.json(await completion.requestChanges(auth.organisationId, auth, id(req), req.params.submissionId as string, input));
}

export async function acceptWorkOrderCompletion(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = acceptCompletionSchema.parse(req.body ?? {});
  res.json(await completion.accept(auth.organisationId, auth, id(req), input));
}

export async function grantWorkOrderRequirementException(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = grantRequirementExceptionSchema.parse(req.body);
  res.status(201).json(await completion.grantException(auth.organisationId, auth, id(req), input));
}

export async function presignWorkOrderAttachment(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = presignWorkOrderAttachmentSchema.parse(req.body);
  res.json(await attachments.presign(auth.organisationId, auth, id(req), input));
}

export async function registerWorkOrderAttachment(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = registerWorkOrderAttachmentSchema.parse(req.body);
  res.status(201).json(await attachments.register(auth.organisationId, auth, id(req), input));
}

export async function downloadWorkOrderAttachment(req: Request, res: Response) {
  const auth = requireAuth(req);
  res.json(await attachments.getDownloadUrl(auth.organisationId, auth, id(req), req.params.attachmentId as string));
}

export async function rejectWorkOrderAttachment(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = rejectAttachmentSchema.parse(req.body);
  res.json(await attachments.reject(auth.organisationId, auth, id(req), req.params.attachmentId as string, input.reason));
}

export async function createWorkOrderSubmissionLink(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = createSubmissionLinkSchema.parse(req.body);
  res.status(201).json(await links.create(auth.organisationId, auth, id(req), input));
}

export async function listWorkOrderSubmissionLinks(req: Request, res: Response) {
  const auth = requireAuth(req);
  res.json(await links.list(auth.organisationId, id(req)));
}

export async function revokeWorkOrderSubmissionLinks(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = revokeSubmissionLinkSchema.parse(req.body ?? {});
  res.json(await links.revoke(auth.organisationId, auth, id(req), input.linkId));
}
