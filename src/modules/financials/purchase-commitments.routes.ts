import { Router } from 'express';
import { authenticate } from '../../middlewares/auth.middleware.js';
import { requireCapability } from '../../middlewares/authorize.middleware.js';
import {
  fromPurchaseCommitmentParam,
  fromWorkOrderBodyParam,
  fromWorkOrderParam,
} from '../../middlewares/resolvePropertyId.js';
import { asyncHandler } from '../../middlewares/asyncHandler.js';
import {
  adjustPurchaseCommitment,
  cancelPurchaseCommitment,
  consumePurchaseCommitment,
  createPurchaseCommitment,
  getPurchaseCommitment,
  getPurchaseCommitmentByWorkOrder,
  releasePurchaseCommitment,
} from './purchase-commitments.controller.js';

/**
 * M2 (maintenance-financial integration). Capability gradient (see
 * PurchaseCommitmentService's own doc comment): financials.manage for
 * create/consume/release/cancel (reversible, day-to-day); financials.
 * approve for adjust (increases financial exposure) — createCommitment's
 * own over-budget-override escalation is checked inside the service, not
 * here, since it's conditional on the amount actually exceeding available
 * budget.
 */
export const purchaseCommitmentsRouter = Router();

purchaseCommitmentsRouter.use(authenticate);

purchaseCommitmentsRouter.post(
  '/',
  requireCapability('financials.manage', fromWorkOrderBodyParam('workOrderId')),
  asyncHandler(createPurchaseCommitment),
);
purchaseCommitmentsRouter.get(
  '/by-work-order/:workOrderId',
  requireCapability('financials.view', fromWorkOrderParam('workOrderId')),
  asyncHandler(getPurchaseCommitmentByWorkOrder),
);
purchaseCommitmentsRouter.get(
  '/:id',
  requireCapability('financials.view', fromPurchaseCommitmentParam('id')),
  asyncHandler(getPurchaseCommitment),
);
purchaseCommitmentsRouter.patch(
  '/:id/adjust',
  requireCapability('financials.approve', fromPurchaseCommitmentParam('id')),
  asyncHandler(adjustPurchaseCommitment),
);
purchaseCommitmentsRouter.post(
  '/:id/consume',
  requireCapability('financials.manage', fromPurchaseCommitmentParam('id')),
  asyncHandler(consumePurchaseCommitment),
);
purchaseCommitmentsRouter.post(
  '/:id/release',
  requireCapability('financials.manage', fromPurchaseCommitmentParam('id')),
  asyncHandler(releasePurchaseCommitment),
);
purchaseCommitmentsRouter.post(
  '/:id/cancel',
  requireCapability('financials.manage', fromPurchaseCommitmentParam('id')),
  asyncHandler(cancelPurchaseCommitment),
);
