import { z } from 'zod';
import { completionPolicySchema } from '../../modules/completion-policies/completion-policies.schemas.js';
import { commonErrors, jsonContent } from '../components/common.schemas.js';
import { registry, SECURITY_CUSTOMER } from '../registry.js';

/**
 * M7 phase B2 — maintenance-m7-architecture-design.md §6: configurable
 * completion requirements by organisation, property and maintenance
 * category. Org OWNER/ADMIN only (same bar as Approval & Acceptance). A
 * property policy replaces the organisation policy entirely; with neither,
 * a work order has no completion requirements.
 */
const TAG = 'Completion policies';

const view = registry.register(
  'CompletionPolicy',
  z.object({
    id: z.string().nullable(),
    scope: z.enum(['ORGANISATION', 'PROPERTY']),
    propertyId: z.string().nullable(),
    configured: z.boolean(),
    notifyReporterOnAcceptance: z.boolean(),
    requestReporterFeedback: z.boolean(),
    depositInvoicesPermitted: z.boolean(),
    requirements: z.array(
      z.object({
        id: z.string(),
        category: z.string().nullable().openapi({ description: 'null = every maintenance category.' }),
        kind: z.string().openapi({ example: 'COMPLETION_PHOTO' }),
        kindLabel: z.string(),
        minimumCount: z.number().int(),
        mandatory: z.boolean(),
        exceptionPolicy: z.enum(['NOT_ALLOWED', 'ALLOWED_WITH_AUTHORITY']),
        description: z.string().nullable(),
      }),
    ),
    updatedBy: z.object({ id: z.string(), firstName: z.string(), lastName: z.string() }).nullable(),
    updatedAt: z.string().datetime().nullable(),
  }),
);

const propertyView = z.object({
  propertyId: z.string(),
  propertyPolicy: view.nullable(),
  effective: z.object({ source: z.enum(['PROPERTY', 'ORGANISATION', 'NONE']), policy: view }),
});

const propertyParam = z.object({ propertyId: z.string() });
const body = { content: { 'application/json': { schema: completionPolicySchema } } };
const putDescription =
  'Replaces the policy and its requirements atomically. Requirements are keyed by (category, kind): an existing rule keeps its ' +
  'id; a removed rule is deleted, or retired in place when a work-order requirement exception references it. kind must be ' +
  'COMPLETION_PHOTO, COMPLIANCE_CERTIFICATE, WARRANTY, INSPECTION_REPORT, COMPLETION_REPORT or OTHER_SUPPORTING (422 otherwise); ' +
  'duplicate (category, kind) pairs are 422.';

registry.registerPath({
  method: 'get',
  path: '/completion-policies/organisation',
  operationId: 'getOrganisationCompletionPolicy',
  tags: [TAG],
  summary: 'The organisation completion policy (configured:false with defaults when none).',
  security: SECURITY_CUSTOMER,
  responses: { 200: jsonContent(view, 'Policy.'), 401: commonErrors[401], 403: commonErrors[403] },
});
registry.registerPath({
  method: 'put',
  path: '/completion-policies/organisation',
  operationId: 'putOrganisationCompletionPolicy',
  tags: [TAG],
  summary: 'Creates or replaces the organisation completion policy.',
  description: putDescription,
  security: SECURITY_CUSTOMER,
  request: { body },
  responses: { 200: jsonContent(view, 'Policy.'), 401: commonErrors[401], 403: commonErrors[403], 409: commonErrors[409], 422: commonErrors[422] },
});
registry.registerPath({
  method: 'get',
  path: '/completion-policies/properties/{propertyId}',
  operationId: 'getPropertyCompletionPolicy',
  tags: [TAG],
  summary: 'The property’s own policy (if any) and the effective policy for the property.',
  security: SECURITY_CUSTOMER,
  request: { params: propertyParam },
  responses: { 200: jsonContent(propertyView, 'Policies.'), 401: commonErrors[401], 403: commonErrors[403], 404: commonErrors[404] },
});
registry.registerPath({
  method: 'put',
  path: '/completion-policies/properties/{propertyId}',
  operationId: 'putPropertyCompletionPolicy',
  tags: [TAG],
  summary: 'Creates or replaces the property completion policy (replaces the organisation policy for this property).',
  description: putDescription,
  security: SECURITY_CUSTOMER,
  request: { params: propertyParam, body },
  responses: {
    200: jsonContent(view, 'Policy.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});
registry.registerPath({
  method: 'delete',
  path: '/completion-policies/properties/{propertyId}',
  operationId: 'deletePropertyCompletionPolicy',
  tags: [TAG],
  summary: 'Removes the property policy (the organisation policy applies again).',
  description: '404 when the property has no policy of its own; 409 while a work-order requirement exception references one of its requirements.',
  security: SECURITY_CUSTOMER,
  request: { params: propertyParam },
  responses: { 204: { description: 'Removed.' }, 401: commonErrors[401], 403: commonErrors[403], 404: commonErrors[404], 409: commonErrors[409] },
});
