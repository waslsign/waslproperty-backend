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

/** Phase 4B — the "many invoices, one lump GL entry" migration path (see
 * SupplierInvoiceService.bulkRecordMigratedInvoices's own doc comment).
 * Same per-invoice shape as createMigratedSupplierInvoiceSchema — this
 * endpoint differs only in how many it accepts and that none of them post
 * their own GL journal. */
export const bulkRecordMigratedSupplierInvoicesSchema = z.object({
  invoices: z.array(createMigratedSupplierInvoiceSchema).min(1),
});
export type BulkRecordMigratedSupplierInvoicesInput = z.infer<typeof bulkRecordMigratedSupplierInvoicesSchema>;

export const listSupplierInvoicesQuerySchema = z.object({
  supplierId: z.string().trim().min(1).optional(),
  status: z.enum(['DRAFT', 'APPROVED', 'PART_PAID', 'PAID', 'VOID', 'REVERSED']).optional(),
});
export type ListSupplierInvoicesQuery = z.infer<typeof listSupplierInvoicesQuerySchema>;

/** M7 (design §11 "Generic route") — optional; required in effect only when
 * the invoice is work-order-linked and its matching raises warnings. */
export const approveSupplierInvoiceSchema = z
  .object({
    acknowledgedWarningCodes: z.array(z.string().trim().min(1).max(100)).max(50).default([]),
    acknowledgementNote: z.string().trim().min(1).max(2000).optional(),
  })
  .strict();
export type ApproveSupplierInvoiceInput = z.infer<typeof approveSupplierInvoiceSchema>;

/** M7 (ADR-036 §4, design §14) — reversal ("Reverse / credit in full"). */
export const reverseSupplierInvoiceSchema = z
  .object({
    reason: z.string().trim().min(1).max(1000),
    effectiveDate: dateOnlySchema.optional(),
  })
  .strict();
export type ReverseSupplierInvoiceInput = z.infer<typeof reverseSupplierInvoiceSchema>;
