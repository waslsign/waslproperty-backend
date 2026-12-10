import { z } from 'zod';
import { dateOnlySchema } from '../../lib/dateOnly.js';

/**
 * Phase 4B — Financial Onboarding migration posting. Mirrors
 * supplier-opening-positions.schemas.ts's bulk replace-all shape — the UI
 * naturally edits the whole pre-cutover summary list in one table, same as
 * lot/supplier opening positions.
 */

const lineInputSchema = z
  .object({
    financialFundId: z.string().trim().min(1),
    lineType: z.enum(['LEVY_INCOME', 'EXPENSE']),
    /** Required when lineType is EXPENSE; must be omitted for LEVY_INCOME,
     * which resolves PostingRole.LEVY_INCOME instead of a caller-picked
     * account. */
    expenseAccountId: z.string().trim().min(1).optional(),
    amount: z.coerce.number().positive(),
    referenceNote: z.string().trim().max(1000).optional(),
  })
  .refine((line) => (line.lineType === 'EXPENSE') === (line.expenseAccountId !== undefined), {
    message: 'expenseAccountId is required for an EXPENSE line and must be omitted for a LEVY_INCOME line.',
  });

export const bulkSetMigratedPeriodSummaryLinesSchema = z.object({
  lines: z.array(lineInputSchema),
});
export type BulkSetMigratedPeriodSummaryLinesInput = z.infer<typeof bulkSetMigratedPeriodSummaryLinesSchema>;

export const generateMigratedPeriodSummaryJournalSchema = z.object({
  effectiveDate: dateOnlySchema.optional(),
});
export type GenerateMigratedPeriodSummaryJournalInput = z.infer<typeof generateMigratedPeriodSummaryJournalSchema>;
