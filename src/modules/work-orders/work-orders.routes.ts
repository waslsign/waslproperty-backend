import { Router } from 'express';
import { authenticate } from '../../middlewares/auth.middleware.js';
import { requireCapability } from '../../middlewares/authorize.middleware.js';
import {
  fromMaintenanceRequestParam,
  fromWorkOrderParam,
} from '../../middlewares/resolvePropertyId.js';
import {
  resolveMaintenanceRequestReference,
  resolveWorkOrderReference,
} from '../../middlewares/resolvePublicReference.js';
import { getPrismaClient } from '../../lib/prisma.js';
import { asyncHandler } from '../../middlewares/asyncHandler.js';
import {
  acknowledgeWorkOrder,
  assignWorkOrderContractor,
  cancelWorkOrder,
  createWorkOrder,
  downloadWorkOrderIssuanceDocument,
  getWorkOrder,
  getWorkOrderByMaintenanceRequest,
  getWorkOrderCancellationAssessment,
  getWorkOrderContractorEligibility,
  issueWorkOrder,
  listWorkOrderIssuanceDeliveryAttempts,
  listWorkOrderIssuanceDocuments,
  listWorkOrders,
  listWorkOrderDocumentAccessTokens,
  previewWorkOrderIssuance,
  resendWorkOrderIssuanceDocument,
  retryWorkOrderIssuanceDocumentGeneration,
  revokeWorkOrderDocumentAccessTokens,
  updateWorkOrderCost,
  updateWorkOrderStatus,
} from './work-orders.controller.js';
import {
  acceptWorkOrderCompletion,
  createWorkOrderSubmissionLink,
  downloadWorkOrderAttachment,
  getWorkOrderCompletion,
  grantWorkOrderRequirementException,
  listWorkOrderSubmissionLinks,
  presignWorkOrderAttachment,
  recordWorkOrderCompletionSubmission,
  recordWorkOrderProgress,
  registerWorkOrderAttachment,
  rejectWorkOrderAttachment,
  requestWorkOrderCompletionChanges,
  revokeWorkOrderSubmissionLinks,
} from './work-order-completion.controller.js';
import {
  approveWorkOrderInvoice,
  correctWorkOrderCommitmentValuationBasis,
  createWorkOrderInvoice,
  getWorkOrderInvoiceMatch,
  linkWorkOrderInvoice,
  listWorkOrderInvoices,
  recordWorkOrderObligationException,
  rejectWorkOrderInvoice,
  rejectWorkOrderInvoiceSubmission,
  reverseWorkOrderInvoice,
  unlinkWorkOrderInvoice,
  updateWorkOrderInvoice,
} from './work-order-invoices.controller.js';
import {
  getWorkOrderFinancialCloseout,
  getWorkOrderFinancialStatus,
  getWorkOrderHistory,
  recordWorkOrderFinancialCloseout,
} from './work-order-closeout.controller.js';
import {
  acceptWorkOrderInvoiceExtractedField,
  applyWorkOrderInvoiceExtraction,
  correctWorkOrderInvoiceExtractedField,
  getWorkOrderInvoiceExtraction,
  requestWorkOrderInvoiceExtraction,
} from './invoice-extraction.controller.js';

export const workOrdersRouter = Router();

const prisma = getPrismaClient();

// Work orders carry cost/contractor data — never resident-visible. Scoping
// beyond that (org staff full visibility vs. a property-scoped manager's
// assigned properties) happens inside the service for list/get; single
// writes are gated per-route below via the work order's own propertyId.
workOrdersRouter.use(authenticate);

workOrdersRouter.get('/', requireCapability('work_orders.view'), asyncHandler(listWorkOrders));
workOrdersRouter.post(
  '/',
  requireCapability('work_orders.manage', async (req) => {
    const maintenanceRequestId = req.body?.maintenanceRequestId as string | undefined;
    if (!maintenanceRequestId || !req.auth) return undefined;
    const request = await prisma.maintenanceRequest.findFirst({
      where: { id: maintenanceRequestId, organisationId: req.auth.organisationId },
      select: { propertyId: true },
    });
    return request?.propertyId;
  }),
  asyncHandler(createWorkOrder),
);
workOrdersRouter.get(
  '/by-request/:maintenanceRequestId',
  resolveMaintenanceRequestReference('maintenanceRequestId'),
  requireCapability('work_orders.view', fromMaintenanceRequestParam('maintenanceRequestId')),
  asyncHandler(getWorkOrderByMaintenanceRequest),
);
workOrdersRouter.get(
  '/:id',
  resolveWorkOrderReference('id'),
  requireCapability('work_orders.view', fromWorkOrderParam('id')),
  asyncHandler(getWorkOrder),
);
workOrdersRouter.patch(
  '/:id/status',
  resolveWorkOrderReference('id'),
  requireCapability('work_orders.manage', fromWorkOrderParam('id')),
  asyncHandler(updateWorkOrderStatus),
);
workOrdersRouter.get(
  '/:id/contractor-eligibility',
  resolveWorkOrderReference('id'),
  requireCapability('work_orders.manage', fromWorkOrderParam('id')),
  asyncHandler(getWorkOrderContractorEligibility),
);
workOrdersRouter.patch(
  '/:id/contractor',
  resolveWorkOrderReference('id'),
  requireCapability('work_orders.manage', fromWorkOrderParam('id')),
  asyncHandler(assignWorkOrderContractor),
);
workOrdersRouter.patch(
  '/:id/cost',
  resolveWorkOrderReference('id'),
  requireCapability('work_orders.manage', fromWorkOrderParam('id')),
  asyncHandler(updateWorkOrderCost),
);
// M6 final remediation (design doc §20.1) — by default only
// PROPERTY_MANAGER (a property role) and the ORGANISATION roles OWNER/ADMIN
// hold work_orders.issue. OrgRole.OWNER (the customer organisation's
// owner) is NOT PropertyRole.OWNER (a lot owner / resident property
// owner), which — like COMMITTEE_MEMBER, TENANT, RESIDENT, AGENT and
// FACILITY_MANAGER — never receives it by default.
// M6 — formal issuance is gated by its own capability (work_orders.issue),
// distinct from work_orders.manage, mirroring quotes.approve's existing
// separation of "manage the day-to-day record" from "the step that
// creates a real financial commitment" — see capabilities.ts's own doc
// comment on this capability.
workOrdersRouter.get(
  '/:id/issuance/preview',
  resolveWorkOrderReference('id'),
  requireCapability('work_orders.issue', fromWorkOrderParam('id')),
  asyncHandler(previewWorkOrderIssuance),
);
workOrdersRouter.post(
  '/:id/issuance',
  resolveWorkOrderReference('id'),
  requireCapability('work_orders.issue', fromWorkOrderParam('id')),
  asyncHandler(issueWorkOrder),
);
workOrdersRouter.get(
  '/:id/issuance/delivery-attempts',
  resolveWorkOrderReference('id'),
  requireCapability('work_orders.issue', fromWorkOrderParam('id')),
  asyncHandler(listWorkOrderIssuanceDeliveryAttempts),
);
workOrdersRouter.post(
  '/:id/issuance/resend',
  resolveWorkOrderReference('id'),
  requireCapability('work_orders.issue', fromWorkOrderParam('id')),
  asyncHandler(resendWorkOrderIssuanceDocument),
);
workOrdersRouter.post(
  '/:id/issuance/acknowledgement',
  resolveWorkOrderReference('id'),
  requireCapability('work_orders.issue', fromWorkOrderParam('id')),
  asyncHandler(acknowledgeWorkOrder),
);
workOrdersRouter.get(
  '/:id/issuance/documents',
  resolveWorkOrderReference('id'),
  requireCapability('work_orders.view', fromWorkOrderParam('id')),
  asyncHandler(listWorkOrderIssuanceDocuments),
);
workOrdersRouter.get(
  '/:id/issuance/documents/:documentId/download',
  resolveWorkOrderReference('id'),
  requireCapability('work_orders.view', fromWorkOrderParam('id')),
  asyncHandler(downloadWorkOrderIssuanceDocument),
);
// M6 final remediation (design doc §20.4) — a FAILED revised document
// version is re-queued for generation (and automatic delivery).
workOrdersRouter.post(
  '/:id/issuance/documents/:documentId/retry-generation',
  resolveWorkOrderReference('id'),
  requireCapability('work_orders.issue', fromWorkOrderParam('id')),
  asyncHandler(retryWorkOrderIssuanceDocumentGeneration),
);
// M6 final remediation (design doc §20.8) — contractor document links
// (state only, never token values) and staff revocation.
workOrdersRouter.get(
  '/:id/issuance/access-tokens',
  resolveWorkOrderReference('id'),
  requireCapability('work_orders.issue', fromWorkOrderParam('id')),
  asyncHandler(listWorkOrderDocumentAccessTokens),
);
workOrdersRouter.post(
  '/:id/issuance/access-tokens/revoke',
  resolveWorkOrderReference('id'),
  requireCapability('work_orders.issue', fromWorkOrderParam('id')),
  asyncHandler(revokeWorkOrderDocumentAccessTokens),
);
// M6 final remediation (design doc §20.7) — the route requires
// work_orders.manage; the service additionally requires work_orders.issue
// once the work order is issued or has a commitment, and financials.manage
// + financials.approve for any commitment release.
workOrdersRouter.post(
  '/:id/cancel',
  resolveWorkOrderReference('id'),
  requireCapability('work_orders.manage', fromWorkOrderParam('id')),
  asyncHandler(cancelWorkOrder),
);
// Internal financial figures and operational notes. M7 (design §18.3):
// work_orders.manage + financials.view — internal staff only; a lot owner
// (financials.view alone), committee member or facility manager gets 403.
// Owner financial reporting (budgets, ledgers, reports) is unaffected.
workOrdersRouter.get(
  '/:id/cancellation-assessment',
  resolveWorkOrderReference('id'),
  requireCapability('work_orders.manage', fromWorkOrderParam('id')),
  requireCapability('financials.view', fromWorkOrderParam('id')),
  asyncHandler(getWorkOrderCancellationAssessment),
);

// --- M7 phase B2 (maintenance-m7-architecture-design.md §6, §8, §18, §19) ---
// Operational completion authority is work_orders.manage; the requirement
// exception needs the senior work_orders.issue. Invoice-document uploads /
// downloads and the INVOICE link purpose add a financials.* check in the
// service (SUPPLIER_INVOICE kind, INVOICE purpose).
const wo = resolveWorkOrderReference('id');
const woProperty = fromWorkOrderParam('id');
workOrdersRouter.get('/:id/completion', wo, requireCapability('work_orders.view', woProperty), asyncHandler(getWorkOrderCompletion));
workOrdersRouter.post('/:id/progress-updates', wo, requireCapability('work_orders.manage', woProperty), asyncHandler(recordWorkOrderProgress));
workOrdersRouter.post('/:id/attachments/presign', wo, requireCapability('work_orders.manage', woProperty), asyncHandler(presignWorkOrderAttachment));
workOrdersRouter.post('/:id/attachments', wo, requireCapability('work_orders.manage', woProperty), asyncHandler(registerWorkOrderAttachment));
workOrdersRouter.get(
  '/:id/attachments/:attachmentId/download',
  wo,
  requireCapability('work_orders.view', woProperty),
  asyncHandler(downloadWorkOrderAttachment),
);
workOrdersRouter.post(
  '/:id/attachments/:attachmentId/reject',
  wo,
  requireCapability('work_orders.manage', woProperty),
  asyncHandler(rejectWorkOrderAttachment),
);
workOrdersRouter.post(
  '/:id/completion/submissions',
  wo,
  requireCapability('work_orders.manage', woProperty),
  asyncHandler(recordWorkOrderCompletionSubmission),
);
workOrdersRouter.post(
  '/:id/completion/submissions/:submissionId/request-changes',
  wo,
  requireCapability('work_orders.manage', woProperty),
  asyncHandler(requestWorkOrderCompletionChanges),
);
workOrdersRouter.post('/:id/completion/accept', wo, requireCapability('work_orders.manage', woProperty), asyncHandler(acceptWorkOrderCompletion));
workOrdersRouter.post(
  '/:id/completion/requirement-exceptions',
  wo,
  requireCapability('work_orders.issue', woProperty),
  asyncHandler(grantWorkOrderRequirementException),
);
workOrdersRouter.post('/:id/submission-links', wo, requireCapability('work_orders.manage', woProperty), asyncHandler(createWorkOrderSubmissionLink));
workOrdersRouter.get('/:id/submission-links', wo, requireCapability('work_orders.manage', woProperty), asyncHandler(listWorkOrderSubmissionLinks));
workOrdersRouter.post(
  '/:id/submission-links/revoke',
  wo,
  requireCapability('work_orders.manage', woProperty),
  asyncHandler(revokeWorkOrderSubmissionLinks),
);

// --- M7 phase B3a (maintenance-m7-architecture-design.md §9–§11, §13.5, §14,
// §15, §19) — work order invoices. Reads need work_orders.view +
// financials.view; intake/edit/unlink/reject need financials.manage (plus
// work_orders.view); approval and reversal need financials.approve; an
// obligation exception needs financials.approve + work_orders.issue.
const finView = [requireCapability('work_orders.view', woProperty), requireCapability('financials.view', woProperty)];
const finManage = [requireCapability('work_orders.view', woProperty), requireCapability('financials.manage', woProperty)];
workOrdersRouter.get('/:id/invoices', wo, ...finView, asyncHandler(listWorkOrderInvoices));
workOrdersRouter.post('/:id/invoices', wo, ...finManage, asyncHandler(createWorkOrderInvoice));
workOrdersRouter.post('/:id/invoices/link', wo, ...finManage, asyncHandler(linkWorkOrderInvoice));
workOrdersRouter.patch('/:id/invoices/:invoiceId', wo, ...finManage, asyncHandler(updateWorkOrderInvoice));
workOrdersRouter.post('/:id/invoices/:invoiceId/unlink', wo, ...finManage, asyncHandler(unlinkWorkOrderInvoice));
workOrdersRouter.post('/:id/invoices/:invoiceId/reject', wo, ...finManage, asyncHandler(rejectWorkOrderInvoice));
workOrdersRouter.get('/:id/invoices/:invoiceId/match', wo, ...finView, asyncHandler(getWorkOrderInvoiceMatch));
workOrdersRouter.post(
  '/:id/invoices/:invoiceId/approve',
  wo,
  requireCapability('financials.approve', woProperty),
  asyncHandler(approveWorkOrderInvoice),
);
workOrdersRouter.post(
  '/:id/invoices/:invoiceId/reverse',
  wo,
  requireCapability('financials.approve', woProperty),
  asyncHandler(reverseWorkOrderInvoice),
);
workOrdersRouter.post(
  '/:id/invoice-submissions/:submissionId/reject',
  wo,
  ...finManage,
  asyncHandler(rejectWorkOrderInvoiceSubmission),
);
workOrdersRouter.post(
  '/:id/obligation-exceptions',
  wo,
  requireCapability('financials.approve', woProperty),
  requireCapability('work_orders.issue', woProperty),
  asyncHandler(recordWorkOrderObligationException),
);
workOrdersRouter.post(
  '/:id/commitment/valuation-basis-correction',
  wo,
  requireCapability('financials.approve', woProperty),
  asyncHandler(correctWorkOrderCommitmentValuationBasis),
);

// --- M7 phase B3b (maintenance-m7-architecture-design.md §3.3, §16, §17,
// §21). Financial status and closeout readiness are finance reads
// (work_orders.view + financials.view). Recording a closeout needs
// financials.manage AND financials.approve — checked in the service so the
// refusal carries 403 CLOSEOUT_REQUIRES_FINANCIAL_APPROVAL; the route gate
// (work_orders.view on the work order's property) keeps the uniform 404 for
// another organisation. History is work_orders.view, entries filtered
// per caller in the service. Invoice extraction: financials.manage (GET:
// financials.view); the AI availability gate is in the controller.
workOrdersRouter.get('/:id/financial-status', wo, ...finView, asyncHandler(getWorkOrderFinancialStatus));
workOrdersRouter.get('/:id/financial-closeout', wo, ...finView, asyncHandler(getWorkOrderFinancialCloseout));
workOrdersRouter.post(
  '/:id/financial-closeout',
  wo,
  requireCapability('work_orders.view', woProperty),
  asyncHandler(recordWorkOrderFinancialCloseout),
);
workOrdersRouter.get('/:id/history', wo, requireCapability('work_orders.view', woProperty), asyncHandler(getWorkOrderHistory));
workOrdersRouter.post('/:id/invoice-documents/:attachmentId/extraction', wo, ...finManage, asyncHandler(requestWorkOrderInvoiceExtraction));
workOrdersRouter.get('/:id/invoice-documents/:attachmentId/extraction', wo, ...finView, asyncHandler(getWorkOrderInvoiceExtraction));
workOrdersRouter.patch(
  '/:id/invoice-documents/:attachmentId/extraction/fields/:fieldId',
  wo,
  ...finManage,
  asyncHandler(correctWorkOrderInvoiceExtractedField),
);
workOrdersRouter.post(
  '/:id/invoice-documents/:attachmentId/extraction/fields/:fieldId/accept',
  wo,
  ...finManage,
  asyncHandler(acceptWorkOrderInvoiceExtractedField),
);
workOrdersRouter.post('/:id/invoices/:invoiceId/apply-extraction', wo, ...finManage, asyncHandler(applyWorkOrderInvoiceExtraction));
