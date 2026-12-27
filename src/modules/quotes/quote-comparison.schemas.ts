import { z } from 'zod';

/** M5 §6 — a manager's edited copy of the AI-generated comparison content.
 * Deliberately `z.record(z.unknown())` rather than mirroring
 * comparisonOutputSchema field-for-field: the manager may add their own
 * commentary/structure on top of the AI's shape, and this is stored
 * opaquely (`editedContent Json?`) without ever being re-validated against
 * the AI contract — it is human-authored content from this point on, not
 * a second AI output. */
export const updateComparisonSummarySchema = z.object({
  content: z.record(z.unknown()),
});
export type UpdateComparisonSummaryInput = z.infer<typeof updateComparisonSummarySchema>;
