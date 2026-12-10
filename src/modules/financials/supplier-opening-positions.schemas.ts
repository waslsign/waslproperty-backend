import { z } from 'zod';
import { dateOnlySchema } from '../../lib/dateOnly.js';

/**
 * M16.8+ — Accounts Payable Foundation (ADR-031). Mirrors
 * financials.schemas.ts's bulkSetLotOpeningPositionsSchema shape — the UI
 * naturally edits the whole lump-balance list in one table, same as lot
 * opening positions. Represents ONLY an aggregate balance with no
 * invoice-level detail — a scheme with known invoice-level detail uses
 * POST .../invoices/migrated instead (see supplier-invoices.schemas.ts).
 */

const positionInputSchema = z.object({
  /** Null only for a lump balance with no per-supplier breakdown at all. */
  supplierId: z.string().trim().min(1).nullable().optional(),
  expenseAccountId: z.string().trim().min(1),
  financialFundId: z.string().trim().min(1),
  amount: z.coerce.number().positive(),
  asOfDate: dateOnlySchema,
  /** Required — a lump balance has no invoice detail to fall back on, so
   * it must always say what it represents. */
  referenceNote: z.string().trim().min(1).max(1000),
});

export const bulkSetSupplierOpeningPositionsSchema = z.object({
  positions: z.array(positionInputSchema),
});
export type BulkSetSupplierOpeningPositionsInput = z.infer<typeof bulkSetSupplierOpeningPositionsSchema>;

export const generateSupplierOpeningJournalSchema = z.object({
  effectiveDate: dateOnlySchema.optional(),
});
export type GenerateSupplierOpeningJournalInput = z.infer<typeof generateSupplierOpeningJournalSchema>;
