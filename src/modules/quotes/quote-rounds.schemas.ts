import { z } from 'zod';
import { currencyCodeSchema } from '../../lib/currencies.js';

export const createQuoteRoundSchema = z.object({
  maintenanceRequestId: z.string().trim().min(1),
  title: z.string().trim().min(1).max(200),
  scopeDescription: z.string().trim().min(1).max(4000),
  accessInstructions: z.string().trim().max(2000).optional(),
  desiredStartAt: z.coerce.date().optional(),
  dueAt: z.coerce.date().optional(),
  currencyCode: currencyCodeSchema.optional(),
  /** Contractors to invite immediately — a round is only ever created
   * already OPEN and sent (see QuoteRound.status doc comment), so this is
   * not optional in practice; at least one contractor must be invited. */
  contractorIds: z.array(z.string().trim().min(1)).min(1, 'Invite at least one contractor'),
});
export type CreateQuoteRoundInput = z.infer<typeof createQuoteRoundSchema>;

export const inviteContractorsSchema = z.object({
  contractorIds: z.array(z.string().trim().min(1)).min(1),
});
export type InviteContractorsInput = z.infer<typeof inviteContractorsSchema>;

export const awardQuoteRoundSchema = z.object({
  quoteId: z.string().trim().min(1),
  note: z.string().trim().max(1000).optional(),
});
export type AwardQuoteRoundInput = z.infer<typeof awardQuoteRoundSchema>;

export const cancelQuoteRoundSchema = z.object({
  reason: z.string().trim().max(1000).optional(),
});
export type CancelQuoteRoundInput = z.infer<typeof cancelQuoteRoundSchema>;

/** M4 §8 — "reject all quotations and request new quotations." */
export const createFollowUpQuoteRoundSchema = z.object({
  contractorIds: z.array(z.string().trim().min(1)).min(1, 'Invite at least one contractor'),
});
export type CreateFollowUpQuoteRoundInput = z.infer<typeof createFollowUpQuoteRoundSchema>;

/** M4 §5 — the manager's own editable, pre-submission comparison
 * commentary, kept entirely separate from the original contractor
 * quotations (which this never touches). */
export const updateComparisonNotesSchema = z.object({
  comparisonNotes: z.string().trim().max(4000),
});
export type UpdateComparisonNotesInput = z.infer<typeof updateComparisonNotesSchema>;

// --- Public (token-based) contractor response ---

export const rfqPublicSubmitSchema = z.object({
  amount: z.coerce.number().positive('Enter an amount greater than zero'),
  description: z.string().trim().max(2000).optional(),
  proposedStartAt: z.coerce.date().optional(),
  estimatedDuration: z.string().trim().max(200).optional(),
  inclusions: z.string().trim().max(2000).optional(),
  exclusions: z.string().trim().max(2000).optional(),
  warrantyInfo: z.string().trim().max(1000).optional(),
});
export type RfqPublicSubmitInput = z.infer<typeof rfqPublicSubmitSchema>;

export const quoteAttachmentDocumentTypes = ['ORIGINAL_QUOTATION', 'SUPPORTING_DOCUMENT'] as const;

/** Original contractor quotation PDFs default here since that's what this
 * flow was first built for — a manager/contractor explicitly marks
 * anything else as SUPPORTING_DOCUMENT rather than it being required on
 * every call site (see rfq-public.controller.ts's own contractor-facing
 * upload, which never asks the contractor to classify their own file). */
export const presignQuoteAttachmentSchema = z.object({
  fileName: z.string().trim().min(1).max(255),
  contentType: z.enum(['application/pdf', 'image/jpeg', 'image/png', 'image/webp']),
  fileSize: z.coerce.number().positive(),
  documentType: z.enum(quoteAttachmentDocumentTypes).default('ORIGINAL_QUOTATION'),
});
export type PresignQuoteAttachmentInput = z.infer<typeof presignQuoteAttachmentSchema>;

export const registerQuoteAttachmentSchema = z.object({
  storageKey: z.string().trim().min(1),
  fileName: z.string().trim().min(1).max(255),
  contentType: z.enum(['application/pdf', 'image/jpeg', 'image/png', 'image/webp']),
  fileSize: z.coerce.number().positive(),
  documentType: z.enum(quoteAttachmentDocumentTypes).default('ORIGINAL_QUOTATION'),
});
export type RegisterQuoteAttachmentInput = z.infer<typeof registerQuoteAttachmentSchema>;

export const replaceQuoteAttachmentSchema = registerQuoteAttachmentSchema;
export type ReplaceQuoteAttachmentInput = z.infer<typeof replaceQuoteAttachmentSchema>;

export const removeQuoteAttachmentSchema = z.object({
  reason: z.string().trim().min(1).max(500).optional(),
});
export type RemoveQuoteAttachmentInput = z.infer<typeof removeQuoteAttachmentSchema>;
