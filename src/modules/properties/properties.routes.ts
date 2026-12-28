import { Router } from 'express';
import { authenticate } from '../../middlewares/auth.middleware.js';
import { requireCapability } from '../../middlewares/authorize.middleware.js';
import { fromParam } from '../../middlewares/resolvePropertyId.js';
import { resolvePropertyReference, resolveSpaceReference } from '../../middlewares/resolvePublicReference.js';
import { asyncHandler } from '../../middlewares/asyncHandler.js';
import { listActivityForProperty } from '../activity/activity.controller.js';
import {
  addPersonToProperty,
  assignExistingPerson,
  listPeopleForProperty,
} from '../people/people.controller.js';
import {
  disablePropertyApprovalPolicy,
  getCommitteeApprovalPolicy,
  getPropertyApprovalPolicy,
  upsertCommitteeApprovalPolicy,
  upsertPropertyApprovalPolicy,
} from '../approval-policy/property-approval-policy.controller.js';
import {
  activateFinancialSetup,
  addFinancialFund,
  bulkSetFinancialLotOpeningPositions,
  getFinancialReconciliation,
  getFinancialSummary,
  startFinancialSetup,
  updateFinancialFund,
  updateFinancialYear,
} from '../financials/financials.controller.js';
import {
  activateFinancialBudget,
  addFinancialBudgetLine,
  approveFinancialBudget,
  createFinancialBudget,
  deleteFinancialBudgetLine,
  getFinancialBudget,
  listFinancialBudgets,
  reviseFinancialBudget,
  updateFinancialBudgetLine,
  updateFinancialBudgetMetadata,
} from '../financials/budgets.controller.js';
import {
  applyAccountsImport,
  createAccount,
  deactivateAccount,
  exportAccountsCsv,
  listAccounts,
  previewAccountsImport,
  reactivateAccount,
  updateAccount,
} from '../financials/accounts.controller.js';
import { provisionAccountsFromTemplate } from '../financials/account-templates.controller.js';
import { declareGstRegistration, getGstRegistration } from '../financials/gst-registration.controller.js';
import {
  createContractorSupplierLink,
  endContractorSupplierLink,
  listContractorSupplierLinks,
} from '../financials/contractor-supplier-links.controller.js';
import {
  closeAccountingPeriod,
  confirmSuggestedAccountingPeriod,
  createAccountingPeriod,
  getSuggestedAccountingPeriod,
  listAccountingPeriods,
  reopenAccountingPeriod,
} from '../financials/accounting-periods.controller.js';
import {
  listPostingProfileRules,
  upsertPostingProfileRule,
} from '../financials/posting-profile.controller.js';
import {
  generateOpeningJournal,
  getJournal,
  getTrialBalance,
  listJournals,
  postManualJournal,
  reverseJournal,
} from '../financials/ledger.controller.js';
import {
  approveLevySchedule,
  cancelLevySchedule,
  createLevyAdjustment,
  createRegularLevySchedule,
  createSpecialLevySchedule,
  getLevySchedule,
  issueLevySchedule,
  listLevySchedules,
  listLotLevyCharges,
  previewLevySchedule,
  reverseLevySchedule,
} from '../financials/levies.controller.js';
import {
  downloadBalanceSheetPdf,
  downloadIncomeExpenseStatementPdf,
  downloadLotOwnerStatementPdf,
  downloadPropertyFinancialSummaryPdf,
  getBalanceSheet,
  getIncomeExpenseStatement,
  getPropertyFinancialSummary,
} from '../financials/financial-reports.controller.js';
import {
  getLotFinancialAccount,
  getLotLedger,
  getLotStatement,
} from '../financials/lot-ledger.controller.js';
import {
  createAllocation,
  getReceipt,
  listReceipts,
  recordReceipt,
  reverseAllocation,
  reverseReceipt,
} from '../financials/receipts.controller.js';
import {
  createSupplier,
  getSupplier,
  listSuppliers,
  updateSupplier,
} from '../financials/suppliers.controller.js';
import {
  approveSupplierInvoice,
  bulkRecordMigratedSupplierInvoices,
  createMigratedSupplierInvoice,
  createSupplierInvoice,
  getSupplierInvoice,
  listSupplierInvoices,
  reverseSupplierInvoice,
  voidSupplierInvoice,
} from '../financials/supplier-invoices.controller.js';
import {
  createSupplierPaymentAllocation,
  getSupplierPayment,
  listSupplierPayments,
  recordSupplierPayment,
  reverseSupplierPaymentAllocation,
} from '../financials/supplier-payments.controller.js';
import {
  bulkSetSupplierOpeningPositions,
  generateSupplierOpeningJournal,
  listSupplierOpeningPositions,
} from '../financials/supplier-opening-positions.controller.js';
import {
  bulkSetMigratedPeriodSummaryLines,
  generateMigratedPeriodSummaryJournal,
  listMigratedPeriodSummaryLines,
} from '../financials/migrated-period-summary.controller.js';
import {
  addCollectionNote,
  cancelReminder,
  createCollectionCase,
  draftReminder,
  getArrearsRegister,
  getArrearsSummary,
  getCollectionCase,
  getLotArrearsDetail,
  getReminder,
  updateCollectionCase,
} from '../financials/arrears.controller.js';
import {
  approveReminder,
  batchApproveReminders,
  cancelReminderM168,
  dispatchReminder,
  evaluateReminders,
  getReminderDetail,
  getReminderPolicy,
  listReminderDeliveryAttempts,
  listReminderQueue,
  resolveReminderQuarantine,
  retryReminderDispatch,
  submitReminderForReview,
  updateReminderPolicy,
} from '../financials/reminder-delivery.controller.js';
import {
  getBankAccount,
  listBankAccounts,
  listEligibleGlAccounts,
  registerBankAccount,
  updateBankAccount,
} from '../financials/bank-accounts.controller.js';
import {
  applyBankStatement,
  listBankStatementImports,
  previewBankStatement,
} from '../financials/bank-import.controller.js';
import { getBankTransaction, listBankTransactions } from '../financials/bank-transactions.controller.js';
import {
  confirmSuggestedMatch,
  createReceiptFromTransaction,
  generateMatchSuggestion,
  ignoreTransaction,
  manualMatchJournalLine,
  manualMatchReceipt,
  reverseMatch,
} from '../financials/bank-matching.controller.js';
import {
  calculateReconciliation,
  completeReconciliation,
  createReconciliationDraft,
  getReconciliation,
  listReconciliations,
  reopenReconciliation,
} from '../financials/bank-reconciliation.controller.js';
import { createSpaceForProperty, listSpacesForProperty } from '../spaces/spaces.controller.js';
import {
  bulkSetStrataLots,
  classifyStrataSpaces,
  completeStrataSetup,
  enableStrata,
  getStrataSummary,
  removeStrataLot,
  updateStrataPlan,
} from '../strata/strata.controller.js';
import {
  createProperty,
  getProperty,
  getPropertyInsights,
  getWorkOrderSiteDefaults,
  listProperties,
  updateProperty,
  updateWorkOrderSiteDefaults,
} from './properties.controller.js';

export const propertiesRouter = Router();

propertiesRouter.use(authenticate);

// Portfolio scoping happens inside the service (PropertiesService.list) via
// AuthorizationService.getAccessiblePropertyIds — a user with no accessible
// properties simply gets an empty list, no separate route gate needed here.
propertiesRouter.get('/', asyncHandler(listProperties));
// Creating a brand-new property has no propertyId to scope against, so this
// is the coarse "does this user hold property.manage on ANY property"
// form of requireCapability (no resolvePropertyId) — OWNER/ADMIN always
// pass via AuthorizationService.can's own special case; a property-scoped
// manager passes only if their organisation has granted property.manage,
// and only once they already manage at least one existing property (a
// user with zero PropertyMemberships holds no capabilities to check).
propertiesRouter.post('/', requireCapability('property.manage'), asyncHandler(createProperty));
// No route-level capability gate: a resident/tenant may view their own
// property read-only (pre-existing behaviour), separate from the
// operational `property.view` capability — PropertiesService.getById
// resolves both and 404s if neither applies (never leaking that a
// different property exists, staff or resident alike).
propertiesRouter.get('/:id', resolvePropertyReference('id'), asyncHandler(getProperty));
propertiesRouter.patch(
  '/:id',
  resolvePropertyReference('id'),
  requireCapability('property.manage', fromParam('id')),
  asyncHandler(updateProperty),
);
propertiesRouter.get(
  '/:id/insights',
  resolvePropertyReference('id'),
  requireCapability('analytics.view', fromParam('id')),
  asyncHandler(getPropertyInsights),
);

propertiesRouter.get(
  '/:propertyId/spaces',
  resolvePropertyReference('propertyId'),
  requireCapability('spaces.view', fromParam('propertyId')),
  asyncHandler(listSpacesForProperty),
);
propertiesRouter.post(
  '/:propertyId/spaces',
  resolvePropertyReference('propertyId'),
  requireCapability('spaces.manage', fromParam('propertyId')),
  asyncHandler(createSpaceForProperty),
);

propertiesRouter.get(
  '/:propertyId/memberships',
  resolvePropertyReference('propertyId'),
  requireCapability('people.view', fromParam('propertyId')),
  asyncHandler(listPeopleForProperty),
);
propertiesRouter.post(
  '/:propertyId/memberships',
  resolvePropertyReference('propertyId'),
  requireCapability('people.manage', fromParam('propertyId')),
  asyncHandler(addPersonToProperty),
);
propertiesRouter.post(
  '/:propertyId/memberships/assign',
  resolvePropertyReference('propertyId'),
  requireCapability('people.manage', fromParam('propertyId')),
  asyncHandler(assignExistingPerson),
);

propertiesRouter.get(
  '/:propertyId/activity',
  resolvePropertyReference('propertyId'),
  requireCapability('activity.view', fromParam('propertyId')),
  asyncHandler(listActivityForProperty),
);

// Strata (M11-B) — the guided "Enable Strata Management" setup flow and
// the Units of Entitlement summary. strata.view/strata.manage, not
// property.manage/spaces.manage: narrower, purpose-built capabilities an
// organisation grants independently (see capabilities.ts) — a property
// manager who can edit a property's name doesn't automatically get to
// configure its strata scheme, and vice versa.
propertiesRouter.get(
  '/:propertyId/strata',
  resolvePropertyReference('propertyId'),
  requireCapability('strata.view', fromParam('propertyId')),
  asyncHandler(getStrataSummary),
);
propertiesRouter.post(
  '/:propertyId/strata/enable',
  resolvePropertyReference('propertyId'),
  requireCapability('strata.manage', fromParam('propertyId')),
  asyncHandler(enableStrata),
);
propertiesRouter.patch(
  '/:propertyId/strata/plan',
  resolvePropertyReference('propertyId'),
  requireCapability('strata.manage', fromParam('propertyId')),
  asyncHandler(updateStrataPlan),
);
propertiesRouter.put(
  '/:propertyId/strata/lots',
  resolvePropertyReference('propertyId'),
  requireCapability('strata.manage', fromParam('propertyId')),
  asyncHandler(bulkSetStrataLots),
);
propertiesRouter.put(
  '/:propertyId/strata/spaces/classify',
  resolvePropertyReference('propertyId'),
  requireCapability('strata.manage', fromParam('propertyId')),
  asyncHandler(classifyStrataSpaces),
);
propertiesRouter.post(
  '/:propertyId/strata/complete',
  resolvePropertyReference('propertyId'),
  requireCapability('strata.manage', fromParam('propertyId')),
  asyncHandler(completeStrataSetup),
);
propertiesRouter.delete(
  '/:propertyId/strata/lots/:spaceId',
  resolvePropertyReference('propertyId'),
  requireCapability('strata.manage', fromParam('propertyId')),
  asyncHandler(removeStrataLot),
);

// Approval policy configuration (M3) — property/scheme-level override of
// the organisation's Approval & Acceptance policy, plus the separate
// committee-settings row. Gated by strata.manage, mirroring the Strata
// setup routes directly above: both are scheme-governance configuration,
// not everyday property administration (property.manage) or maintenance
// operations (maintenance.manage). See the M3 architecture design doc
// §11.2.
propertiesRouter.get(
  '/:propertyId/approval-policy',
  resolvePropertyReference('propertyId'),
  requireCapability('strata.view', fromParam('propertyId')),
  asyncHandler(getPropertyApprovalPolicy),
);
propertiesRouter.put(
  '/:propertyId/approval-policy',
  resolvePropertyReference('propertyId'),
  requireCapability('strata.manage', fromParam('propertyId')),
  asyncHandler(upsertPropertyApprovalPolicy),
);
propertiesRouter.post(
  '/:propertyId/approval-policy/disable',
  resolvePropertyReference('propertyId'),
  requireCapability('strata.manage', fromParam('propertyId')),
  asyncHandler(disablePropertyApprovalPolicy),
);
propertiesRouter.get(
  '/:propertyId/committee-approval-policy',
  resolvePropertyReference('propertyId'),
  requireCapability('strata.view', fromParam('propertyId')),
  asyncHandler(getCommitteeApprovalPolicy),
);
propertiesRouter.put(
  '/:propertyId/committee-approval-policy',
  resolvePropertyReference('propertyId'),
  requireCapability('strata.manage', fromParam('propertyId')),
  asyncHandler(upsertCommitteeApprovalPolicy),
);

// Financial Management (M16.1) — financial onboarding and the opening
// financial position for an existing strata scheme. financials.view/
// financials.manage, mirroring strata.view/strata.manage's own narrower-
// than-property.manage rationale (see capabilities.ts).
// M6 final remediation (design doc §20.1) — the property's work-order site
// defaults (prefill fallback for formal issuance). Gated by
// work_orders.issue, not property.view/manage: they are contractor-facing
// access details, never shown to lot owners or committee members.
propertiesRouter.get(
  '/:propertyId/work-order-site-defaults',
  resolvePropertyReference('propertyId'),
  requireCapability('work_orders.issue', fromParam('propertyId')),
  asyncHandler(getWorkOrderSiteDefaults),
);
propertiesRouter.put(
  '/:propertyId/work-order-site-defaults',
  resolvePropertyReference('propertyId'),
  requireCapability('work_orders.issue', fromParam('propertyId')),
  asyncHandler(updateWorkOrderSiteDefaults),
);
propertiesRouter.get(
  '/:propertyId/financials',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(getFinancialSummary),
);
propertiesRouter.post(
  '/:propertyId/financials',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(startFinancialSetup),
);
propertiesRouter.patch(
  '/:propertyId/financials',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(updateFinancialYear),
);
propertiesRouter.post(
  '/:propertyId/financials/funds',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(addFinancialFund),
);
propertiesRouter.patch(
  '/:propertyId/financials/funds/:fundId',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(updateFinancialFund),
);
propertiesRouter.put(
  '/:propertyId/financials/lot-positions',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(bulkSetFinancialLotOpeningPositions),
);
propertiesRouter.get(
  '/:propertyId/financials/reconciliation',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(getFinancialReconciliation),
);
propertiesRouter.post(
  '/:propertyId/financials/activate',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(activateFinancialSetup),
);

// Chart of Accounts (M16.2.1) — see prisma/schema.prisma's "Strata
// Financial Management: Chart of Accounts" section doc comment. Same
// financials.view/financials.manage split as the rest of this section;
// deliberately no separate capability (mirrors how financials.manage
// already covers funds/budgets — see M16.2.1 ADR D-capability).
propertiesRouter.get(
  '/:propertyId/financials/accounts',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(listAccounts),
);
propertiesRouter.post(
  '/:propertyId/financials/accounts',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(createAccount),
);
propertiesRouter.patch(
  '/:propertyId/financials/accounts/:accountId',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(updateAccount),
);
propertiesRouter.post(
  '/:propertyId/financials/accounts/:accountId/deactivate',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(deactivateAccount),
);
propertiesRouter.post(
  '/:propertyId/financials/accounts/:accountId/reactivate',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(reactivateAccount),
);
propertiesRouter.get(
  '/:propertyId/financials/accounts/export',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(exportAccountsCsv),
);
propertiesRouter.post(
  '/:propertyId/financials/accounts/import/preview',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(previewAccountsImport),
);
propertiesRouter.post(
  '/:propertyId/financials/accounts/import/apply',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(applyAccountsImport),
);
propertiesRouter.post(
  '/:propertyId/financials/accounts/provision-from-template',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(provisionAccountsFromTemplate),
);

// Budget Management (M16.2) — the authoritative planned funding requirement
// for a financial year, broken down by fund. Same financials.view/
// financials.manage split as the rest of this section.
propertiesRouter.get(
  '/:propertyId/financials/budgets',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(listFinancialBudgets),
);
propertiesRouter.post(
  '/:propertyId/financials/budgets',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(createFinancialBudget),
);
propertiesRouter.get(
  '/:propertyId/financials/budgets/:budgetId',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(getFinancialBudget),
);
propertiesRouter.patch(
  '/:propertyId/financials/budgets/:budgetId',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(updateFinancialBudgetMetadata),
);
propertiesRouter.post(
  '/:propertyId/financials/budgets/:budgetId/lines',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(addFinancialBudgetLine),
);
propertiesRouter.patch(
  '/:propertyId/financials/budgets/:budgetId/lines/:lineId',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(updateFinancialBudgetLine),
);
propertiesRouter.delete(
  '/:propertyId/financials/budgets/:budgetId/lines/:lineId',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(deleteFinancialBudgetLine),
);
propertiesRouter.post(
  '/:propertyId/financials/budgets/:budgetId/approve',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(approveFinancialBudget),
);
propertiesRouter.post(
  '/:propertyId/financials/budgets/:budgetId/activate',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(activateFinancialBudget),
);
propertiesRouter.post(
  '/:propertyId/financials/budgets/:budgetId/revise',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(reviseFinancialBudget),
);

// General Ledger & Posting Engine (M16.2.2) — see prisma/schema.prisma's
// "Strata Financial Management: General Ledger & Posting Engine" section
// doc comment. Read access is financials.view; every write that touches
// posted history, period status, or the posting profile requires
// financials.approve (never financials.manage alone — see that
// capability's own doc comment on why it's deliberately separate).

// Accounting Periods.
propertiesRouter.get(
  '/:propertyId/financials/periods',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(listAccountingPeriods),
);
// ADR-034 — Financial Setup's own suggest/confirm flow for the one
// accounting period the scheme's financial year needs. financials.manage
// (not financials.approve, unlike every other period action below) —
// this is a narrowly pre-validated, system-computed suggestion scoped to
// exactly the financial year already entered in Financial Setup, not
// freeform period/history management.
propertiesRouter.get(
  '/:propertyId/financials/periods/suggested',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(getSuggestedAccountingPeriod),
);
propertiesRouter.post(
  '/:propertyId/financials/periods/suggested/confirm',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(confirmSuggestedAccountingPeriod),
);
propertiesRouter.post(
  '/:propertyId/financials/periods',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.approve', fromParam('propertyId')),
  asyncHandler(createAccountingPeriod),
);
propertiesRouter.post(
  '/:propertyId/financials/periods/:periodId/close',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.approve', fromParam('propertyId')),
  asyncHandler(closeAccountingPeriod),
);
propertiesRouter.post(
  '/:propertyId/financials/periods/:periodId/reopen',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.approve', fromParam('propertyId')),
  asyncHandler(reopenAccountingPeriod),
);

// M7 (ADR-035, maintenance-m7 design §13.1) — dated scheme GST
// registration. Read is financials.view; declaring changes how future
// invoices post, so it needs financials.approve.
propertiesRouter.get(
  '/:propertyId/financials/gst-registration',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(getGstRegistration),
);
propertiesRouter.post(
  '/:propertyId/financials/gst-registration',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.approve', fromParam('propertyId')),
  asyncHandler(declareGstRegistration),
);

// Posting Profile.
propertiesRouter.get(
  '/:propertyId/financials/posting-profile',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(listPostingProfileRules),
);
propertiesRouter.put(
  '/:propertyId/financials/posting-profile',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.approve', fromParam('propertyId')),
  asyncHandler(upsertPostingProfileRule),
);

// Journals.
propertiesRouter.get(
  '/:propertyId/financials/journals',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(listJournals),
);
propertiesRouter.post(
  '/:propertyId/financials/journals',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.approve', fromParam('propertyId')),
  asyncHandler(postManualJournal),
);
propertiesRouter.get(
  '/:propertyId/financials/journals/:journalId',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(getJournal),
);
propertiesRouter.post(
  '/:propertyId/financials/journals/:journalId/reverse',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.approve', fromParam('propertyId')),
  asyncHandler(reverseJournal),
);

// Trial balance (read model over posted journals, never a stored total).
propertiesRouter.get(
  '/:propertyId/financials/trial-balance',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(getTrialBalance),
);

// Financial Statements & Reporting (FIN-021, limited scope — see
// docs/architecture/financial-statements-reporting-spec.md, ADR-030). All
// read-only (financials.view only) — these are reports over the ledger,
// never a new write surface.
propertiesRouter.get(
  '/:propertyId/financials/reports/income-expense',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(getIncomeExpenseStatement),
);
propertiesRouter.get(
  '/:propertyId/financials/reports/income-expense/pdf',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(downloadIncomeExpenseStatementPdf),
);
propertiesRouter.get(
  '/:propertyId/financials/reports/balance-sheet',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(getBalanceSheet),
);
propertiesRouter.get(
  '/:propertyId/financials/reports/balance-sheet/pdf',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(downloadBalanceSheetPdf),
);
propertiesRouter.get(
  '/:propertyId/financials/reports/summary',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(getPropertyFinancialSummary),
);
propertiesRouter.get(
  '/:propertyId/financials/reports/summary/pdf',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(downloadPropertyFinancialSummaryPdf),
);

// Opening journal (M16.1 -> ledger transition).
propertiesRouter.post(
  '/:propertyId/financials/opening-journal',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.approve', fromParam('propertyId')),
  asyncHandler(generateOpeningJournal),
);

// Levy Management & UOE Allocation (M16.3) — see prisma/schema.prisma's
// "Strata Financial Management: Levy Management & UOE Allocation" section
// doc comment. Draft/approve/cancel (pre-posting) are financials.manage;
// issue/reverse/adjust (every write that touches posted ledger history)
// are financials.approve — same split as periods/posting-profile in
// M16.2.2.
propertiesRouter.get(
  '/:propertyId/financials/levy-schedules',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(listLevySchedules),
);
propertiesRouter.post(
  '/:propertyId/financials/levy-schedules/regular',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(createRegularLevySchedule),
);
propertiesRouter.post(
  '/:propertyId/financials/levy-schedules/special',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(createSpecialLevySchedule),
);
propertiesRouter.get(
  '/:propertyId/financials/levy-schedules/:scheduleId',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(getLevySchedule),
);
propertiesRouter.post(
  '/:propertyId/financials/levy-schedules/:scheduleId/approve',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(approveLevySchedule),
);
propertiesRouter.post(
  '/:propertyId/financials/levy-schedules/:scheduleId/cancel',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(cancelLevySchedule),
);
propertiesRouter.get(
  '/:propertyId/financials/levy-schedules/:scheduleId/preview',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(previewLevySchedule),
);
propertiesRouter.post(
  '/:propertyId/financials/levy-schedules/:scheduleId/issue',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.approve', fromParam('propertyId')),
  asyncHandler(issueLevySchedule),
);
propertiesRouter.post(
  '/:propertyId/financials/levy-schedules/:scheduleId/reverse',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.approve', fromParam('propertyId')),
  asyncHandler(reverseLevySchedule),
);
propertiesRouter.get(
  '/:propertyId/financials/lot-levy-charges',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(listLotLevyCharges),
);
propertiesRouter.post(
  '/:propertyId/financials/lot-levy-charges/:chargeId/adjust',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.approve', fromParam('propertyId')),
  asyncHandler(createLevyAdjustment),
);

// Lot Ledger & Owner Financial Accounts (M16.4) — a read-only projection
// over LotOpeningPosition/LotLevyCharge/LevyAdjustment (see
// lot-ledger.service.ts's own architecture note for why there is no new
// persisted subledger table). financials.view only, same as every other
// read endpoint in this section — people.view is checked independently,
// inside the controller, before an owner's name is ever included.
propertiesRouter.get(
  '/:propertyId/financials/lots/:spaceId/financial-account',
  resolvePropertyReference('propertyId'),
  resolveSpaceReference('spaceId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(getLotFinancialAccount),
);
propertiesRouter.get(
  '/:propertyId/financials/lots/:spaceId/ledger',
  resolvePropertyReference('propertyId'),
  resolveSpaceReference('spaceId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(getLotLedger),
);
propertiesRouter.get(
  '/:propertyId/financials/lots/:spaceId/statement',
  resolvePropertyReference('propertyId'),
  resolveSpaceReference('spaceId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(getLotStatement),
);
// Lot Owner Statement PDF (FIN-021, limited scope) — manager-facing only,
// same financials.view bar as the JSON statement above; no owner
// self-service scoping (see spec §5 / ADR-030).
propertiesRouter.get(
  '/:propertyId/financials/lots/:spaceId/statement/pdf',
  resolvePropertyReference('propertyId'),
  resolveSpaceReference('spaceId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(downloadLotOwnerStatementPdf),
);

// Receipts & Payment Allocation (M16.5, ADR-026) — recording a receipt or
// posting/reversing an allocation is itself an immediate ledger posting
// (no separate "draft" step), so these follow the same financials.approve
// bar as issue()/reverseInstallment() in the levy section above, never
// financials.manage.
propertiesRouter.post(
  '/:propertyId/financials/receipts',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.approve', fromParam('propertyId')),
  asyncHandler(recordReceipt),
);
propertiesRouter.get(
  '/:propertyId/financials/receipts',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(listReceipts),
);
propertiesRouter.get(
  '/:propertyId/financials/receipts/:receiptId',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(getReceipt),
);
propertiesRouter.post(
  '/:propertyId/financials/receipts/:receiptId/reverse',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.approve', fromParam('propertyId')),
  asyncHandler(reverseReceipt),
);
propertiesRouter.post(
  '/:propertyId/financials/receipts/:receiptId/allocations',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.approve', fromParam('propertyId')),
  asyncHandler(createAllocation),
);
propertiesRouter.post(
  '/:propertyId/financials/payment-allocations/:allocationId/reverse',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.approve', fromParam('propertyId')),
  asyncHandler(reverseAllocation),
);

// M16.8+ — Accounts Payable Foundation (ADR-031). Suppliers are plain CRUD
// (financials.manage, no ledger posting). Invoice approval/migration and
// payment recording/allocation are immediate ledger postings, so they sit
// on financials.approve, mirroring Receipts above exactly.
propertiesRouter.post(
  '/:propertyId/financials/accounts-payable/suppliers',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(createSupplier),
);
propertiesRouter.get(
  '/:propertyId/financials/accounts-payable/suppliers',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(listSuppliers),
);
propertiesRouter.get(
  '/:propertyId/financials/accounts-payable/suppliers/:supplierId',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(getSupplier),
);
propertiesRouter.patch(
  '/:propertyId/financials/accounts-payable/suppliers/:supplierId',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(updateSupplier),
);
// M7 (maintenance-m7 design §5) — explicit contractor ↔ supplier payment
// links; never inferred. Read financials.view, write financials.manage.
propertiesRouter.get(
  '/:propertyId/financials/accounts-payable/contractor-supplier-links',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(listContractorSupplierLinks),
);
propertiesRouter.post(
  '/:propertyId/financials/accounts-payable/contractor-supplier-links',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(createContractorSupplierLink),
);
propertiesRouter.post(
  '/:propertyId/financials/accounts-payable/contractor-supplier-links/:linkId/end',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(endContractorSupplierLink),
);
propertiesRouter.post(
  '/:propertyId/financials/accounts-payable/invoices',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(createSupplierInvoice),
);
propertiesRouter.post(
  '/:propertyId/financials/accounts-payable/invoices/migrated',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.approve', fromParam('propertyId')),
  asyncHandler(createMigratedSupplierInvoice),
);
// Phase 4B — the "many invoices, one lump GL entry" bulk migration path.
propertiesRouter.post(
  '/:propertyId/financials/accounts-payable/invoices/migrated/bulk',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.approve', fromParam('propertyId')),
  asyncHandler(bulkRecordMigratedSupplierInvoices),
);
propertiesRouter.get(
  '/:propertyId/financials/accounts-payable/invoices',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(listSupplierInvoices),
);
propertiesRouter.get(
  '/:propertyId/financials/accounts-payable/invoices/:invoiceId',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(getSupplierInvoice),
);
propertiesRouter.post(
  '/:propertyId/financials/accounts-payable/invoices/:invoiceId/approve',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.approve', fromParam('propertyId')),
  asyncHandler(approveSupplierInvoice),
);
propertiesRouter.post(
  '/:propertyId/financials/accounts-payable/invoices/:invoiceId/void',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(voidSupplierInvoice),
);
// M7 (ADR-036 §4, design §14) — AP reversal / full credit. A
// work-order-linked invoice is delegated to the work order reversal.
propertiesRouter.post(
  '/:propertyId/financials/accounts-payable/invoices/:invoiceId/reverse',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.approve', fromParam('propertyId')),
  asyncHandler(reverseSupplierInvoice),
);
propertiesRouter.post(
  '/:propertyId/financials/accounts-payable/payments',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.approve', fromParam('propertyId')),
  asyncHandler(recordSupplierPayment),
);
propertiesRouter.get(
  '/:propertyId/financials/accounts-payable/payments',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(listSupplierPayments),
);
propertiesRouter.get(
  '/:propertyId/financials/accounts-payable/payments/:paymentId',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(getSupplierPayment),
);
propertiesRouter.post(
  '/:propertyId/financials/accounts-payable/payments/:paymentId/allocations',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.approve', fromParam('propertyId')),
  asyncHandler(createSupplierPaymentAllocation),
);
propertiesRouter.post(
  '/:propertyId/financials/accounts-payable/payment-allocations/:allocationId/reverse',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.approve', fromParam('propertyId')),
  asyncHandler(reverseSupplierPaymentAllocation),
);
propertiesRouter.put(
  '/:propertyId/financials/accounts-payable/opening-positions',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(bulkSetSupplierOpeningPositions),
);
propertiesRouter.get(
  '/:propertyId/financials/accounts-payable/opening-positions',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(listSupplierOpeningPositions),
);
propertiesRouter.post(
  '/:propertyId/financials/accounts-payable/opening-journal',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.approve', fromParam('propertyId')),
  asyncHandler(generateSupplierOpeningJournal),
);

// Phase 4B — Financial Onboarding migration posting (pre-cutover activity summary).
propertiesRouter.put(
  '/:propertyId/financials/migrated-period-summary',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(bulkSetMigratedPeriodSummaryLines),
);
propertiesRouter.get(
  '/:propertyId/financials/migrated-period-summary',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(listMigratedPeriodSummaryLines),
);
propertiesRouter.post(
  '/:propertyId/financials/migrated-period-summary/opening-journal',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.approve', fromParam('propertyId')),
  asyncHandler(generateMigratedPeriodSummaryJournal),
);

// M16.6 — Arrears Management (ADR-027). Summary/register/lot-detail are
// pure reads (financials.view); collection-case/note/reminder writes are
// reversible workflow data, never a ledger posting, so they're gated on
// financials.manage (not financials.approve, which is reserved for
// immutable-ledger actions — see that capability's own doc comment).
propertiesRouter.get(
  '/:propertyId/financials/arrears/summary',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(getArrearsSummary),
);
propertiesRouter.get(
  '/:propertyId/financials/arrears/register',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(getArrearsRegister),
);
propertiesRouter.get(
  '/:propertyId/financials/arrears/lots/:spaceId',
  resolvePropertyReference('propertyId'),
  resolveSpaceReference('spaceId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(getLotArrearsDetail),
);
propertiesRouter.post(
  '/:propertyId/financials/arrears/lots/:spaceId/collection-cases',
  resolvePropertyReference('propertyId'),
  resolveSpaceReference('spaceId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(createCollectionCase),
);
propertiesRouter.get(
  '/:propertyId/financials/arrears/collection-cases/:caseId',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(getCollectionCase),
);
propertiesRouter.patch(
  '/:propertyId/financials/arrears/collection-cases/:caseId',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(updateCollectionCase),
);
propertiesRouter.post(
  '/:propertyId/financials/arrears/collection-cases/:caseId/notes',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(addCollectionNote),
);
propertiesRouter.post(
  '/:propertyId/financials/arrears/lots/:spaceId/reminders',
  resolvePropertyReference('propertyId'),
  resolveSpaceReference('spaceId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(draftReminder),
);
// M16.8 — Arrears Reminder Delivery & Scheduling (ADR-029). Policy
// read/update, queue/detail reads, manual eligibility evaluation, and
// approve/batch-approve/cancel are reversible review workflow
// (financials.manage) — none of them sends an email or posts a GL
// journal by themselves. Manual dispatch, retry, and quarantine
// resolution DO trigger (or decide the outcome of) a real external send
// attempt, so they sit at the same maker-checker tier as M16.7's
// reconciliation-completion actions (financials.approve).
//
// The literal-segment routes below (policy, evaluate, queue) MUST be
// registered before the M16.6 `GET /reminders/:reminderId` route further
// down — Express matches in registration order, and `:reminderId` would
// otherwise greedily capture "policy"/"queue" as if they were an id.
propertiesRouter.get(
  '/:propertyId/financials/arrears/reminders/policy',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(getReminderPolicy),
);
propertiesRouter.patch(
  '/:propertyId/financials/arrears/reminders/policy',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(updateReminderPolicy),
);
propertiesRouter.post(
  '/:propertyId/financials/arrears/reminders/evaluate',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(evaluateReminders),
);
propertiesRouter.get(
  '/:propertyId/financials/arrears/reminders/queue',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(listReminderQueue),
);

propertiesRouter.get(
  '/:propertyId/financials/arrears/reminders/:reminderId',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(getReminder),
);
propertiesRouter.post(
  '/:propertyId/financials/arrears/reminders/:reminderId/cancel',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(cancelReminder),
);

propertiesRouter.get(
  '/:propertyId/financials/arrears/reminders/queue/:reminderId',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(getReminderDetail),
);
propertiesRouter.post(
  '/:propertyId/financials/arrears/reminders/queue/:reminderId/submit-for-review',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(submitReminderForReview),
);
propertiesRouter.post(
  '/:propertyId/financials/arrears/reminders/queue/:reminderId/approve',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(approveReminder),
);
propertiesRouter.post(
  '/:propertyId/financials/arrears/reminders/queue/batch-approve',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(batchApproveReminders),
);
propertiesRouter.post(
  '/:propertyId/financials/arrears/reminders/queue/:reminderId/cancel',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(cancelReminderM168),
);
propertiesRouter.post(
  '/:propertyId/financials/arrears/reminders/queue/:reminderId/dispatch',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.approve', fromParam('propertyId')),
  asyncHandler(dispatchReminder),
);
propertiesRouter.post(
  '/:propertyId/financials/arrears/reminders/queue/:reminderId/retry',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.approve', fromParam('propertyId')),
  asyncHandler(retryReminderDispatch),
);
propertiesRouter.post(
  '/:propertyId/financials/arrears/reminders/queue/:reminderId/resolve-quarantine',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.approve', fromParam('propertyId')),
  asyncHandler(resolveReminderQuarantine),
);
propertiesRouter.get(
  '/:propertyId/financials/arrears/reminders/queue/:reminderId/attempts',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(listReminderDeliveryAttempts),
);

// M16.7 — Banking & Manual Bank Reconciliation. Registering/updating a
// bank account and importing/matching statement data is reversible
// workflow data (financials.manage) — none of it posts a GL journal by
// itself. Completing a reconciliation, reopening one, and creating a new
// Receipt from an unmatched deposit DO change immutable-ledger-adjacent
// state (the same maker-checker bar as closing an accounting period or
// reversing a journal), so those sit on financials.approve instead — see
// bank-matching.service.ts / bank-reconciliation.service.ts doc comments.
propertiesRouter.post(
  '/:propertyId/financials/bank-accounts',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(registerBankAccount),
);
propertiesRouter.get(
  '/:propertyId/financials/bank-accounts',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(listBankAccounts),
);
// Registered before the :bankAccountId route below so the literal
// "eligible-gl-accounts" segment is never shadowed by the param route.
propertiesRouter.get(
  '/:propertyId/financials/bank-accounts/eligible-gl-accounts',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(listEligibleGlAccounts),
);
propertiesRouter.get(
  '/:propertyId/financials/bank-accounts/:bankAccountId',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(getBankAccount),
);
propertiesRouter.patch(
  '/:propertyId/financials/bank-accounts/:bankAccountId',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(updateBankAccount),
);

propertiesRouter.post(
  '/:propertyId/financials/bank-accounts/:bankAccountId/statements/preview',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(previewBankStatement),
);
propertiesRouter.post(
  '/:propertyId/financials/bank-accounts/:bankAccountId/statements/apply',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(applyBankStatement),
);
propertiesRouter.get(
  '/:propertyId/financials/bank-accounts/:bankAccountId/statements',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(listBankStatementImports),
);

propertiesRouter.get(
  '/:propertyId/financials/bank-accounts/:bankAccountId/transactions',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(listBankTransactions),
);
propertiesRouter.get(
  '/:propertyId/financials/bank-transactions/:bankTransactionId',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(getBankTransaction),
);
propertiesRouter.post(
  '/:propertyId/financials/bank-transactions/:bankTransactionId/suggest-match',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(generateMatchSuggestion),
);
propertiesRouter.post(
  '/:propertyId/financials/bank-transactions/:bankTransactionId/match/receipt',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(manualMatchReceipt),
);
propertiesRouter.post(
  '/:propertyId/financials/bank-transactions/:bankTransactionId/match/journal-line',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(manualMatchJournalLine),
);
propertiesRouter.post(
  '/:propertyId/financials/bank-transactions/:bankTransactionId/ignore',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(ignoreTransaction),
);
propertiesRouter.post(
  '/:propertyId/financials/bank-transactions/:bankTransactionId/create-receipt',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.approve', fromParam('propertyId')),
  asyncHandler(createReceiptFromTransaction),
);
propertiesRouter.post(
  '/:propertyId/financials/bank-transaction-matches/:matchId/confirm',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(confirmSuggestedMatch),
);
propertiesRouter.post(
  '/:propertyId/financials/bank-transaction-matches/:matchId/reverse',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(reverseMatch),
);

propertiesRouter.post(
  '/:propertyId/financials/bank-accounts/:bankAccountId/reconciliations',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(createReconciliationDraft),
);
propertiesRouter.get(
  '/:propertyId/financials/bank-accounts/:bankAccountId/reconciliations',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(listReconciliations),
);
propertiesRouter.get(
  '/:propertyId/financials/reconciliations/:reconciliationId',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.view', fromParam('propertyId')),
  asyncHandler(getReconciliation),
);
propertiesRouter.post(
  '/:propertyId/financials/reconciliations/:reconciliationId/calculate',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.manage', fromParam('propertyId')),
  asyncHandler(calculateReconciliation),
);
propertiesRouter.post(
  '/:propertyId/financials/reconciliations/:reconciliationId/complete',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.approve', fromParam('propertyId')),
  asyncHandler(completeReconciliation),
);
propertiesRouter.post(
  '/:propertyId/financials/reconciliations/:reconciliationId/reopen',
  resolvePropertyReference('propertyId'),
  requireCapability('financials.approve', fromParam('propertyId')),
  asyncHandler(reopenReconciliation),
);
