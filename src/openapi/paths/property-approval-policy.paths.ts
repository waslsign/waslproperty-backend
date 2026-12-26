import { z } from 'zod';
import {
  upsertCommitteeApprovalPolicySchema,
  upsertPropertyApprovalPolicySchema,
} from '../../modules/approval-policy/property-approval-policy.schemas.js';
import { commonErrors, jsonContent } from '../components/common.schemas.js';
import { registry, SECURITY_CUSTOMER } from '../registry.js';
import { propertyIdPathParam } from './properties.paths.js';

const TAG = 'Approvals';

const approvalPolicyRuleFieldsSchema = {
  requiresCommittee: z.boolean(),
  requiredApprovalCount: z.number().int().nullable(),
  delegatedAuthorityLimit: z.string().nullable(),
  emergencyBypassAllowed: z.boolean(),
  overBudgetRequiresCommittee: z.boolean(),
};

const propertyApprovalPolicySchema = registry.register(
  'PropertyApprovalPolicy',
  z.object({
    enabled: z.boolean(),
    currencyCode: z.string(),
    rules: z.array(
      z.object({
        maxAmount: z
          .string()
          .nullable()
          .openapi({ description: 'null on the highest, open-ended band.' }),
        workflowMode: z.enum(['NONE', 'APPROVAL_ONLY', 'SIGNATURE_ONLY', 'APPROVAL_THEN_SIGNATURE']),
        ...approvalPolicyRuleFieldsSchema,
      }),
    ),
  }),
);

const committeeApprovalPolicySchema = registry.register(
  'CommitteeApprovalPolicy',
  z.object({
    enabled: z.boolean(),
    defaultRequiredApprovalCount: z.number().int(),
    requestExpiryDays: z.number().int(),
    emergencyRatificationGraceDays: z.number().int(),
  }),
);

registry.registerPath({
  method: 'get',
  path: '/properties/{propertyId}/approval-policy',
  operationId: 'getPropertyApprovalPolicy',
  tags: [TAG],
  summary: 'Returns a property/scheme’s Approval & Acceptance policy override, if any.',
  description:
    'Requires `strata.view` on this property. Merged against the organisation policy at ' +
    'resolution time by ApprovalPolicyService.resolveWithPolicyContext — see the M3 ' +
    'architecture design doc §5.',
  security: SECURITY_CUSTOMER,
  request: { params: propertyIdPathParam },
  responses: {
    200: jsonContent(propertyApprovalPolicySchema.nullable(), 'Null if never configured.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'put',
  path: '/properties/{propertyId}/approval-policy',
  operationId: 'upsertPropertyApprovalPolicy',
  tags: [TAG],
  summary: 'Creates or replaces a property/scheme’s amount-banded Approval & Acceptance override.',
  description:
    'Requires `strata.manage`. Bands are contiguous and non-overlapping by construction, same ' +
    'convention as the organisation-level policy. Each field is later merged against the ' +
    'organisation policy by taking the stricter side — never a single "winning" policy object.',
  security: SECURITY_CUSTOMER,
  request: {
    params: propertyIdPathParam,
    body: { content: { 'application/json': { schema: upsertPropertyApprovalPolicySchema } } },
  },
  responses: {
    200: jsonContent(propertyApprovalPolicySchema, 'Saved.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'post',
  path: '/properties/{propertyId}/approval-policy/disable',
  operationId: 'disablePropertyApprovalPolicy',
  tags: [TAG],
  summary: 'Disables the property-level override without deleting its configured rules.',
  description:
    'Requires `strata.manage`. A disabled property policy contributes nothing to the merge — ' +
    'resolution falls back to the organisation policy alone.',
  security: SECURITY_CUSTOMER,
  request: { params: propertyIdPathParam },
  responses: {
    200: jsonContent(propertyApprovalPolicySchema, 'Disabled.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'get',
  path: '/properties/{propertyId}/committee-approval-policy',
  operationId: 'getCommitteeApprovalPolicy',
  tags: [TAG],
  summary: 'Returns a property’s committee approval settings (quorum, expiry, emergency grace), if any.',
  description: 'Requires `strata.view` on this property.',
  security: SECURITY_CUSTOMER,
  request: { params: propertyIdPathParam },
  responses: {
    200: jsonContent(committeeApprovalPolicySchema.nullable(), 'Null if never configured.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'put',
  path: '/properties/{propertyId}/committee-approval-policy',
  operationId: 'upsertCommitteeApprovalPolicy',
  tags: [TAG],
  summary: 'Creates or replaces a property’s committee approval settings.',
  description:
    'Requires `strata.manage`. Kept separate from the amount-banded approval policy — see ' +
    'CommitteeApprovalPolicy’s own doc comment in schema.prisma for why.',
  security: SECURITY_CUSTOMER,
  request: {
    params: propertyIdPathParam,
    body: { content: { 'application/json': { schema: upsertCommitteeApprovalPolicySchema } } },
  },
  responses: {
    200: jsonContent(committeeApprovalPolicySchema, 'Saved.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    422: commonErrors[422],
  },
});
