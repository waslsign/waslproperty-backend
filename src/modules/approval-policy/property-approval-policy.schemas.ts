import { z } from 'zod';
import { currencyCodeSchema } from '../../lib/currencies.js';

const workflowModeSchema = z.enum([
  'NONE',
  'APPROVAL_ONLY',
  'SIGNATURE_ONLY',
  'APPROVAL_THEN_SIGNATURE',
]);

const moneyAmountSchema = z.coerce
  .number()
  .positive('Enter an amount greater than zero')
  .refine((n) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6, {
    message: 'Amounts can have at most 2 decimal places',
  });

const delegatedAuthorityLimitSchema = z.coerce
  .number()
  .nonnegative('Delegated authority limit cannot be negative')
  .nullable()
  .optional();

/** Same shape as approval-policy.schemas.ts's policyRuleInputSchema, plus
 * the M3 committee/delegation/emergency/over-budget fields — see
 * PropertyApprovalPolicyRule's own doc comment in schema.prisma for what
 * each means and how it merges against the matching OrganisationApprovalPolicy
 * band in ApprovalPolicyService.resolveWithPolicyContext. */
const propertyPolicyRuleInputSchema = z.object({
  maxAmount: moneyAmountSchema.nullable(),
  workflowMode: workflowModeSchema,
  requiresCommittee: z.boolean().default(false),
  requiredApprovalCount: z.coerce.number().int().positive().nullable().optional(),
  delegatedAuthorityLimit: delegatedAuthorityLimitSchema,
  emergencyBypassAllowed: z.boolean().default(false),
  overBudgetRequiresCommittee: z.boolean().default(true),
});

export const upsertPropertyApprovalPolicySchema = z.object({
  currencyCode: currencyCodeSchema,
  enabled: z.boolean().default(true),
  rules: z
    .array(propertyPolicyRuleInputSchema)
    .min(1, 'Add at least one rule')
    .max(20, 'Too many rules')
    .refine((rules) => rules.slice(0, -1).every((r) => r.maxAmount !== null), {
      message: 'Only the highest band may be open-ended',
      path: ['rules'],
    })
    .refine((rules) => rules[rules.length - 1]?.maxAmount === null, {
      message: 'The highest band must be open-ended ("and above") — set its amount to blank',
      path: ['rules'],
    })
    .refine(
      (rules) => {
        const caps = rules.slice(0, -1).map((r) => Math.round((r.maxAmount as number) * 100));
        return caps.every((c, i) => i === 0 || c > (caps[i - 1] as number));
      },
      { message: 'Each band must be higher than the one before it', path: ['rules'] },
    ),
});
export type UpsertPropertyApprovalPolicyInput = z.infer<typeof upsertPropertyApprovalPolicySchema>;

export const upsertCommitteeApprovalPolicySchema = z.object({
  enabled: z.boolean().default(false),
  defaultRequiredApprovalCount: z.coerce.number().int().positive().default(1),
  requestExpiryDays: z.coerce.number().int().positive().default(14),
  emergencyRatificationGraceDays: z.coerce.number().int().positive().default(7),
});
export type UpsertCommitteeApprovalPolicyInput = z.infer<typeof upsertCommitteeApprovalPolicySchema>;
