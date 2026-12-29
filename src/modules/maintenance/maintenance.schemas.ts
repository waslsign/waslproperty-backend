import { MaintenanceCategory, MaintenancePriority, MaintenanceRequestStatus } from '@prisma/client';
import { z } from 'zod';
import { csvEnum } from '../../lib/zod-helpers.js';

export const createMaintenanceRequestSchema = z.object({
  propertyId: z.string().trim().min(1),
  spaceId: z.string().trim().min(1).optional(),
  title: z.string().trim().min(1).max(160),
  description: z.string().trim().min(1).max(4000),
  category: z.nativeEnum(MaintenanceCategory),
  priority: z.nativeEnum(MaintenancePriority),
  // Staff-only fields (silently ignored for a resident caller — see
  // MaintenanceService.create): internal job creation, M1.
  assignedToUserId: z.string().trim().min(1).optional(),
  /// Set when a staff member is logging the job on behalf of an owner,
  /// tenant, or external party rather than reporting it themselves.
  reportedOnBehalfOfName: z.string().trim().min(1).max(160).optional(),
  reportedOnBehalfOfContact: z.string().trim().min(1).max(160).optional(),
});
export type CreateMaintenanceRequestInput = z.infer<typeof createMaintenanceRequestSchema>;

export const assignMaintenanceRequestSchema = z.object({
  assignedToUserId: z.string().trim().min(1).nullable(),
});
export type AssignMaintenanceRequestInput = z.infer<typeof assignMaintenanceRequestSchema>;

// M2 (maintenance-financial integration) — see MaintenanceService.
// allocateFinancials: every field nullable so a manager can clear an
// allocation (e.g. after picking the wrong fund) by sending null, same
// convention as assignMaintenanceRequestSchema's own nullable
// assignedToUserId.
export const allocateMaintenanceRequestFinancialsSchema = z.object({
  financialFundId: z.string().trim().min(1).nullable().optional(),
  expenseAccountId: z.string().trim().min(1).nullable().optional(),
  financialBudgetLineId: z.string().trim().min(1).nullable().optional(),
  estimatedExpenditure: z
    .string()
    .trim()
    .regex(/^\d+(\.\d{1,2})?$/, 'Must be a plain non-negative decimal amount with at most 2 decimal places')
    .nullable()
    .optional(),
});
export type AllocateMaintenanceRequestFinancialsInput = z.infer<
  typeof allocateMaintenanceRequestFinancialsSchema
>;

export const updateMaintenanceRequestSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  description: z.string().trim().min(1).max(4000).optional(),
  category: z.nativeEnum(MaintenanceCategory).optional(),
  priority: z.nativeEnum(MaintenancePriority).optional(),
  /** M6 final remediation (design doc §20.1) — staff-entered site contact /
   * access instructions for contractor attendance on this job (first
   * prefill source for the formal work order). Null clears. Staff-only:
   * this endpoint requires maintenance.manage; never alarm codes, key-safe
   * codes or passwords. */
  siteContactName: z.string().trim().max(200).nullable().optional(),
  siteAccessInstructions: z.string().trim().max(2000).nullable().optional(),
});
export type UpdateMaintenanceRequestInput = z.infer<typeof updateMaintenanceRequestSchema>;

// M4 — REJECTED is deliberately excluded here: it always requires a
// reason (client's own instruction — "require a rejection reason") and
// has its own guard against an already-committed work order (see
// MaintenanceService.reject's own doc comment), so it only goes through
// the dedicated reject endpoint below, never this generic status patch.
export const updateStatusSchema = z.object({
  status: z.nativeEnum(MaintenanceRequestStatus).refine((status) => status !== 'REJECTED', {
    message: 'Use the dedicated reject action instead, which requires a reason',
  }),
});
export type UpdateStatusInput = z.infer<typeof updateStatusSchema>;

export const rejectMaintenanceRequestSchema = z.object({
  reason: z.string().trim().min(1).max(1000),
});
export type RejectMaintenanceRequestInput = z.infer<typeof rejectMaintenanceRequestSchema>;

// z.coerce.boolean() would read "false" as true — parse the string itself
// (same helper shape as notifications.schemas.ts's booleanQueryParam).
const booleanQueryParam = z
  .enum(['true', 'false'])
  .optional()
  .transform((value) => value === 'true');

export const maintenanceRequestQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().min(1).optional(),
  propertyId: z.string().trim().min(1).optional(),
  spaceId: z.string().trim().min(1).optional(),
  status: csvEnum(MaintenanceRequestStatus).optional(),
  priority: csvEnum(MaintenancePriority).optional(),
  category: z.nativeEnum(MaintenanceCategory).optional(),
  /** M8 rehearsal fix D-04 — the resident "My Requests" view: only requests
   * the caller personally reported, whatever else their role lets them see
   * (a lot owner's maintenance.view oversight never widens it). */
  mine: booleanQueryParam,
});
export type MaintenanceRequestQuery = z.infer<typeof maintenanceRequestQuerySchema>;
