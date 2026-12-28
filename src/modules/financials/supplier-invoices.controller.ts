import type { Request, Response } from 'express';
import { UnauthorizedError } from '../../errors/AppError.js';
import { getPrismaClient } from '../../lib/prisma.js';
import {
  approveSupplierInvoiceSchema,
  bulkRecordMigratedSupplierInvoicesSchema,
  createMigratedSupplierInvoiceSchema,
  createSupplierInvoiceSchema,
  listSupplierInvoicesQuerySchema,
  reverseSupplierInvoiceSchema,
} from './supplier-invoices.schemas.js';
import { SupplierInvoiceService } from './supplier-invoices.service.js';

const supplierInvoiceService = new SupplierInvoiceService(getPrismaClient());

function requireAuth(req: Request) {
  if (!req.auth) throw new UnauthorizedError();
  return req.auth;
}

export async function createSupplierInvoice(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = createSupplierInvoiceSchema.parse(req.body);
  const invoice = await supplierInvoiceService.create(auth.organisationId, auth.userId, req.params.propertyId as string, input);
  res.status(201).json(invoice);
}

export async function createMigratedSupplierInvoice(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = createMigratedSupplierInvoiceSchema.parse(req.body);
  const invoice = await supplierInvoiceService.createMigrated(
    auth.organisationId,
    auth.userId,
    req.params.propertyId as string,
    input,
  );
  res.status(201).json(invoice);
}

export async function bulkRecordMigratedSupplierInvoices(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = bulkRecordMigratedSupplierInvoicesSchema.parse(req.body);
  const items = await supplierInvoiceService.bulkRecordMigratedInvoices(
    auth.organisationId,
    auth.userId,
    req.params.propertyId as string,
    input,
  );
  res.status(201).json({ items });
}

export async function approveSupplierInvoice(req: Request, res: Response) {
  const auth = requireAuth(req);
  // M7 — optional body; a work-order-linked invoice is delegated to the
  // work order approval (same warning acknowledgement + Idempotency-Key).
  const input = approveSupplierInvoiceSchema.parse(req.body ?? {});
  const idempotencyKey = req.get('idempotency-key')?.trim() || undefined;
  const invoice = await supplierInvoiceService.approve(
    auth.organisationId,
    auth.userId,
    req.params.propertyId as string,
    req.params.invoiceId as string,
    { ...input, idempotencyKey, auth },
  );
  res.status(201).json(invoice);
}

export async function reverseSupplierInvoice(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = reverseSupplierInvoiceSchema.parse(req.body);
  const invoice = await supplierInvoiceService.reverse(
    auth.organisationId,
    auth.userId,
    req.params.propertyId as string,
    req.params.invoiceId as string,
    input,
    auth,
  );
  res.json(invoice);
}

export async function voidSupplierInvoice(req: Request, res: Response) {
  const auth = requireAuth(req);
  const invoice = await supplierInvoiceService.void(
    auth.organisationId,
    auth.userId,
    req.params.propertyId as string,
    req.params.invoiceId as string,
  );
  res.status(201).json(invoice);
}

export async function listSupplierInvoices(req: Request, res: Response) {
  const auth = requireAuth(req);
  const query = listSupplierInvoicesQuerySchema.parse(req.query);
  const items = await supplierInvoiceService.list(auth.organisationId, req.params.propertyId as string, query);
  res.json({ items });
}

export async function getSupplierInvoice(req: Request, res: Response) {
  const auth = requireAuth(req);
  const invoice = await supplierInvoiceService.get(auth.organisationId, req.params.propertyId as string, req.params.invoiceId as string);
  res.json(invoice);
}
