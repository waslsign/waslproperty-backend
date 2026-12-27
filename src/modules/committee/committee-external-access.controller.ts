import type { Request, Response } from 'express';
import { getPrismaClient } from '../../lib/prisma.js';
import { CommitteeExternalAccessService } from './committee-external-access.service.js';
import {
  addCommitteeApprovalCommentSchema,
  externalCommitteeOtpSchema,
  recordCommitteeDecisionSchema,
} from './committee.schemas.js';

const externalAccess = new CommitteeExternalAccessService(getPrismaClient());

export async function getPublicCommitteeApproval(req: Request, res: Response) {
  const result = await externalAccess.getPreview(req.params.token as string);
  res.json(result);
}

export async function getVerifiedCommitteeApprovalPack(req: Request, res: Response) {
  const result = await externalAccess.getVerifiedPack(req.params.token as string);
  res.json(result);
}

export async function getVerifiedCommitteeApprovalAttachment(req: Request, res: Response) {
  const result = await externalAccess.getVerifiedAttachment(
    req.params.token as string,
    req.params.attachmentId as string,
  );
  res.json(result);
}

export async function requestCommitteeOtp(req: Request, res: Response) {
  const result = await externalAccess.requestOtp(req.params.token as string);
  res.status(201).json(result);
}

export async function verifyCommitteeOtp(req: Request, res: Response) {
  const { otp } = externalCommitteeOtpSchema.parse(req.body);
  const result = await externalAccess.verifyOtp(req.params.token as string, otp);
  res.status(201).json(result);
}

export async function decideCommitteeApprovalExternal(req: Request, res: Response) {
  const { otp } = externalCommitteeOtpSchema.parse(req.body);
  const input = recordCommitteeDecisionSchema.parse(req.body);
  const result = await externalAccess.decide(req.params.token as string, otp, input);
  res.status(201).json(result);
}

export async function addCommitteeApprovalCommentExternal(req: Request, res: Response) {
  const input = addCommitteeApprovalCommentSchema.parse(req.body);
  const comment = await externalAccess.addComment(req.params.token as string, input.comment);
  res.status(201).json(comment);
}
