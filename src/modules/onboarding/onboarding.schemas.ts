import { z } from 'zod';
import { env } from '../../config/env.js';

const ONBOARDING_ACCEPTED_CONTENT_TYPES = [
  'application/pdf',
  'text/csv',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', // .xlsx
  'image/jpeg',
  'image/png',
] as const;

export const createOnboardingSessionSchema = z.object({
  type: z.enum(['NEW_SCHEME', 'EXISTING_SCHEME_MIGRATION']),
  /** Required (and must resolve to a property this organisation owns) for
   * EXISTING_SCHEME_MIGRATION — validated in the service, not here, since
   * it needs a database lookup. Rejected if supplied for NEW_SCHEME. */
  propertyId: z.string().trim().min(1).optional(),
});
export type CreateOnboardingSessionInput = z.infer<typeof createOnboardingSessionSchema>;

export const updateOnboardingGettingStartedSchema = z.object({
  stateJurisdiction: z.string().trim().min(1).max(100).nullable().optional(),
  schemeType: z.enum(['RESIDENTIAL', 'COMMERCIAL', 'MIXED_USE']).nullable().optional(),
  previousManagementProvider: z.string().trim().max(255).nullable().optional(),
  managementCommencementDate: z.coerce.date().nullable().optional(),
  financialMigrationCutoverDate: z.coerce.date().nullable().optional(),
  assignedStrataManagerUserId: z.string().trim().min(1).nullable().optional(),
  assignedFinancialReviewerUserId: z.string().trim().min(1).nullable().optional(),
});
export type UpdateOnboardingGettingStartedInput = z.infer<
  typeof updateOnboardingGettingStartedSchema
>;

export const presignOnboardingDocumentSchema = z.object({
  fileName: z.string().trim().min(1).max(255),
  contentType: z.enum(ONBOARDING_ACCEPTED_CONTENT_TYPES),
  fileSize: z
    .number()
    .int()
    .positive()
    .max(env.ONBOARDING_DOCUMENT_MAX_FILE_SIZE_MB * 1024 * 1024),
});
export type PresignOnboardingDocumentInput = z.infer<typeof presignOnboardingDocumentSchema>;

export const registerOnboardingDocumentSchema = z.object({
  storageKey: z.string().trim().min(1),
  fileName: z.string().trim().min(1).max(255),
  contentType: z.enum(ONBOARDING_ACCEPTED_CONTENT_TYPES),
  fileSize: z
    .number()
    .int()
    .positive()
    .max(env.ONBOARDING_DOCUMENT_MAX_FILE_SIZE_MB * 1024 * 1024),
  /** SHA-256 of the raw bytes, computed client-side before upload — the
   * server never needs to download the object back from S3 just to hash
   * it for duplicate detection. */
  fileHash: z
    .string()
    .trim()
    .regex(/^[a-f0-9]{64}$/i, 'fileHash must be a 64-character hex SHA-256 digest'),
});
export type RegisterOnboardingDocumentInput = z.infer<typeof registerOnboardingDocumentSchema>;

export const reclassifyOnboardingDocumentSchema = z.object({
  category: z.enum([
    'REGISTERED_STRATA_PLAN',
    'LOT_ENTITLEMENT_SCHEDULE',
    'STRATA_ROLL_OR_LOT_ROLL',
    'NON_FINANCIAL_INTAKE_FORM',
    'FINANCIAL_INTAKE_FORM',
    'BALANCE_SHEET',
    'INCOME_AND_EXPENDITURE_STATEMENT',
    'FUND_BALANCE_STATEMENT',
    'CASH_MANAGEMENT_REPORT',
    'APPROVED_BUDGET_OR_LEVY_SCHEDULE',
    'LEVY_AND_ARREARS_REPORT',
    'CREDITORS_AND_AGED_PAYABLES',
    'BANK_STATEMENT_OR_RECONCILIATION',
    'TRIAL_BALANCE_OR_GENERAL_LEDGER',
    'UNCLASSIFIED',
  ]),
});
export type ReclassifyOnboardingDocumentInput = z.infer<
  typeof reclassifyOnboardingDocumentSchema
>;

/** `value` is deliberately unvalidated beyond basic JSON-ability — a
 * corrected value's shape depends on which category/fieldPath it
 * belongs to (a string, a number, a whole row), the same way the
 * extraction pipeline itself produces untyped JSON per field. */
export const correctExtractedFieldSchema = z.object({
  value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
  reason: z.string().trim().max(500).optional(),
});
export type CorrectExtractedFieldInput = z.infer<typeof correctExtractedFieldSchema>;
