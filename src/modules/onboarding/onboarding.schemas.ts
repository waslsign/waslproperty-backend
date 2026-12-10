import { PropertyType } from '@prisma/client';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { bulkSetLotsSchema } from '../strata/strata.schemas.js';
import { generateOpeningJournalSchema } from '../financials/ledger.schemas.js';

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

/**
 * Phase 3 — "Scheme & Lots". The reviewer's final, corrected scheme
 * identity + lot list, submitted wholesale to confirmScheme — reuses
 * bulkSetLotsSchema's own lot-entry shapes verbatim (kind: 'new'|'existing',
 * same validation StrataService.bulkSetLots already enforces) so a lot
 * already confirmed by a prior call (carrying the spaceId that call
 * returned) is updated in place on re-submission, never duplicated.
 */
export const confirmOnboardingSchemeSchema = z.object({
  name: z.string().trim().min(1).max(160),
  code: z.string().trim().min(1).max(40),
  addressLine1: z.string().trim().min(1).max(200),
  addressLine2: z.string().trim().max(200).optional(),
  city: z.string().trim().min(1).max(120),
  state: z.string().trim().max(120).optional(),
  country: z.string().trim().min(1).max(120),
  postalCode: z.string().trim().max(20).optional(),
  propertyType: z.nativeEnum(PropertyType),
  strataSchemeName: z.string().trim().max(160).optional(),
  strataPlanNumber: z.string().trim().max(60).optional(),
  declaredUnitsOfEntitlement: z.coerce.number().positive().optional(),
  lots: bulkSetLotsSchema.shape.lots,
});
export type ConfirmOnboardingSchemeInput = z.infer<typeof confirmOnboardingSchemeSchema>;

/** Phase 3 — "People & Ownership". Every owner's email is optional (see
 * PropertyContact.email's own doc comment) — an incomplete contact is
 * still representable and flagged for review, never blocked from being
 * recorded. role is always OWNER (hardcoded in the service, not accepted
 * here) — tenants/residents/managers are added through the ordinary
 * People directory (addPerson/assignExistingPerson), which already
 * accepts every role; this endpoint exists specifically for the
 * owner-per-lot upsert semantics upsertOwnerMembership provides. */
export const confirmOnboardingPeopleSchema = z.object({
  owners: z
    .array(
      z.object({
        email: z
          .string()
          .trim()
          .toLowerCase()
          .email()
          .optional()
          .or(z.literal('').transform(() => undefined)),
        firstName: z.string().trim().min(1).max(80),
        lastName: z.string().trim().min(1).max(80),
        phone: z.string().trim().max(40).optional(),
        spaceId: z.string().trim().min(1),
        ownershipSharePercent: z.coerce.number().min(0).max(100).nullable().optional(),
      }),
    )
    .min(1),
});
export type ConfirmOnboardingPeopleInput = z.infer<typeof confirmOnboardingPeopleSchema>;

/** Phase 6 — activation. `lotFundSplits` reuses
 * generateOpeningJournalSchema's own exact shape (never redefined) but is
 * optional here — only required when the property actually has a
 * nonzero LotOpeningPosition to post (OnboardingSessionService.activate
 * decides whether OpeningJournalService.generate needs to be called at
 * all, never fabricating a split if one is needed but omitted). */
export const activateOnboardingSessionSchema = z.object({
  effectiveDate: generateOpeningJournalSchema.shape.effectiveDate,
  // Phase 4B — only set when the scheme's financial-year start predates its
  // migration cutoverDate; passed straight through to OpeningJournalService.
  // generate(), which then splits fund equity into its own journal.
  fundOpeningEffectiveDate: generateOpeningJournalSchema.shape.fundOpeningEffectiveDate,
  lotFundSplits: generateOpeningJournalSchema.shape.lotFundSplits.optional(),
});
export type ActivateOnboardingSessionInput = z.infer<typeof activateOnboardingSessionSchema>;
