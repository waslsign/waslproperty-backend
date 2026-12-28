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
 * path, identical in meaning to that service's existing overrideReason. */
export const issueWorkOrderSchema = z.object({
  siteContactName: z.string().trim().min(1).max(200).optional(),
  siteAccessInstructions: z.string().trim().min(1).max(2000).optional(),
  commencementDate: z.coerce.date().optional(),
  completionDate: z.coerce.date().optional(),
  conditions: z.string().trim().min(1).max(4000).optional(),
  overrideReason: z.string().trim().min(1).optional(),
});
export type IssueWorkOrderInput = z.infer<typeof issueWorkOrderSchema>;

export const cancelWorkOrderSchema = z.object({
  reason: z.string().trim().min(1).max(2000),
  /** Only meaningful for an already-ISSUED work order with an open
   * PurchaseCommitment — see WorkOrdersService.cancelWorkOrder's own doc
   * comment on why this is never auto-computed. */
  releaseCommitmentAmount: z.coerce.number().positive().optional(),
});
export type CancelWorkOrderInput = z.infer<typeof cancelWorkOrderSchema>;

export const acknowledgeWorkOrderSchema = z.object({
  /** How the contractor acknowledged, e.g. "Email reply", "Phone call". */
  method: z.string().trim().min(1).max(200),
  acknowledgedAt: z.coerce.date().optional(),
});
export type AcknowledgeWorkOrderInput = z.infer<typeof acknowledgeWorkOrderSchema>;

export const workOrderQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().min(1).optional(),
  propertyId: z.string().trim().min(1).optional(),
  status: csvEnum(WorkOrderStatus).optional(),
  priority: csvEnum(MaintenancePriority).optional(),
});
export type WorkOrderQuery = z.infer<typeof workOrderQuerySchema>;
