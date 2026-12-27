import { WorkflowMode } from '@prisma/client';
import { z } from 'zod';
import { currencyCodeSchema } from '../../lib/currencies.js';

export const createQuoteSchema = z.object({
  workOrderId: z.string().trim().min(1),
  contractorId: z.string().trim().min(1),
  amount: z.coerce.number().positive(),
  /** Optional — when omitted, QuotesService.create falls back to the
   * organisation's own currencyCode. Kept overridable since a contractor
   * may genuinely quote in a different currency than the org default. */
  currencyCode: currencyCodeSchema.optional(),
  description: z.string().trim().min(1).max(2000).optional(),
});
export type CreateQuoteInput = z.infer<typeof createQuoteSchema>;

/** Used both by staff entering a quote on a contractor's behalf and by a
 * contractor submitting through their own secure RFQ link — the same
 * commercial content either way. Free text throughout for the proposal
 * fields (see ContractorQuote's own schema comment for why). */
export const submitQuoteSchema = z
  .object({
    amount: z.coerce.number().positive().optional(),
    description: z.string().trim().min(1).max(2000).optional(),
    proposedStartAt: z.coerce.date().optional(),
    estimatedDuration: z.string().trim().max(200).optional(),
    inclusions: z.string().trim().max(2000).optional(),
    exclusions: z.string().trim().max(2000).optional(),
    warrantyInfo: z.string().trim().max(1000).optional(),
    // M4 — manual quotation capture breakout/reference/date/notes fields.
    // See ContractorQuote.amountExclGst's own schema doc comment: amount
    // keeps its existing meaning as the total; these are purely additive.
    amountExclGst: z.coerce.number().nonnegative().optional(),
    gstAmount: z.coerce.number().nonnegative().optional(),
    quotationReference: z.string().trim().min(1).max(120).optional(),
    quotationDate: z.coerce.date().optional(),
    validUntil: z.coerce.date().optional(),
    managerNotes: z.string().trim().min(1).max(2000).optional(),
  })
  .refine(
    (input) => {
      if (input.amountExclGst == null || input.gstAmount == null || input.amount == null) return true;
      // Exact-equality data-entry check, never a tolerance band — see
      // ADR-018's own documented caution against tolerance-band bugs in
      // financial reconciliation.
      return Math.round((input.amountExclGst + input.gstAmount) * 100) === Math.round(input.amount * 100);
    },
    { message: 'Amount excluding GST plus GST amount must equal the total amount', path: ['gstAmount'] },
  );
export type SubmitQuoteInput = z.infer<typeof submitQuoteSchema>;

/** A revision is a brand-new commercial offer, not a patch — amount is
 * mandatory (unlike submitQuoteSchema, where a Direct Work quote may
 * already have one from creation). See QuotesService.reviseQuote. */
export const reviseQuoteSchema = z
  .object({
    amount: z.coerce.number().positive(),
    description: z.string().trim().min(1).max(2000).optional(),
    proposedStartAt: z.coerce.date().optional(),
    estimatedDuration: z.string().trim().max(200).optional(),
    inclusions: z.string().trim().max(2000).optional(),
    exclusions: z.string().trim().max(2000).optional(),
    warrantyInfo: z.string().trim().max(1000).optional(),
    amountExclGst: z.coerce.number().nonnegative().optional(),
    gstAmount: z.coerce.number().nonnegative().optional(),
    quotationReference: z.string().trim().min(1).max(120).optional(),
    quotationDate: z.coerce.date().optional(),
    validUntil: z.coerce.date().optional(),
    managerNotes: z.string().trim().min(1).max(2000).optional(),
  })
  .refine(
    (input) => {
      if (input.amountExclGst == null || input.gstAmount == null) return true;
      return Math.round((input.amountExclGst + input.gstAmount) * 100) === Math.round(input.amount * 100);
    },
    { message: 'Amount excluding GST plus GST amount must equal the total amount', path: ['gstAmount'] },
  );
export type ReviseQuoteInput = z.infer<typeof reviseQuoteSchema>;

// NONE is settable too — a manager confirming that a quote genuinely needs
// no approval or signature (only ever allowed when the organisation's
// Approval & Acceptance policy doesn't require more — see
// QuotesService.setWorkflowMode's meetsOrExceedsRequirement check).
const settableWorkflowModes = [
  WorkflowMode.NONE,
  WorkflowMode.APPROVAL_ONLY,
  WorkflowMode.SIGNATURE_ONLY,
  WorkflowMode.APPROVAL_THEN_SIGNATURE,
] as const;

export const setWorkflowModeSchema = z.object({
  workflowMode: z.enum(settableWorkflowModes),
});
export type SetWorkflowModeInput = z.infer<typeof setWorkflowModeSchema>;

export const rejectQuoteSchema = z.object({
  reason: z.string().trim().min(1).max(1000).optional(),
});
export type RejectQuoteInput = z.infer<typeof rejectQuoteSchema>;
