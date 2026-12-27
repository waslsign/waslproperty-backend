import { z } from 'zod';

export const correctExtractedFieldSchema = z.object({
  value: z.unknown(),
  reason: z.string().trim().min(1).max(500).optional(),
});
export type CorrectExtractedFieldInput = z.infer<typeof correctExtractedFieldSchema>;
