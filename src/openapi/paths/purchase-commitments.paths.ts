import { z } from 'zod';
import {
  adjustPurchaseCommitmentSchema,
  consumePurchaseCommitmentSchema,
  createPurchaseCommitmentSchema,
  releaseOrCancelPurchaseCommitmentSchema,
} from '../../modules/financials/purchase-commitments.schemas.js';
import { commonErrors, jsonContent } from '../components/common.schemas.js';
import { purchaseCommitmentSchema } from '../components/entities.schemas.js';
import { registry, SECURITY_CUSTOMER } from '../registry.js';

const TAG = 'Purchase Commitments';

/** M6 final remediation (design doc §20.2) — appended to every manual write. */
const LIFECYCLE_NOTE =
  ' M6 final remediation: refused with 409 for a lifecycle-managed commitment (its work order is ' +
  'maintenance-linked, or origin = WORK_ORDER_ISSUANCE). Those change only through formal issuance, ' +
  'authorised variations, the work-order cancellation obligation assessment, or M7 invoice matching.';

const commitmentIdParam = registry.register('PurchaseCommitmentIdParam', z.object({ id: z.string() }));
const workOrderIdParam = registry.register('PurchaseCommitmentWorkOrderIdParam', z.object({ workOrderId: z.string() }));

registry.registerPath({
  method: 'post',
  path: '/purchase-commitments',
  operationId: 'createPurchaseCommitment',
  tags: [TAG],
  summary: 'Creates a purchase commitment (encumbrance) against a work order.',
  description:
    'M2 — requires `financials.manage` on the named work order’s property. Encumbrance only: ' +
    'never posts a JournalEntry. At most one commitment per workOrderId (unique). Exceeding ' +
    'available budget under `budgetControlMode = RESTRICT` (the default) is rejected unless the ' +
    'caller also holds `financials.approve` and supplies `overrideReason`.' +
    ' M6 final remediation: refused with 409 when the work order is maintenance-linked — that ' +
    'commitment is created automatically at formal issuance. Every work order the API can create today ' +
    'is maintenance-linked.',
  security: SECURITY_CUSTOMER,
  request: { body: { content: { 'application/json': { schema: createPurchaseCommitmentSchema } } } },
  responses: {
    201: jsonContent(purchaseCommitmentSchema, 'Created.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'get',
  path: '/purchase-commitments/by-work-order/{workOrderId}',
  operationId: 'getPurchaseCommitmentByWorkOrder',
  tags: [TAG],
  summary: 'Looks up the purchase commitment (if any) for a work order.',
  description:
    'Requires `financials.view` on the named work order’s property. Returns `null` (not a 404) ' +
    'when the work order has no commitment yet — lets the Work Order detail page distinguish ' +
    '"not created" from an access or lookup error.',
  security: SECURITY_CUSTOMER,
  request: { params: workOrderIdParam },
  responses: {
    200: jsonContent(purchaseCommitmentSchema.nullable(), 'Commitment, or null if none exists.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'get',
  path: '/purchase-commitments/{id}',
  operationId: 'getPurchaseCommitment',
  tags: [TAG],
  summary: 'Reads one purchase commitment, including its complete audit event history.',
  description: 'Requires `financials.view` on this commitment’s property.',
  security: SECURITY_CUSTOMER,
  request: { params: commitmentIdParam },
  responses: {
    200: jsonContent(purchaseCommitmentSchema, 'Commitment.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'patch',
  path: '/purchase-commitments/{id}/adjust',
  operationId: 'adjustPurchaseCommitment',
  tags: [TAG],
  summary: 'Applies an approved adjustment to a commitment’s committed amount.',
  description:
    'Requires `financials.approve` — a stronger gate than the other commitment actions, since an ' +
    'upward adjustment increases financial exposure. Mandatory reason. An upward adjustment that ' +
    'exceeds available budget follows the same RESTRICT/override rule as creation.' + LIFECYCLE_NOTE,
  security: SECURITY_CUSTOMER,
  request: {
    params: commitmentIdParam,
    body: { content: { 'application/json': { schema: adjustPurchaseCommitmentSchema } } },
  },
  responses: {
    200: jsonContent(purchaseCommitmentSchema, 'Updated.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'post',
  path: '/purchase-commitments/{id}/consume',
  operationId: 'consumePurchaseCommitment',
  tags: [TAG],
  summary: 'Records consumption against a commitment’s outstanding balance.',
  description:
    'Requires `financials.manage`. Not yet called automatically by anything in M2 (invoice-' +
    'closeout wiring is M7) — exposed for manual use and so a future producer can call it ' +
    'idempotently via sourceType/sourceId/sourceEventVersion.' + LIFECYCLE_NOTE,
  security: SECURITY_CUSTOMER,
  request: {
    params: commitmentIdParam,
    body: { content: { 'application/json': { schema: consumePurchaseCommitmentSchema } } },
  },
  responses: {
    200: jsonContent(purchaseCommitmentSchema, 'Updated.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'post',
  path: '/purchase-commitments/{id}/release',
  operationId: 'releasePurchaseCommitment',
  tags: [TAG],
  summary: 'Releases some or all of a commitment’s unused outstanding balance.',
  description: 'Requires `financials.manage`. Omit `amount` to release everything outstanding. Mandatory reason.' + LIFECYCLE_NOTE,
  security: SECURITY_CUSTOMER,
  request: {
    params: commitmentIdParam,
    body: { content: { 'application/json': { schema: releaseOrCancelPurchaseCommitmentSchema } } },
  },
  responses: {
    200: jsonContent(purchaseCommitmentSchema, 'Updated.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'post',
  path: '/purchase-commitments/{id}/cancel',
  operationId: 'cancelPurchaseCommitment',
  tags: [TAG],
  summary: 'Cancels a commitment, releasing its entire remaining outstanding balance.',
  description: 'Requires `financials.manage`. Mandatory reason.' + LIFECYCLE_NOTE,
  security: SECURITY_CUSTOMER,
  request: {
    params: commitmentIdParam,
    body: { content: { 'application/json': { schema: releaseOrCancelPurchaseCommitmentSchema } } },
  },
  responses: {
    200: jsonContent(purchaseCommitmentSchema, 'Updated.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});
