import type { Request, Response } from 'express';
import { UnauthorizedError } from '../../errors/AppError.js';
import { getPrismaClient } from '../../lib/prisma.js';
import { reverseAllocationSchema } from './receipts.schemas.js';
import {
  createSupplierPaymentAllocationSchema,
  listSupplierPaymentsQuerySchema,
  recordSupplierPaymentSchema,
} from './supplier-payments.schemas.js';
import { SupplierPaymentService } from './supplier-payments.service.js';

const supplierPaymentService = new SupplierPaymentService(getPrismaClient());

function requireAuth(req: Request) {
  if (!req.auth) throw new UnauthorizedError();
  return req.auth;
}

export async function recordSupplierPayment(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = recordSupplierPaymentSchema.parse(req.body);
  const payment = await supplierPaymentService.record(auth.organisationId, auth.userId, req.params.propertyId as string, input);
  res.status(201).json(payment);
}

export async function listSupplierPayments(req: Request, res: Response) {
  const auth = requireAuth(req);
  const query = listSupplierPaymentsQuerySchema.parse(req.query);
  const items = await supplierPaymentService.list(auth.organisationId, req.params.propertyId as string, query);
  res.json({ items });
}

export async function getSupplierPayment(req: Request, res: Response) {
  const auth = requireAuth(req);
  const payment = await supplierPaymentService.get(auth.organisationId, req.params.propertyId as string, req.params.paymentId as string);
  res.json(payment);
}

export async function createSupplierPaymentAllocation(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = createSupplierPaymentAllocationSchema.parse(req.body);
  const allocation = await supplierPaymentService.createAllocation(
    auth.organisationId,
    auth.userId,
    req.params.propertyId as string,
    req.params.paymentId as string,
    input,
  );
  res.status(201).json(allocation);
}

export async function reverseSupplierPaymentAllocation(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = reverseAllocationSchema.parse(req.body);
  const allocation = await supplierPaymentService.reverseAllocation(
    auth.organisationId,
    auth.userId,
    req.params.propertyId as string,
    req.params.allocationId as string,
    input.reason,
  );
  res.status(201).json(allocation);
}
