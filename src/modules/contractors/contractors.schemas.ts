import { ContractorStatus, MaintenanceCategory } from '@prisma/client';
import { z } from 'zod';

export const createContractorSchema = z.object({
  name: z.string().trim().min(1).max(160),
  companyName: z.string().trim().min(1).max(160).optional(),
  email: z.string().trim().email(),
  phone: z.string().trim().min(1).max(40).optional(),
  tradeTypes: z.array(z.string().trim().min(1).max(60)).default([]),
  tradeCategories: z.array(z.nativeEnum(MaintenanceCategory)).default([]),
  businessNumber: z.string().trim().min(1).max(40).optional(),
  /// M4 — free-text, best-effort substring match in contractorQuerySchema's
  /// own serviceArea filter below ("where supported" per client wording;
  /// no geocoding/radius search is implemented in this milestone).
  serviceArea: z.string().trim().min(1).max(160).optional(),
  notes: z.string().trim().min(1).max(2000).optional(),
});
export type CreateContractorInput = z.infer<typeof createContractorSchema>;

export const updateContractorSchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  companyName: z.string().trim().min(1).max(160).optional(),
  email: z.string().trim().email().optional(),
  phone: z.string().trim().min(1).max(40).optional(),
  tradeTypes: z.array(z.string().trim().min(1).max(60)).optional(),
  tradeCategories: z.array(z.nativeEnum(MaintenanceCategory)).optional(),
  businessNumber: z.string().trim().min(1).max(40).nullable().optional(),
  serviceArea: z.string().trim().min(1).max(160).nullable().optional(),
  notes: z.string().trim().min(1).max(2000).optional(),
  status: z.nativeEnum(ContractorStatus).optional(),
});
export type UpdateContractorInput = z.infer<typeof updateContractorSchema>;

export const contractorQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().min(1).optional(),
  status: z.nativeEnum(ContractorStatus).optional(),
  /// M4 — matches if present anywhere in a contractor's tradeTypes array
  /// (exact element match, not substring — trade types are a controlled
  /// free-text list the org itself maintains).
  tradeType: z.string().trim().min(1).max(60).optional(),
  /// M4 — case-insensitive substring match against Contractor.serviceArea.
  serviceArea: z.string().trim().min(1).max(160).optional(),
});
export type ContractorQuery = z.infer<typeof contractorQuerySchema>;
