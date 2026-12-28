import { MaintenancePriority, WorkOrderStatus } from '@prisma/client';
import { z } from 'zod';
import { csvEnum } from '../../lib/zod-helpers.js';

export const createWorkOrderSchema = z.object({
  maintenanceRequestId: z.string().trim().min(1),
  title: z.string().trim().min(1).max(160),
  description: z.string().trim().min(1).max(4000),
  priority: z.nativeEnum(MaintenancePriority),
});
export type CreateWorkOrderInput = z.infer<typeof createWorkOrderSchema>;

export const updateStatusSchema = z.object({
  status: z.nativeEnum(WorkOrderStatus),
  scheduledAt: z.coerce.date().optional(),
});
export type UpdateWorkOrderStatusInput = z.infer<typeof updateStatusSchema>;

export const assignContractorSchema = z.object({
  contractorId: z.string().trim().min(1),
});
export type AssignContractorInput = z.infer<typeof assignContractorSchema>;

export const updateCostSchema = z.object({
  estimatedCost: z.coerce.number().nonnegative().optional(),
  actualCost: z.coerce.number().nonnegative().optional(),
});
export type UpdateCostInput = z.infer<typeof updateCostSchema>;

/** M6 — every field here is purely document content (see
 * WorkOrderIssuanceDocument.snapshot's own doc comment); none of it feeds
 * any approval/budget decision. overrideReason is the one exception —
 * it's forwarded to PurchaseCommitmentService's own over-budget override
 * path, identical in meaning to that service's existing overrideReason.
 *
 * M6 final remediation (design doc §20.1): siteContactName /
 * siteAccessInstructions are printed EXACTLY as submitted (the server no
 * longer fills in anything the manager did not confirm — the preview's
 * siteDetails block is only a suggestion), and siteDetailsConfirmed must
 * be literally true. */
export const issueWorkOrderSchema = z.object({
  siteContactName: z.string().trim().min(1).max(200).optional(),
  siteAccessInstructions: z.string().trim().min(1).max(2000).optional(),
  /** Must be true — enforced by WorkOrdersService.issueWorkOrder (422
   * SITE_DETAILS_CONFIRMATION_REQUIRED) rather than the schema, so the
   * refusal carries its own machine-readable error.code. */
  siteDetailsConfirmed: z.boolean().optional(),
  commencementDate: z.coerce.date().optional(),
  completionDate: z.coerce.date().optional(),
  conditions: z.string().trim().min(1).max(4000).optional(),
  overrideReason: z.string().trim().min(1).optional(),
});
export type IssueWorkOrderInput = z.infer<typeof issueWorkOrderSchema>;

/** A non-negative money amount with at most 2 decimal places, as a string
 * (a JSON number is accepted and stringified first). */
const nonNegativeMoney = z.preprocess(
  (value) => (typeof value === 'number' ? String(value) : value),
  z
    .string()
    .trim()
    .regex(/^\d+(\.\d{1,2})?$/, 'Must be a non-negative amount with at most 2 decimal places'),
);

/** M6 final remediation (design doc §20.7) — the explicit assessment of
 * remaining contractual obligations. Retained = the sum of the four
 * amounts; the release (outstanding − retained) is always computed by the
 * server, never supplied. A "no obligations" cancellation is an explicit
 * all-zero assessment. */
export const obligationAssessmentSchema = z.object({
  workPerformedAmount: nonNegativeMoney,
  workPerformedNotes: z.string().trim().min(1).max(1000).optional(),
  cancellationChargesAmount: nonNegativeMoney,
  cancellationChargesNotes: z.string().trim().min(1).max(1000).optional(),
  materialsAmount: nonNegativeMoney,
  materialsNotes: z.string().trim().min(1).max(1000).optional(),
  otherObligationsAmount: nonNegativeMoney,
  /** Required when otherObligationsAmount > 0. */
  otherObligationsDescription: z.string().trim().min(1).max(1000).optional(),
  assessmentNotes: z.string().trim().min(1).max(2000).optional(),
  /** Optional optimistic check: the release the manager saw before
   * confirming. A mismatch with the server's figure is a 409. */
  expectedReleaseAmount: nonNegativeMoney.optional(),
});
export type ObligationAssessmentInput = z.infer<typeof obligationAssessmentSchema>;

/** Strict: the removed M6 field releaseCommitmentAmount is rejected (422)
 * rather than silently ignored. */
export const cancelWorkOrderSchema = z
  .object({
    reason: z.string().trim().min(1).max(2000),
    /** Required exactly when the work order has an OPEN purchase
     * commitment with an outstanding amount above zero; rejected
     * otherwise. See WorkOrdersService.cancelWorkOrder. */
    obligationAssessment: obligationAssessmentSchema.optional(),
  })
  .strict();
export type CancelWorkOrderInput = z.infer<typeof cancelWorkOrderSchema>;

export const acknowledgeWorkOrderSchema = z.object({
  /** How the contractor acknowledged, e.g. "Email reply", "Phone call". */
  method: z.string().trim().min(1).max(200),
  acknowledgedAt: z.coerce.date().optional(),
});
export type AcknowledgeWorkOrderInput = z.infer<typeof acknowledgeWorkOrderSchema>;

/** M6 final remediation (design doc §20.8) — staff revocation of contractor
 * document links: one by id, or every active link of the work order. */
export const revokeDocumentAccessSchema = z
  .object({
    tokenId: z.string().trim().min(1).optional(),
  })
  .strict();
export type RevokeDocumentAccessInput = z.infer<typeof revokeDocumentAccessSchema>;

export const workOrderQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().min(1).optional(),
  propertyId: z.string().trim().min(1).optional(),
  status: csvEnum(WorkOrderStatus).optional(),
  priority: csvEnum(MaintenancePriority).optional(),
});
export type WorkOrderQuery = z.infer<typeof workOrderQuerySchema>;
