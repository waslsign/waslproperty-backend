import { z } from 'zod';
import { dateOnlySchema } from '../../lib/dateOnly.js';

/** ADR-035 §2 — declare the scheme's GST registration from a date. */
export const declareGstRegistrationSchema = z.object({
  status: z.enum(['REGISTERED', 'NOT_REGISTERED']),
  effectiveFrom: dateOnlySchema,
  reason: z.string().trim().max(1000).optional(),
});
export type DeclareGstRegistrationInput = z.infer<typeof declareGstRegistrationSchema>;
