import type { Request, Response } from 'express';
import { AppError, ForbiddenError, GovernanceErrorCode, UnauthorizedError } from '../../errors/AppError.js';
import { getPrismaClient } from '../../lib/prisma.js';
import { AiService } from '../ai/ai.service.js';
import { InvoiceExtractionService } from './invoice-extraction.service.js';
import { applyInvoiceExtractionSchema, correctInvoiceExtractedFieldSchema } from './work-order-invoices.schemas.js';

/** M7 phase B3b — maintenance-m7-architecture-design.md §17 (invoice extraction). */
const prisma = getPrismaClient();
const extraction = new InvoiceExtractionService(prisma);

function requireAuth(req: Request) {
  if (!req.auth) throw new UnauthorizedError();
  return req.auth;
}

const id = (req: Request) => req.params.id as string;

/** Same availability rule as quote extraction (platform AI_ENABLED + the
 * organisation's aiEnabled + ai.use). Platform/organisation off → 503
 * AI_UNAVAILABLE; caller without ai.use → 403 (as quote extraction). The
 * manual invoice path never calls this. */
async function assertInvoiceExtractionAvailable(req: Request) {
  const auth = requireAuth(req);
  const availability = await new AiService(prisma).getAvailability(auth);
  if (availability.available) return;
  if (availability.reason === 'NOT_AUTHORISED') {
    throw new ForbiddenError(`Wasl AI is not available (${availability.reason})`);
  }
  throw new AppError(
    GovernanceErrorCode.AI_UNAVAILABLE,
    'AI invoice extraction is unavailable. Enter the invoice details manually.',
    503,
    { reason: availability.reason },
  );
}

export async function requestWorkOrderInvoiceExtraction(req: Request, res: Response) {
  const auth = requireAuth(req);
  res
    .status(201)
    .json(await extraction.request(auth.organisationId, auth, id(req), req.params.attachmentId as string, () => assertInvoiceExtractionAvailable(req)));
}

export async function getWorkOrderInvoiceExtraction(req: Request, res: Response) {
  const auth = requireAuth(req);
  const [result, availability] = await Promise.all([
    extraction.get(auth.organisationId, id(req), req.params.attachmentId as string),
    new AiService(prisma).getAvailability(auth),
  ]);
  res.json({ ...result, aiAvailable: availability.available, aiUnavailableReason: availability.available ? null : availability.reason });
}

export async function correctWorkOrderInvoiceExtractedField(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = correctInvoiceExtractedFieldSchema.parse(req.body);
  res.json(
    await extraction.correctField(
      auth.organisationId,
      auth,
      id(req),
      req.params.attachmentId as string,
      req.params.fieldId as string,
      input.value,
      input.reason,
    ),
  );
}

export async function acceptWorkOrderInvoiceExtractedField(req: Request, res: Response) {
  const auth = requireAuth(req);
  res.json(await extraction.acceptField(auth.organisationId, auth, id(req), req.params.attachmentId as string, req.params.fieldId as string));
}

export async function applyWorkOrderInvoiceExtraction(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = applyInvoiceExtractionSchema.parse(req.body);
  res.json(await extraction.apply(auth.organisationId, auth, id(req), req.params.invoiceId as string, input.extractionId));
}
