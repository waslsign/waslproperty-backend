import { z } from 'zod';

/** One manager action creates both the versioned submission pack and the
 * approval request against it — see the M3 architecture design doc §11.3
 * ("never two separate prepare-then-submit calls"). Re-calling this on a
 * maintenance request that already has a PENDING request is how a material
 * change is resubmitted: the existing request is superseded and a fresh
 * pack/request pair is created (CommitteeApprovalRequestService.
 * createRequest) — there is deliberately no separate "supersede" endpoint. */
export const createCommitteeApprovalRequestSchema = z.object({
  scopeDescription: z.string().trim().min(1, 'Describe the scope of work for the committee'),
  managerNotes: z.string().trim().max(4000).nullable().optional(),
  // M5 final-acceptance §2 — explicit manager choice on whether the AI
  // comparison must be attached to this submission. 'AUTO' (default)
  // preserves the original best-effort behaviour (attach if cleanly
  // available, otherwise proceed without one — never blocks submission).
  // 'REQUIRED' means the manager has explicitly chosen to include it: a
  // stale/draft/missing comparison must then block submission with an
  // actionable error rather than being silently dropped. 'EXCLUDED' means
  // the manager has explicitly chosen to proceed without it, even if one
  // exists — the existing DRAFT/STALE comparison is left untouched
  // (never finalised) rather than attached.
  comparisonInclusion: z.enum(['AUTO', 'REQUIRED', 'EXCLUDED']).optional(),
});
export type CreateCommitteeApprovalRequestInput = z.infer<
  typeof createCommitteeApprovalRequestSchema
>;

// M3 chokepoint #3 — APPROVE_VARIATION/REJECT_VARIATION are the
// variation-subject counterparts of APPROVE_QUOTE/REJECT_JOB. Which pair
// is actually valid for a given request is enforced in
// committee-decision.service.ts against that request's own submission
// pack subject (quote vs variation) — this schema only validates shape.
export const recordCommitteeDecisionSchema = z
  .object({
    decisionType: z.enum([
      'APPROVE_QUOTE',
      'REJECT_ALL_QUOTES',
      'REJECT_JOB',
      'APPROVE_VARIATION',
      'REJECT_VARIATION',
      'ABSTAIN',
    ]),
    approvedQuoteId: z.string().min(1).optional(),
    approvedVariationId: z.string().min(1).optional(),
    rejectionReason: z.string().trim().min(1).max(2000).optional(),
    comment: z.string().trim().max(2000).nullable().optional(),
    conflictOfInterest: z.boolean().default(false),
  })
  .refine((v) => v.decisionType !== 'APPROVE_QUOTE' || !!v.approvedQuoteId, {
    message: 'approvedQuoteId is required to approve a quote',
    path: ['approvedQuoteId'],
  })
  .refine((v) => v.decisionType !== 'APPROVE_VARIATION' || !!v.approvedVariationId, {
    message: 'approvedVariationId is required to approve a variation',
    path: ['approvedVariationId'],
  })
  .refine((v) => v.decisionType !== 'REJECT_JOB' || !!v.rejectionReason, {
    message: 'rejectionReason is required to reject the job',
    path: ['rejectionReason'],
  })
  .refine((v) => v.decisionType !== 'REJECT_VARIATION' || !!v.rejectionReason, {
    message: 'rejectionReason is required to reject a variation',
    path: ['rejectionReason'],
  });
export type RecordCommitteeDecisionInput = z.infer<typeof recordCommitteeDecisionSchema>;

// M3 §11.5 — the external route's body is the same decision shape plus the
// one-time code; validated as two separate schemas against the same body
// (rather than merging the refine chain) so recordCommitteeDecisionSchema
// stays the single source of truth for decision-shape validation shared
// with the authenticated portal route.
export const externalCommitteeOtpSchema = z.object({
  otp: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit verification code'),
});
export type ExternalCommitteeOtpInput = z.infer<typeof externalCommitteeOtpSchema>;

export const addCommitteeApprovalCommentSchema = z.object({
  comment: z.string().trim().min(1, 'Enter a comment').max(2000),
});
export type AddCommitteeApprovalCommentInput = z.infer<typeof addCommitteeApprovalCommentSchema>;
