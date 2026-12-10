import type { Request, Response } from 'express';
import { UnauthorizedError } from '../../errors/AppError.js';
import { getPrismaClient } from '../../lib/prisma.js';
import { createSupplierSchema, listSuppliersQuerySchema, updateSupplierSchema } from './suppliers.schemas.js';
import { SuppliersService } from './suppliers.service.js';

const suppliersService = new SuppliersService(getPrismaClient());

function requireAuth(req: Request) {
  if (!req.auth) throw new UnauthorizedError();
  return req.auth;
}

export async function createSupplier(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = createSupplierSchema.parse(req.body);
  const supplier = await suppliersService.create(auth.organisationId, auth.userId, req.params.propertyId as string, input);
  res.status(201).json(supplier);
}

export async function listSuppliers(req: Request, res: Response) {
  const auth = requireAuth(req);
  const query = listSuppliersQuerySchema.parse(req.query);
  const items = await suppliersService.list(auth.organisationId, req.params.propertyId as string, query);
  res.json({ items });
}

export async function getSupplier(req: Request, res: Response) {
  const auth = requireAuth(req);
  const supplier = await suppliersService.get(auth.organisationId, req.params.propertyId as string, req.params.supplierId as string);
  res.json(supplier);
}

export async function updateSupplier(req: Request, res: Response) {
  const auth = requireAuth(req);
  const input = updateSupplierSchema.parse(req.body);
  const supplier = await suppliersService.update(
    auth.organisationId,
    auth.userId,
    req.params.propertyId as string,
    req.params.supplierId as string,
    input,
  );
  res.json(supplier);
}
