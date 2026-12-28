import type { Request, Response } from 'express';
import { z } from 'zod';
import { UnauthorizedError } from '../../errors/AppError.js';
import { getPrismaClient } from '../../lib/prisma.js';
import { MaintenanceCompletionFeedbackService } from './completion-feedback.service.js';

const service = new MaintenanceCompletionFeedbackService(getPrismaClient());

export const completionFeedbackSchema = z
  .object({
    rating: z.number().int().min(1).max(5),
    comment: z.string().trim().min(1).max(2000).optional(),
  })
  .strict();

/** M7 (design §18.5) — reporter only; 404 for anyone else. */
export async function submitMaintenanceCompletionFeedback(req: Request, res: Response) {
  if (!req.auth) throw new UnauthorizedError();
  const input = completionFeedbackSchema.parse(req.body);
  res.status(201).json(await service.submit(req.auth.organisationId, req.auth, req.params.id as string, input));
}
