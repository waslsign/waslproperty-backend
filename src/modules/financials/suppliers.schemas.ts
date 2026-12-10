import { z } from 'zod';

/**
 * M16.8+ — Accounts Payable Foundation (ADR-031). Bank fields are optional,
 * but if any one of institution/accountName/raw identifier is supplied, all
 * three must be — a half-recorded bank detail is never useful and is
 * rejected rather than silently stored partial.
 */

const bankDetailSchema = z.object({
  bankInstitutionName: z.string().trim().min(1).max(200),
  bankAccountName: z.string().trim().min(1).max(200),
  /** The raw account identifier — masked via maskAccountIdentifier before
   * persisting (see suppliers.service.ts); never stored or echoed back
   * verbatim. */
  bankAccountIdentifier: z.string().trim().min(1).max(100),
});

export const createSupplierSchema = z.object({
  name: z.string().trim().min(1).max(200),
  legalIdentityType: z.string().trim().max(50).optional(),
  legalIdentityValue: z.string().trim().max(50).optional(),
  defaultExpenseAccountId: z.string().trim().min(1).optional(),
  bankDetails: bankDetailSchema.optional(),
});
export type CreateSupplierInput = z.infer<typeof createSupplierSchema>;

export const updateSupplierSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  legalIdentityType: z.string().trim().max(50).nullable().optional(),
  legalIdentityValue: z.string().trim().max(50).nullable().optional(),
  defaultExpenseAccountId: z.string().trim().min(1).nullable().optional(),
  bankDetails: bankDetailSchema.nullable().optional(),
  status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
});
export type UpdateSupplierInput = z.infer<typeof updateSupplierSchema>;

export const listSuppliersQuerySchema = z.object({
  status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
});
export type ListSuppliersQuery = z.infer<typeof listSuppliersQuerySchema>;
