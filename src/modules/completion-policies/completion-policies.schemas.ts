import { CompletionRequirementExceptionPolicy, MaintenanceCategory } from '@prisma/client';
import { z } from 'zod';
import { POLICY_REQUIREMENT_KINDS } from '../work-orders/completion-requirements.js';

/** M7 (design §6) — a completion requirement rule. `category` null/omitted =
 * every category. SUPPLIER_INVOICE and PROGRESS_PHOTO are not requirement
 * kinds (422). */
export const completionRequirementSchema = z
  .object({
    category: z.nativeEnum(MaintenanceCategory).nullable().optional(),
    kind: z.enum(POLICY_REQUIREMENT_KINDS),
    minimumCount: z.number().int().min(1).max(20).default(1),
    mandatory: z.boolean().default(true),
    exceptionPolicy: z.nativeEnum(CompletionRequirementExceptionPolicy).default('NOT_ALLOWED'),
    description: z.string().trim().min(1).max(500).nullable().optional(),
  })
  .strict();

/** PUT replaces the policy and its requirements atomically. */
export const completionPolicySchema = z
  .object({
    notifyReporterOnAcceptance: z.boolean().default(true),
    requestReporterFeedback: z.boolean().default(false),
    depositInvoicesPermitted: z.boolean().default(false),
    requirements: z.array(completionRequirementSchema).max(60).default([]),
  })
  .strict()
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    value.requirements.forEach((r, index) => {
      const key = `${r.category ?? '*'}:${r.kind}`;
      if (seen.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['requirements', index],
          message: 'Duplicate requirement — each kind may appear once per category (and once for all categories).',
        });
      }
      seen.add(key);
    });
  });

export type CompletionPolicyInput = z.infer<typeof completionPolicySchema>;
