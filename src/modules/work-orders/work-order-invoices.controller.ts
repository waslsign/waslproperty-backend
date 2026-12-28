import type { Request, Response } from 'express';
import { UnauthorizedError } from '../../errors/AppError.js';
import { getPrismaClient } from '../../lib/prisma.js';
import {
  approveWorkOrderInvoiceSchema,
  createWorkOrderInvoiceSchema,
  linkWorkOrderInvoiceSchema,
  obligationExceptionSchema,
  reverseWorkOrderInvoiceSchema,
  updateWorkOrderInvoiceSchema,
  valuationBasisCorrectionSchema,
  workOrderInvoiceReasonSchema,
} from './work-order-invoices.schemas.js';
import { WorkOrderInvoiceService } from './work-order-invoices.service.js';

/** M7 — maintenance-m7-architecture-design.md §10, §11, §14, §15, §13.5. */
const invoices = new WorkOrderInvoiceService(getPrismaClient());

function requireAuth(req: Request) {
  if (!req.auth) throw new UnauthorizedError();
  return req.auth;
}

const id = (req: Request) => req.params.id as string;
const invoiceId = (req: Request) => req.params.invoiceId as string;

export async function listWorkOrderInvoices(req: Request, res: Response) {
  const auth = requireAuth(req);
  res.json(await invoices.list(auth.organisationId, id(req)));
}

export async function createWorkOrderInvoice(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = createWorkOrderInvoiceSchema.parse(req.body);
  res.status(201).json(await invoices.create(auth.organisationId, auth, id(req), input));
}

export async function linkWorkOrderInvoice(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = linkWorkOrderInvoiceSchema.parse(req.body);
  res.status(201).json(await invoices.link(auth.organisationId, auth, id(req), input));
}

export async function updateWorkOrderInvoice(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = updateWorkOrderInvoiceSchema.parse(req.body);
  res.json(await invoices.update(auth.organisationId, auth, id(req), invoiceId(req), input));
}

export async function unlinkWorkOrderInvoice(req: Request, res: Response) {
  const auth = requireAuth(req);
  const { reason } = workOrderInvoiceReasonSchema.parse(req.body);
  res.json(await invoices.unlink(auth.organisationId, auth, id(req), invoiceId(req), reason));
}

export async function rejectWorkOrderInvoice(req: Request, res: Response) {
  const auth = requireAuth(req);
  const { reason } = workOrderInvoiceReasonSchema.parse(req.body);
  res.json(await invoices.reject(auth.organisationId, auth, id(req), invoiceId(req), reason));
}

export async function getWorkOrderInvoiceMatch(req: Request, res: Response) {
  const auth = requireAuth(req);
  res.json(await invoices.getMatch(auth.organisationId, id(req), invoiceId(req)));
}

/** 201 on the approving call; 200 `replayed: true` when the same
 * Idempotency-Key is retried (nothing written twice). */
export async function approveWorkOrderInvoice(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = approveWorkOrderInvoiceSchema.parse(req.body ?? {});
  const idempotencyKey = req.get('idempotency-key')?.trim() || undefined;
  const result = await invoices.approve(auth.organisationId, auth, id(req), invoiceId(req), input, idempotencyKey);
  res.status(result.replayed ? 200 : 201).json(result);
}

export async function reverseWorkOrderInvoice(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = reverseWorkOrderInvoiceSchema.parse(req.body);
  res.json(await invoices.reverse(auth.organisationId, auth, id(req), invoiceId(req), input));
}

export async function rejectWorkOrderInvoiceSubmission(req: Request, res: Response) {
  const auth = requireAuth(req);
  const { reason } = workOrderInvoiceReasonSchema.parse(req.body);
  res.json(await invoices.rejectSubmission(auth.organisationId, auth, id(req), req.params.submissionId as string, reason));
}

export async function recordWorkOrderObligationException(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = obligationExceptionSchema.parse(req.body);
  res.status(201).json(await invoices.recordObligationException(auth.organisationId, auth, id(req), input));
}

export async function correctWorkOrderCommitmentValuationBasis(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = valuationBasisCorrectionSchema.parse(req.body);
  res.json(await invoices.correctValuationBasis(auth.organisationId, auth, id(req), input));
}
