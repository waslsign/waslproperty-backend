import { z } from 'zod';

export const createQuoteClarificationMessageSchema = z.object({
  body: z.string().trim().min(1).max(2000),
});
export type CreateQuoteClarificationMessageInput = z.infer<
  typeof createQuoteClarificationMessageSchema
>;
