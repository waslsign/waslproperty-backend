import { PropertyStatus, PropertyType } from '@prisma/client';
import { z } from 'zod';

export const createPropertySchema = z.object({
  name: z.string().trim().min(1).max(160),
  code: z.string().trim().min(1).max(40),
  addressLine1: z.string().trim().min(1).max(200),
  addressLine2: z.string().trim().max(200).optional(),
  city: z.string().trim().min(1).max(120),
  state: z.string().trim().max(120).optional(),
  country: z.string().trim().min(1).max(120),
  postalCode: z.string().trim().max(20).optional(),
  propertyType: z.nativeEnum(PropertyType),
  /** Foundational strata metadata (M11-A) — only settable when the
   * organisation has STRATA_MANAGEMENT (enforced in PropertiesService, not
   * just this schema). */
  isStrataManaged: z.boolean().optional(),
  strataPlanNumber: z.string().trim().max(60).optional(),
  strataSchemeName: z.string().trim().max(160).optional(),
  /** Defaults to ACTIVE (the Prisma schema default) when omitted — a
   * property created mid-onboarding (see OnboardingPromotionService) is
   * the one caller that explicitly passes INACTIVE here, so it stays
   * excluded from every ordinary listing/dashboard/maintenance/
   * notification path until Phase 6 activation. Already settable on
   * update (updatePropertySchema below); allowing it on create too isn't
   * a new capability — the same caller could already PATCH it
   * immediately after creating. */
  status: z.nativeEnum(PropertyStatus).optional(),
});
export type CreatePropertyInput = z.infer<typeof createPropertySchema>;

export const updatePropertySchema = createPropertySchema.partial().extend({
  status: z.nativeEnum(PropertyStatus).optional(),
});
export type UpdatePropertyInput = z.infer<typeof updatePropertySchema>;

/** M6 final remediation (design doc §20.1) — property-level fallbacks for
 * a formal work order's site contact / access instructions (prefill only;
 * the issuing manager always confirms). Full replacement: an empty string
 * or null clears a value. Never alarm codes, key-safe codes or passwords. */
const optionalDefaultText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .transform((value) => (value ? value : null));
export const workOrderSiteDefaultsSchema = z.object({
  defaultSiteContactName: optionalDefaultText(200),
  defaultSiteAccessInstructions: optionalDefaultText(2000),
});
export type WorkOrderSiteDefaultsInput = z.infer<typeof workOrderSiteDefaultsSchema>;
