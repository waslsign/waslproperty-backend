import type { Request, Response } from 'express';
import { getPrismaClient } from '../../lib/prisma.js';
import {
  publicCompletionSchema,
  publicInvoiceSchema,
  publicPresignAttachmentSchema,
  publicProgressSchema,
  publicRegisterAttachmentSchema,
  submissionOtpSchema,
} from './work-order-completion.schemas.js';
import { WorkOrderSubmissionAccessService } from './work-order-submission-access.service.js';

const access = new WorkOrderSubmissionAccessService(getPrismaClient());

/** M7 (design §8.2) — the per-browser verification session travels as a
 * custom header (never a cookie or query parameter), like the committee
 * external page; the frontend keeps it in memory only. */
const SESSION_HEADER = 'x-submission-session';
const IDEMPOTENCY_HEADER = 'idempotency-key';

function header(req: Request, name: string): string | undefined {
  const value = req.headers[name];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

const token = (req: Request) => req.params.token as string;

export async function getPublicWorkOrderSubmission(req: Request, res: Response) {
  res.json(await access.getEnvelope(token(req), header(req, SESSION_HEADER)));
}

export async function requestWorkOrderSubmissionOtp(req: Request, res: Response) {
  res.status(202).json(await access.requestOtp(token(req)));
}

export async function verifyWorkOrderSubmissionOtp(req: Request, res: Response) {
  const { otp } = submissionOtpSchema.parse(req.body);
  res.json(await access.verifyOtp(token(req), otp));
}

export async function getWorkOrderSubmissionDetails(req: Request, res: Response) {
  res.json(await access.getDetails(token(req), header(req, SESSION_HEADER)));
}

export async function presignWorkOrderSubmissionAttachment(req: Request, res: Response) {
  const input = publicPresignAttachmentSchema.parse(req.body);
  res.json(await access.presignAttachment(token(req), header(req, SESSION_HEADER), input));
}

export async function registerWorkOrderSubmissionAttachment(req: Request, res: Response) {
  const input = publicRegisterAttachmentSchema.parse(req.body);
  res.status(201).json(await access.registerAttachment(token(req), header(req, SESSION_HEADER), input));
}

export async function submitWorkOrderProgress(req: Request, res: Response) {
  const input = publicProgressSchema.parse(req.body);
  const result = await access.submitProgress(token(req), header(req, SESSION_HEADER), header(req, IDEMPOTENCY_HEADER), input);
  res.status(result.replayed ? 200 : 201).json(result);
}

export async function submitWorkOrderCompletion(req: Request, res: Response) {
  const input = publicCompletionSchema.parse(req.body);
  const result = await access.submitCompletion(token(req), header(req, SESSION_HEADER), header(req, IDEMPOTENCY_HEADER), input);
  res.status(result.replayed ? 200 : 201).json(result);
}

export async function submitWorkOrderInvoice(req: Request, res: Response) {
  const input = publicInvoiceSchema.parse(req.body);
  const result = await access.submitInvoice(token(req), header(req, SESSION_HEADER), header(req, IDEMPOTENCY_HEADER), input);
  res.status(result.replayed ? 200 : 201).json(result);
}
