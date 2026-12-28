import type { Request, Response } from 'express';
import { UnauthorizedError } from '../../errors/AppError.js';
import { getPrismaClient } from '../../lib/prisma.js';
import { declareGstRegistrationSchema } from './gst-registration.schemas.js';
import { GstRegistrationService } from './gst-registration.service.js';

const gstRegistrationService = new GstRegistrationService(getPrismaClient());

function requireAuth(req: Request) {
  if (!req.auth) throw new UnauthorizedError();
  return req.auth;
}

/** M7 (ADR-035, design §13.1) — financials.view. */
export async function getGstRegistration(req: Request, res: Response) {
  const auth = requireAuth(req);
  res.json(await gstRegistrationService.get(auth.organisationId, req.params.propertyId as string));
}

/** M7 (ADR-035, design §13.1) — financials.approve. */
export async function declareGstRegistration(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = declareGstRegistrationSchema.parse(req.body);
  const view = await gstRegistrationService.declare(auth.organisationId, auth.userId, req.params.propertyId as string, input);
  res.status(201).json(view);
}
