import type { Request, Response } from 'express';
import { getPrismaClient } from '../../lib/prisma.js';
import { QuoteRoundsService } from './quote-rounds.service.js';
import {
  presignQuoteAttachmentSchema,
  registerQuoteAttachmentSchema,
  rfqPublicSubmitSchema,
} from './quote-rounds.schemas.js';
import { QuoteClarificationService } from './quote-clarification.service.js';
import { createQuoteClarificationMessageSchema } from './quote-clarification.schemas.js';

const quoteRoundsService = new QuoteRoundsService(getPrismaClient());
const quoteClarificationService = new QuoteClarificationService(getPrismaClient());

export async function getRfqInvitation(req: Request, res: Response) {
  const result = await quoteRoundsService.getPublicInvitation(req.params.token as string);
  res.json(result);
}

export async function submitRfqResponse(req: Request, res: Response) {
  const input = rfqPublicSubmitSchema.parse(req.body);
  const result = await quoteRoundsService.publicSubmit(req.params.token as string, input);
  res.json(result);
}

export async function declineRfqResponse(req: Request, res: Response) {
  const result = await quoteRoundsService.publicDecline(req.params.token as string);
  res.json(result);
}

export async function presignRfqAttachment(req: Request, res: Response) {
  const input = presignQuoteAttachmentSchema.parse(req.body);
  const result = await quoteRoundsService.presignPublicAttachment(
    req.params.token as string,
    input,
  );
  res.json(result);
}

export async function registerRfqAttachment(req: Request, res: Response) {
  const input = registerQuoteAttachmentSchema.parse(req.body);
  const result = await quoteRoundsService.registerPublicAttachment(req.params.token as string, input);
  res.status(201).json(result);
}

export async function listRfqClarifications(req: Request, res: Response) {
  const messages = await quoteClarificationService.listPublic(req.params.token as string);
  // M8 rehearsal fix D-03 — the codebase's { items } list envelope (the
  // screens read `items`; a bare array rendered every thread empty).
  res.json({ items: messages });
}

export async function replyToRfqClarification(req: Request, res: Response) {
  const input = createQuoteClarificationMessageSchema.parse(req.body);
  const message = await quoteClarificationService.reply(req.params.token as string, input.body);
  res.status(201).json(message);
}
