import { z } from 'zod';
import { dateOnlySchema } from '../../lib/dateOnly.js';

/**
 * M16.8+ — Accounts Payable Foundation (ADR-031). See
 * supplier-invoices.service.ts for the accounting treatment these schemas
 * feed into.
 */

export const createSupplierInvoiceSchema = z.object({
  supplierId: z.string().trim().min(1),
  financialFundId: z.string().trim().min(1),
  expenseAccountId: z.string().trim().min(1),
  invoiceNumber: z.string().trim().min(1).max(100),
  invoiceDate: dateOnlySchema,
  dueDate: dateOnlySchema,
  amount: z.coerce.number().positive(),
  gstAmount: z.coerce.number().min(0).default(0),
  description: z.string().trim().max(1000).optional(),
});
export type CreateSupplierInvoiceInput = z.infer<typeof createSupplierInvoiceSchema>;

/** Same shape as create — `invoiceNumber` stays required (ADR-031: a
 * migrated invoice with no known number is never fabricated here, it goes
 * into the aggregate SupplierOpeningPosition instead). */
export const createMigratedSupplierInvoiceSchema = createSupplierInvoiceSchema;
export type CreateMigratedSupplierInvoiceInput = z.infer<typeof createMigratedSupplierInvoiceSchema>;

export const listSupplierInvoicesQuerySchema = z.object({
  supplierId: z.string().trim().min(1).optional(),
  status: z.enum(['DRAFT', 'APPROVED', 'PART_PAID', 'PAID', 'VOID']).optional(),
});
export type ListSupplierInvoicesQuery = z.infer<typeof listSupplierInvoicesQuerySchema>;
