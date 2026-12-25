import { z } from 'zod';

const decimalString = z
  .string()
  .trim()
  .regex(/^-?\d+(\.\d{1,2})?$/, 'Must be a plain decimal amount with at most 2 decimal places');

export const createPurchaseCommitmentSchema = z.object({
  workOrderId: z.string().trim().min(1),
  financialBudgetLineId: z.string().trim().min(1).optional(),
  financialFundId: z.string().trim().min(1).optional(),
  amount: decimalString,
  overrideReason: z.string().trim().min(1).max(500).optional(),
});
export type CreatePurchaseCommitmentInput = z.infer<typeof createPurchaseCommitmentSchema>;

export const adjustPurchaseCommitmentSchema = z.object({
  deltaAmount: decimalString,
  reason: z.string().trim().min(1).max(500),
  overrideReason: z.string().trim().min(1).max(500).optional(),
});
export type AdjustPurchaseCommitmentInput = z.infer<typeof adjustPurchaseCommitmentSchema>;

export const releaseOrCancelPurchaseCommitmentSchema = z.object({
  amount: decimalString.optional(),
  reason: z.string().trim().min(1).max(500),
});
export type ReleaseOrCancelPurchaseCommitmentInput = z.infer<typeof releaseOrCancelPurchaseCommitmentSchema>;

export const consumePurchaseCommitmentSchema = z.object({
  amount: decimalString,
  sourceType: z.string().trim().min(1).optional(),
  sourceId: z.string().trim().min(1).optional(),
  sourceEventVersion: z.coerce.number().int().min(1).optional(),
});
export type ConsumePurchaseCommitmentInput = z.infer<typeof consumePurchaseCommitmentSchema>;
