import { z } from 'zod';
import { dateOnlySchema } from '../../lib/dateOnly.js';

/**
 * M16.8+ — Accounts Payable Foundation (ADR-031). See
 * supplier-payments.service.ts for the accounting treatment. Allocation is
 * explicit-only — the payer names which invoice(s) a payment settles, no
 * oldest-due-first auto-allocation (unlike receipts.schemas.ts's AR-side
 * autoAllocate).
 */

const allocationInputSchema = z.object({
  supplierInvoiceId: z.string().trim().min(1),
  amount: z.coerce.number().positive(),
});

export const recordSupplierPaymentSchema = z.object({
  supplierId: z.string().trim().min(1),
  financialFundId: z.string().trim().min(1),
  amount: z.coerce.number().positive(),
  paymentDate: dateOnlySchema,
  paymentMethod: z.enum(['BANK_TRANSFER', 'CASH', 'CHEQUE', 'OTHER']),
  paymentReference: z.string().trim().max(200).optional(),
  description: z.string().trim().max(1000).optional(),
  /** Optional immediate explicit allocation, posted as separate journals in
   * the same request (never both — the payer can also call the standalone
   * allocate endpoint later for unapplied cash). */
  allocations: z.array(allocationInputSchema).optional(),
});
export type RecordSupplierPaymentInput = z.infer<typeof recordSupplierPaymentSchema>;

export const createSupplierPaymentAllocationSchema = z.object({
  supplierInvoiceId: z.string().trim().min(1),
  amount: z.coerce.number().positive(),
});
export type CreateSupplierPaymentAllocationInput = z.infer<typeof createSupplierPaymentAllocationSchema>;

export const listSupplierPaymentsQuerySchema = z.object({
  supplierId: z.string().trim().min(1).optional(),
});
export type ListSupplierPaymentsQuery = z.infer<typeof listSupplierPaymentsQuerySchema>;
