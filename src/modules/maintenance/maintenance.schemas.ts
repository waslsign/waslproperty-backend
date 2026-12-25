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
});
export type UpdateMaintenanceRequestInput = z.infer<typeof updateMaintenanceRequestSchema>;

export const updateStatusSchema = z.object({
  status: z.nativeEnum(MaintenanceRequestStatus),
});
export type UpdateStatusInput = z.infer<typeof updateStatusSchema>;

export const maintenanceRequestQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().min(1).optional(),
  propertyId: z.string().trim().min(1).optional(),
  spaceId: z.string().trim().min(1).optional(),
  status: csvEnum(MaintenanceRequestStatus).optional(),
  priority: csvEnum(MaintenancePriority).optional(),
  category: z.nativeEnum(MaintenanceCategory).optional(),
});
export type MaintenanceRequestQuery = z.infer<typeof maintenanceRequestQuerySchema>;
