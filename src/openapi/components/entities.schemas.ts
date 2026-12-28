import { z } from 'zod';
import { registry } from '../registry.js';

/**
 * Response component schemas for the API's core resources.
 *
 * IMPORTANT — read before trusting these as byte-exact: controllers in this
 * codebase return the Prisma payload (optionally with `include`d relations)
 * directly as JSON; there is no separate response-DTO mapping layer (see
 * "API Technical Debt" in the milestone report). These schemas document the
 * real contract — every field below is a genuine column or relation from
 * prisma/schema.prisma, nothing invented — but the exact set of nested
 * relations present on any one response can vary by endpoint (e.g.
 * GET /properties/:id includes more than GET /properties). Treat a field
 * typed here as present-when-included rather than always-present unless its
 * description says otherwise.
 */

const timestamps = {
  createdAt: z.string().datetime().openapi({ example: '2026-01-15T09:30:00.000Z' }),
  updatedAt: z.string().datetime().openapi({ example: '2026-01-15T09:30:00.000Z' }),
};

export const organisationSchema = registry.register(
  'Organisation',
  z.object({
    id: z.string().openapi({ description: 'Internal CUID — see ADR-001.' }),
    name: z.string().openapi({ example: 'Harbour View Strata Management' }),
    slug: z.string().openapi({ example: 'harbour-view-strata' }),
    status: z.enum(['ACTIVE', 'SUSPENDED']),
    currencyCode: z.string().openapi({ example: 'AUD' }),
    countryCode: z.string().nullable().openapi({ example: 'AU' }),
    aiEnabled: z.boolean(),
    ...timestamps,
  }),
);

export const propertySummarySchema = registry.register(
  'PropertySummary',
  z.object({
    id: z.string(),
    publicReference: z.string().openapi({ example: 'PROP-K7M4Q2' }),
    name: z.string().openapi({ example: 'Harbour View Residences' }),
    code: z.string().openapi({ example: 'HVR' }),
    propertyType: z.string().openapi({ example: 'RESIDENTIAL' }),
    status: z.enum(['ACTIVE', 'INACTIVE', 'ARCHIVED']),
    addressLine1: z.string(),
    addressLine2: z.string().nullable(),
    city: z.string(),
    state: z.string().nullable(),
    country: z.string(),
    postalCode: z.string().nullable(),
    isStrataManaged: z.boolean(),
    strataStatus: z.enum(['NOT_ENABLED', 'SETUP_IN_PROGRESS', 'ACTIVE']),
  }),
);

export const propertyDetailSchema = registry.register(
  'PropertyDetail',
  propertySummarySchema.extend({
    organisationId: z.string(),
    strataPlanNumber: z.string().nullable(),
    strataSchemeName: z.string().nullable(),
    strataPlanDeclaredUnitsOfEntitlement: z.string().nullable().openapi({
      description: 'Decimal, serialized as a string. Total declared UOE from the strata plan.',
      example: '1000.00',
    }),
    ...timestamps,
  }),
);

export const spaceSchema = registry.register(
  'Space',
  z.object({
    id: z.string(),
    publicReference: z.string().openapi({ example: 'LOT-9F2K7Q' }),
    propertyId: z.string(),
    name: z.string().openapi({ example: 'Unit 1204' }),
    code: z.string(),
    spaceType: z.string().openapi({ example: 'APARTMENT' }),
    floor: z.string().nullable(),
    sizeSqft: z.number().int().nullable(),
    status: z.enum(['VACANT', 'OCCUPIED', 'UNAVAILABLE']),
    isStrataLot: z.boolean(),
    lotNumber: z.string().nullable(),
    entitlementValue: z.string().nullable().openapi({
      description: 'Decimal, serialized as a string. Units of Entitlement — see ADR-005.',
      example: '144.00',
    }),
    strataClassification: z.enum(['UNCLASSIFIED', 'LOT', 'COMMON_PROPERTY']),
    ...timestamps,
  }),
);

const strataLotSummarySchema = z.object({
  spaceId: z.string(),
  name: z.string(),
  code: z.string(),
  lotNumber: z.string().nullable(),
  unitsOfEntitlement: z.string().openapi({ example: '144.00' }),
  entitlementSharePct: z.number().openapi({ example: 14.4 }),
});

const unclassifiedSpaceSummarySchema = z.object({
  spaceId: z.string(),
  name: z.string(),
  code: z.string(),
});

export const strataSummarySchema = registry.register(
  'StrataSummary',
  z.object({
    strataStatus: z.enum(['NOT_ENABLED', 'SETUP_IN_PROGRESS', 'ACTIVE']),
    strataPlanNumber: z.string().nullable(),
    strataSchemeName: z.string().nullable(),
    strataPlanDeclaredUnitsOfEntitlement: z.string().nullable(),
    lotCount: z.number().int(),
    commonPropertyCount: z.number().int().openapi({
      description: 'Spaces explicitly classified COMMON_PROPERTY — never counted toward UOE.',
    }),
    unclassifiedCount: z.number().int().openapi({
      description: 'Expected while SETUP_IN_PROGRESS; never allowed once ACTIVE.',
    }),
    unclassifiedSpaces: z.array(unclassifiedSpaceSummarySchema),
    totalUnitsOfEntitlement: z.number().openapi({
      description: 'SUM(Space.entitlementValue) across this property’s LOT spaces.',
      example: 1000,
    }),
    reconciliation: z.object({
      declaredTotal: z.number().nullable(),
      allocatedTotal: z.number(),
      remaining: z.number().nullable(),
      isComplete: z.boolean().nullable().openapi({
        description: 'Exact-equality comparison — see strata.calculations.ts and ADR-005.',
      }),
    }),
    lots: z.array(strataLotSummarySchema),
  }),
);

const financialOpeningBalanceSummarySchema = z.object({
  id: z.string(),
  publicReference: z.string().openapi({ example: 'FOB-K7M4Q2' }),
  amount: z.string().openapi({ example: '12450.00' }),
  asOfDate: z
    .string()
    .openapi({ example: '2026-10-01', description: 'YYYY-MM-DD, no time/timezone.' }),
  currencyCode: z.string().openapi({ example: 'AUD' }),
  referenceNote: z.string().nullable(),
});

const financialFundSummarySchema = z.object({
  id: z.string(),
  publicReference: z.string().openapi({ example: 'FUND-K7M4Q2' }),
  fundType: z.enum(['ADMINISTRATION', 'CAPITAL_WORKS', 'OTHER']),
  name: z.string().openapi({ example: 'Administration Fund' }),
  currencyCode: z.string().openapi({ example: 'AUD' }),
  openingBalance: financialOpeningBalanceSummarySchema.nullable(),
});

const lotOpeningPositionSummarySchema = z.object({
  spaceId: z.string(),
  spacePublicReference: z.string().openapi({ example: 'LOT-K7M4Q2' }),
  spaceName: z.string(),
  spaceCode: z.string(),
  lotNumber: z.string().nullable(),
  recorded: z.boolean().openapi({
    description:
      'Whether this lot has an opening position recorded yet — leaving a lot blank ' +
      'is valid, so false is not an error state.',
  }),
  amountOwing: z.string().openapi({ example: '1250.00' }),
  creditBalance: z.string().openapi({ example: '0.00' }),
  asOfDate: z.string().nullable(),
  currencyCode: z.string().nullable(),
  referenceNote: z.string().nullable(),
});

export const financialSummarySchema = registry.register(
  'FinancialSummary',
  z.object({
    status: z.enum(['NOT_CONFIGURED', 'SETUP_IN_PROGRESS', 'ACTIVE']),
    publicReference: z.string().nullable().openapi({ example: 'FIN-K7M4Q2' }),
    currencyCode: z.string().nullable().openapi({ example: 'AUD' }),
    financialYearStartDate: z.string().nullable().openapi({ example: '2026-07-01' }),
    financialYearEndDate: z.string().nullable().openapi({ example: '2027-06-30' }),
    cutoverDate: z.string().nullable().openapi({ example: '2026-10-01' }),
    activatedAt: z.string().datetime().nullable(),
    activatedByUserId: z.string().nullable(),
    funds: z.array(financialFundSummarySchema),
    lotPositions: z.array(lotOpeningPositionSummarySchema),
    lotPositionsRecordedCount: z.number().int(),
    lotPositionsTotalCount: z.number().int(),
  }),
);

export const financialReconciliationReportSchema = registry.register(
  'FinancialReconciliationReport',
  z.object({
    errors: z
      .array(z.object({ code: z.string(), message: z.string(), details: z.unknown().optional() }))
      .openapi({ description: 'Each one blocks activation.' }),
    warnings: z
      .array(z.object({ code: z.string(), message: z.string(), details: z.unknown().optional() }))
      .openapi({ description: 'Does not block activation, but should be reviewed.' }),
    infos: z.array(
      z.object({ code: z.string(), message: z.string(), details: z.unknown().optional() }),
    ),
    readyToActivate: z.boolean().openapi({ description: 'True iff errors is empty.' }),
  }),
);

const financialBudgetLineSchema = z.object({
  id: z.string(),
  publicReference: z.string().openapi({ example: 'BUDL-K7M4Q2' }),
  financialFundId: z.string(),
  fundPublicReference: z.string().openapi({ example: 'FUND-K7M4Q2' }),
  fundType: z.string().openapi({ example: 'ADMINISTRATION' }),
  fundName: z.string().openapi({ example: 'Administration Fund' }),
  lineType: z.enum(['REVENUE', 'EXPENDITURE', 'TRANSFER', 'RESERVE_CONTRIBUTION', 'OTHER']).openapi({
    description: 'M16.2.1. Drives totalBudgetedRevenue/totalBudgetedExpenditure below.',
  }),
  category: z.string().openapi({ example: 'Insurance' }),
  description: z.string().nullable(),
  plannedAmount: z.string().openapi({ example: '8500.00' }),
  notes: z.string().nullable(),
  sortOrder: z.number().int(),
  accountId: z.string().nullable().openapi({
    description: 'M16.2.1 — optional chart-of-accounts reference, same property only.',
  }),
  accountCode: z.string().nullable(),
  accountName: z.string().nullable(),
});

const financialBudgetFundTotalSchema = z.object({
  financialFundId: z.string(),
  fundPublicReference: z.string().openapi({ example: 'FUND-K7M4Q2' }),
  fundType: z.string().openapi({ example: 'ADMINISTRATION' }),
  fundName: z.string().openapi({ example: 'Administration Fund' }),
  totalRevenue: z.string().openapi({ example: '12000.00' }),
  totalExpenditure: z.string().openapi({ example: '30500.00' }),
});

export const financialBudgetSchema = registry.register(
  'FinancialBudget',
  z.object({
    id: z.string(),
    publicReference: z.string().openapi({ example: 'BUD-K7M4Q2' }),
    financialYearStartDate: z.string().openapi({ example: '2026-07-01' }),
    financialYearEndDate: z.string().openapi({ example: '2027-06-30' }),
    version: z.number().int().openapi({
      description: 'Deterministic, server-assigned — 1 for a financial year’s first budget.',
    }),
    status: z.enum(['DRAFT', 'APPROVED', 'ACTIVE', 'SUPERSEDED']),
    source: z.enum(['CREATED', 'IMPORTED']).openapi({
      description: 'IMPORTED = the scheme’s already-approved budget, captured during onboarding.',
    }),
    currencyCode: z.string().openapi({ example: 'AUD' }),
    notes: z.string().nullable(),
    externalApprovalDate: z.string().nullable().openapi({
      description: 'IMPORTED only — the real-world date the scheme itself approved this budget.',
      example: '2026-05-12',
    }),
    externalApprovalReference: z.string().nullable(),
    createdByUserId: z.string().nullable(),
    approvedByUserId: z.string().nullable(),
    approvedAt: z.string().datetime().nullable(),
    activatedAt: z.string().datetime().nullable(),
    supersededAt: z.string().datetime().nullable(),
    revisionOfBudgetId: z.string().nullable(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    totalBudgetedRevenue: z.string().openapi({
      description:
        'M16.2.1 — SUM(lines.plannedAmount) where lineType = REVENUE. Always derived, never a ' +
        'stored column. Replaces the removed `totalBudget` field (no deprecated alias — see the ' +
        'M16.2.1 ADR).',
      example: '42000.00',
    }),
    totalBudgetedExpenditure: z.string().openapi({
      description: 'SUM(lines.plannedAmount) where lineType = EXPENDITURE.',
      example: '58400.00',
    }),
    budgetedSurplusDeficit: z.string().openapi({
      description:
        'totalBudgetedRevenue - totalBudgetedExpenditure. TRANSFER/RESERVE_CONTRIBUTION/OTHER ' +
        'lines are excluded from this headline figure (reported per-line only) until a full ' +
        'funding bridge ships — see FIN-007.',
      example: '-16400.00',
    }),
    totalsByFund: z.array(financialBudgetFundTotalSchema),
    lines: z.array(financialBudgetLineSchema),
  }),
);

export const financialBudgetListSchema = registry.register(
  'FinancialBudgetList',
  z.object({ items: z.array(financialBudgetSchema) }),
);

export const accountClassificationEnumSchema = z.enum([
  'ASSET',
  'LIABILITY',
  'EQUITY',
  'INCOME',
  'EXPENSE',
]);

export const accountingAccountSchema = registry.register(
  'AccountingAccount',
  z.object({
    id: z.string(),
    publicReference: z.string().openapi({ example: 'ACC-K7M4Q2' }),
    code: z.string().openapi({ example: '159100' }),
    name: z.string().openapi({ example: 'Insurance--Premiums' }),
    description: z.string().nullable(),
    classification: accountClassificationEnumSchema,
    parentAccountId: z.string().nullable(),
    restrictedToFundId: z.string().nullable().openapi({
      description: 'Null = usable against any fund — see the M16.2.1 ADR (D2).',
    }),
    restrictedToFundName: z.string().nullable(),
    isActive: z.boolean().openapi({
      description: 'Accounts are deactivated, never deleted — see the Chart of Accounts ADR.',
    }),
    externalCode: z.string().nullable(),
    sourceTemplateLineId: z.string().nullable(),
    sourceImportBatchId: z.string().nullable(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  }),
);

export const accountingAccountListSchema = registry.register(
  'AccountingAccountList',
  z.object({ items: z.array(accountingAccountSchema) }),
);

const accountImportRowSchema = z.object({
  rowNumber: z.number().int(),
  code: z.string(),
  name: z.string(),
  codeType: z.string().nullable(),
  suggestedClassification: accountClassificationEnumSchema.nullable(),
  suggestionConfidence: z.enum(['explicit', 'heuristic', 'none']).openapi({
    description:
      'explicit = stated in the file’s own Code type column; heuristic = a non-authoritative ' +
      'name-keyword guess that must be confirmed; none = no suggestion, a classification must be ' +
      'supplied via rowClassifications before this row can be applied.',
  }),
  resolvedClassification: accountClassificationEnumSchema.nullable(),
  status: z.enum(['READY', 'WARNING', 'ERROR']),
  issues: z.array(z.string()),
});

export const accountImportPreviewSchema = registry.register(
  'AccountImportPreview',
  z.object({
    fileName: z.string().nullable(),
    totalRows: z.number().int(),
    readyCount: z.number().int(),
    warningCount: z.number().int(),
    errorCount: z.number().int(),
    rows: z.array(accountImportRowSchema),
  }),
);

export const accountImportApplyResultSchema = registry.register(
  'AccountImportApplyResult',
  z.object({
    batch: z.object({
      id: z.string(),
      publicReference: z.string().openapi({ example: 'IMP-K7M4Q2' }),
      totalRows: z.number().int(),
      createdCount: z.number().int(),
      skippedCount: z.number().int(),
    }),
    accounts: z.array(accountingAccountSchema),
  }),
);

export const accountingPeriodSchema = registry.register(
  'AccountingPeriod',
  z.object({
    id: z.string(),
    publicReference: z.string().openapi({ example: 'PER-K7M4Q2' }),
    startDate: z.string().openapi({ example: '2026-07-01' }),
    endDate: z.string().openapi({ example: '2027-06-30' }),
    status: z.enum(['OPEN', 'CLOSED']),
    closedByUserId: z.string().nullable(),
    closedAt: z.string().datetime().nullable(),
    reopenedByUserId: z.string().nullable(),
    reopenedAt: z.string().datetime().nullable(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  }),
);

export const suggestedAccountingPeriodSchema = registry.register(
  'SuggestedAccountingPeriod',
  z.object({
    startDate: z.string().nullable().openapi({ example: '2026-07-01' }),
    endDate: z.string().nullable().openapi({ example: '2027-06-30' }),
    status: z.enum(['NOT_ENOUGH_INFO', 'MISSING', 'OPEN', 'CLOSED', 'CONFLICT']),
    existingPeriodId: z.string().nullable(),
    conflictDetail: z.string().nullable(),
  }),
);

export const accountingPeriodListSchema = registry.register(
  'AccountingPeriodList',
  z.object({ items: z.array(accountingPeriodSchema) }),
);

const postingRoleEnumSchema = z.enum([
  'FUND_CASH',
  'LOT_LEVY_RECEIVABLE',
  'LEVY_INCOME',
  'UNAPPLIED_CASH',
  'ACCOUNTS_PAYABLE',
  'GST_PAYABLE',
  'GST_RECEIVABLE',
  'SUSPENSE',
  'OPENING_BALANCE_EQUITY',
  'INTER_FUND_TRANSFER',
]);

export const postingProfileRuleSchema = registry.register(
  'PostingProfileRule',
  z.object({
    id: z.string(),
    role: postingRoleEnumSchema,
    financialFundId: z.string().nullable().openapi({
      description: 'Null = applies regardless of fund context.',
    }),
    accountId: z.string(),
    accountCode: z.string(),
    accountName: z.string(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  }),
);

export const postingProfileRuleListSchema = registry.register(
  'PostingProfileRuleList',
  z.object({ items: z.array(postingProfileRuleSchema) }),
);

const journalLineSchema = z.object({
  id: z.string(),
  accountId: z.string(),
  accountCode: z.string(),
  accountName: z.string(),
  financialFundId: z.string(),
  fundName: z.string(),
  debit: z.string().openapi({ example: '500.00' }),
  credit: z.string().openapi({ example: '0.00' }),
  lineNarration: z.string().nullable(),
  sortOrder: z.number().int(),
});

export const journalEntrySchema = registry.register(
  'JournalEntry',
  z.object({
    id: z.string(),
    publicReference: z.string().openapi({ example: 'JRN-K7M4Q2' }),
    accountingPeriodId: z.string(),
    effectiveDate: z.string().openapi({ example: '2026-10-20' }),
    postedAt: z.string().datetime(),
    currencyCode: z.string().openapi({ example: 'AUD' }),
    sourceType: z.string().openapi({ example: 'MANUAL' }),
    sourceId: z.string(),
    sourceEventVersion: z.number().int(),
    narration: z.string(),
    postedByUserId: z.string(),
    reversalOfJournalId: z.string().nullable(),
    reversalReason: z.string().nullable(),
    totalDebit: z.string().openapi({
      description: 'SUM(lines.debit) — always derived, never a stored column. Equal to SUM(lines.credit).',
      example: '500.00',
    }),
    lines: z.array(journalLineSchema),
  }),
);

export const journalEntryListSchema = registry.register(
  'JournalEntryList',
  z.object({ items: z.array(journalEntrySchema) }),
);

export const trialBalanceRowSchema = z.object({
  accountId: z.string(),
  accountCode: z.string(),
  accountName: z.string(),
  classification: z.string(),
  totalDebit: z.string(),
  totalCredit: z.string(),
  netBalance: z.string().openapi({
    description: 'Signed, debit-positive. Kept for callers relying on the raw figure.',
  }),
  presentedSide: z.enum(['DEBIT', 'CREDIT']).openapi({
    description: 'Conventional trial-balance presentation: which column this balance sits under.',
  }),
  presentedBalance: z.string().openapi({
    description: 'Always non-negative — the magnitude to show under presentedSide\'s column.',
    example: '1200.00',
  }),
});

export const trialBalanceListSchema = registry.register(
  'TrialBalanceList',
  z.object({ items: z.array(trialBalanceRowSchema) }),
);

const levyInstallmentSchema = z.object({
  id: z.string(),
  installmentNumber: z.number().int().openapi({ description: '1-based — sortOrder + 1.', example: 1 }),
  dueDate: z.string().openapi({ example: '2026-10-01' }),
  amount: z.string().openapi({ example: '10000.00' }),
  status: z.enum(['PENDING', 'ISSUED', 'REVERSED']).openapi({
    description: 'ADR-024 — this instalment\'s own issuance state, independent of its siblings.',
  }),
  issuedByUserId: z.string().nullable(),
  issuedAt: z.string().datetime().nullable(),
  journalEntryId: z.string().nullable().openapi({
    description: 'The journal THIS instalment\'s issuance produced — null until ISSUED.',
  }),
  reversedByUserId: z.string().nullable(),
  reversedAt: z.string().datetime().nullable(),
  reversalReason: z.string().nullable(),
  sortOrder: z.number().int(),
});

export const levyScheduleSchema = registry.register(
  'LevySchedule',
  z.object({
    id: z.string(),
    publicReference: z.string().openapi({ example: 'LEVY-K7M4Q2' }),
    financialFundId: z.string(),
    fundName: z.string(),
    financialBudgetId: z.string().nullable(),
    kind: z.enum(['REGULAR', 'SPECIAL']),
    name: z.string(),
    totalAmount: z.string().openapi({ example: '40000.00' }),
    status: z.enum(['DRAFT', 'APPROVED', 'PARTIALLY_ISSUED', 'ISSUED', 'CANCELLED', 'REVERSED']).openapi({
      description:
        'Derived from the instalments\' own statuses (ADR-024) — PARTIALLY_ISSUED: some issued, ' +
        'some not; ISSUED: every instalment issued; REVERSED: legacy pre-ADR-024 whole-schedule ' +
        'reversal only, never reached by new issuance.',
    }),
    rationale: z.string().nullable(),
    externalApprovalDate: z.string().nullable(),
    externalApprovalReference: z.string().nullable(),
    createdByUserId: z.string().nullable(),
    approvedByUserId: z.string().nullable(),
    approvedAt: z.string().datetime().nullable(),
    issuedByUserId: z.string().nullable().openapi({
      description: 'Legacy pre-ADR-024 whole-schedule issuance only — see each instalment instead.',
    }),
    issuedAt: z.string().datetime().nullable(),
    journalEntryId: z.string().nullable().openapi({
      description: 'Legacy pre-ADR-024 whole-schedule issuance only — see each instalment\'s own journalEntryId.',
    }),
    cancelledByUserId: z.string().nullable(),
    cancelledAt: z.string().datetime().nullable(),
    cancelReason: z.string().nullable(),
    reversedByUserId: z.string().nullable(),
    reversedAt: z.string().datetime().nullable(),
    reversalReason: z.string().nullable(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    installments: z.array(levyInstallmentSchema),
  }),
);

export const levyScheduleListSchema = registry.register(
  'LevyScheduleList',
  z.object({ items: z.array(levyScheduleSchema) }),
);

export const lotAllocationPreviewRowSchema = z.object({
  spaceId: z.string(),
  spaceName: z.string(),
  lotNumber: z.string().nullable(),
  entitlementValue: z.string(),
  installments: z.array(
    z.object({
      levyInstallmentId: z.string(),
      dueDate: z.string(),
      amount: z.string(),
    }),
  ),
  total: z.string(),
});

export const lotAllocationPreviewListSchema = registry.register(
  'LotAllocationPreviewList',
  z.object({ items: z.array(lotAllocationPreviewRowSchema) }),
);

export const lotLevyChargeSchema = registry.register(
  'LotLevyCharge',
  z.object({
    id: z.string(),
    publicReference: z.string().openapi({ example: 'LVC-K7M4Q2' }),
    levyScheduleId: z.string(),
    levyScheduleName: z.string(),
    levyInstallmentId: z.string(),
    installmentNumber: z.number().int().openapi({ example: 1 }),
    dueDate: z.string().openapi({ example: '2026-10-15' }),
    spaceId: z.string(),
    lotLabel: z.string().openapi({
      description: 'Human-readable lot identifier (lotNumber, else space code/name) — never the raw spaceId.',
      example: 'Lot 12',
    }),
    ownerName: z.string().nullable().openapi({
      description:
        'Present only when the caller independently holds people.view on top of financials.view; ' +
        'null otherwise, or if the lot has no recorded OWNER membership.',
    }),
    financialFundId: z.string(),
    fundName: z.string(),
    amount: z.string(),
    effectiveAmount: z.string().openapi({
      description: 'amount + SUM(adjustments) — derived fresh, never stored.',
    }),
    status: z.enum(['ISSUED', 'PART_PAID', 'PAID', 'OVERDUE', 'CANCELLED']),
    createdAt: z.string().datetime(),
  }),
);

export const lotLevyChargeListSchema = registry.register(
  'LotLevyChargeList',
  z.object({ items: z.array(lotLevyChargeSchema) }),
);

export const levyAdjustmentSchema = registry.register(
  'LevyAdjustment',
  z.object({
    id: z.string(),
    publicReference: z.string().openapi({ example: 'LVA-K7M4Q2' }),
    lotLevyChargeId: z.string(),
    amount: z.string(),
    reason: z.string(),
    journalEntryId: z.string(),
    createdByUserId: z.string(),
    createdAt: z.string().datetime(),
  }),
);

// --- M16.4 — Lot Ledger & Owner Financial Accounts ---

export const lotLedgerRowTypeSchema = z.enum([
  'OPENING_POSITION',
  'REGULAR_LEVY_CHARGE',
  'SPECIAL_LEVY_CHARGE',
  'LEVY_REVERSAL',
  'LEVY_ADJUSTMENT',
  'RECEIPT',
  'RECEIPT_REVERSAL',
  'PAYMENT_ALLOCATION',
]);

export const lotLedgerRowSchema = registry.register(
  'LotLedgerRow',
  z.object({
    id: z.string().openapi({ description: 'Stable, derived row id — not a standalone persisted record.' }),
    date: z.string().openapi({ example: '2026-10-15' }),
    postedAt: z.string().datetime(),
    type: lotLedgerRowTypeSchema,
    description: z.string(),
    financialFundId: z.string().nullable().openapi({
      description: 'Null for the opening-position row — LotOpeningPosition carries no fund attribution.',
    }),
    fundName: z.string().nullable(),
    debit: z.string(),
    credit: z.string(),
    runningBalance: z.string().openapi({
      description: 'Computed over this lot\'s complete chronological row set, never per-page.',
    }),
    sourceReference: z.string().nullable(),
    levyScheduleId: z.string().nullable(),
    levyScheduleName: z.string().nullable(),
    levyInstallmentId: z.string().nullable(),
    installmentNumber: z.number().int().nullable(),
    reversalOfSourceReference: z.string().nullable(),
    reversalReason: z.string().nullable(),
    createdByUserId: z.string().nullable(),
  }),
);

export const lotOpeningPositionViewSchema = registry.register(
  'LotOpeningPositionView',
  z.object({
    recorded: z.boolean(),
    amountOwing: z.string(),
    creditBalance: z.string(),
    net: z.string().openapi({ description: 'amountOwing - creditBalance.' }),
    asOfDate: z.string().nullable(),
    fundAttributed: z.literal(false),
  }),
);

export const lotFundBreakdownEntrySchema = registry.register(
  'LotFundBreakdownEntry',
  z.object({
    financialFundId: z.string(),
    fundName: z.string(),
    totalIssuedLevyCharges: z.string(),
    totalReversedCharges: z.string(),
    totalAdjustments: z.string(),
    totalReceipts: z.string().openapi({
      description: 'Already netted into netBalance — never double-counted against PAYMENT_ALLOCATION rows (M16.5).',
    }),
    netBalance: z.string(),
  }),
);

export const lotFinancialAccountSchema = registry.register(
  'LotFinancialAccount',
  z.object({
    spaceId: z.string(),
    propertyId: z.string(),
    lotLabel: z.string(),
    ownerName: z.string().nullable().openapi({
      description: 'Present only when the caller independently holds people.view on top of financials.view.',
    }),
    currencyCode: z.string().nullable(),
    financialYearStartDate: z.string().nullable(),
    financialYearEndDate: z.string().nullable(),
    openingPosition: lotOpeningPositionViewSchema,
    totalIssuedLevyCharges: z.string(),
    totalReversedCharges: z.string(),
    totalAdjustments: z.string(),
    totalReceipts: z.string().openapi({ description: 'Sum of non-reversed Receipt amounts (M16.5), regardless of allocation status.' }),
    totalUnapplied: z.string().openapi({
      description: 'totalReceipts minus applied allocations — an honest advance/credit balance, never force-allocated (M16.5).',
    }),
    currentBalance: z.string(),
    balanceClassification: z.enum(['AMOUNT_OWING', 'CREDIT', 'SETTLED']),
    fundBreakdown: z.array(lotFundBreakdownEntrySchema),
    lastActivity: z
      .object({ date: z.string(), description: z.string(), type: lotLedgerRowTypeSchema })
      .nullable(),
  }),
);

export const lotLedgerPageSchema = registry.register(
  'LotLedgerPage',
  z.object({
    items: z.array(lotLedgerRowSchema),
    page: z.number().int(),
    pageSize: z.number().int(),
    total: z.number().int(),
    ownerName: z.string().nullable(),
    lotLabel: z.string(),
  }),
);

export const lotStatementSchema = registry.register(
  'LotStatement',
  z.object({
    spaceId: z.string(),
    propertyId: z.string(),
    propertyName: z.string(),
    strataPlanNumber: z.string().nullable(),
    lotLabel: z.string(),
    ownerName: z.string().nullable(),
    currencyCode: z.string().nullable(),
    periodStartDate: z.string(),
    periodEndDate: z.string(),
    openingBalance: z.string(),
    movements: z.array(lotLedgerRowSchema),
    totalDebits: z.string(),
    totalCredits: z.string(),
    closingBalance: z.string(),
    generatedAt: z.string().datetime(),
  }),
);

// --- M16.5 — Receipts & Payment Allocation ---

export const receiptPaymentMethodSchema = z.enum(['BANK_TRANSFER', 'CASH', 'CHEQUE', 'OTHER']);
export const receiptStatusSchema = z.enum(['RECORDED', 'REVERSED']);
export const paymentAllocationStatusSchema = z.enum(['APPLIED', 'REVERSED']);

export const paymentAllocationViewSchema = registry.register(
  'PaymentAllocationView',
  z.object({
    id: z.string(),
    publicReference: z.string().openapi({ example: 'PAL-9F3K2L' }),
    receiptId: z.string(),
    receiptPublicReference: z.string(),
    lotLevyChargeId: z.string(),
    lotLevyChargePublicReference: z.string(),
    amount: z.string(),
    status: paymentAllocationStatusSchema,
    journalEntryId: z.string(),
    reversedByUserId: z.string().nullable(),
    reversedAt: z.string().datetime().nullable(),
    reversalReason: z.string().nullable(),
    createdByUserId: z.string(),
    createdAt: z.string().datetime(),
  }),
);

export const receiptViewSchema = registry.register(
  'ReceiptView',
  z.object({
    id: z.string(),
    publicReference: z.string().openapi({ example: 'RCT-4H8D1Q' }),
    propertyId: z.string(),
    spaceId: z.string(),
    lotLabel: z.string(),
    ownerName: z.string().nullable().openapi({
      description: 'Present only when the caller independently holds people.view on top of financials.view.',
    }),
    financialFundId: z.string(),
    fundName: z.string(),
    destinationAccountId: z.string(),
    destinationAccountCode: z.string(),
    destinationAccountName: z.string(),
    amount: z.string(),
    appliedAmount: z.string().openapi({ description: 'Derived: sum of this receipt\'s APPLIED allocations.' }),
    unappliedAmount: z.string().openapi({ description: 'Derived: amount minus appliedAmount — the honest advance/credit balance.' }),
    currencyCode: z.string(),
    paymentMethod: receiptPaymentMethodSchema,
    paymentReference: z.string().nullable(),
    description: z.string().nullable(),
    receiptDate: z.string().openapi({ example: '2026-10-15' }),
    postingDate: z.string().openapi({ example: '2026-10-15' }),
    externalBankReference: z.string().nullable().openapi({
      description: 'A supplied reference only — recording a receipt never implies it is bank-reconciled.',
    }),
    status: receiptStatusSchema,
    journalEntryId: z.string(),
    allocations: z.array(paymentAllocationViewSchema),
    reversedByUserId: z.string().nullable(),
    reversedAt: z.string().datetime().nullable(),
    reversalReason: z.string().nullable(),
    createdByUserId: z.string(),
    createdAt: z.string().datetime(),
  }),
);

export const receiptListSchema = registry.register(
  'ReceiptList',
  z.object({ items: z.array(receiptViewSchema) }),
);

// --- M16.6 — Arrears Management (ADR-027) ---

export const ageingBucketSchema = registry.register(
  'AgeingBucket',
  z.enum(['CURRENT', 'DAYS_1_30', 'DAYS_31_60', 'DAYS_61_90', 'DAYS_90_PLUS']),
);

export const collectionCaseStatusSchema = z.enum([
  'OPEN',
  'IN_PROGRESS',
  'AWAITING_PAYMENT',
  'ESCALATED',
  'RESOLVED',
  'CLOSED',
]);

export const paymentReminderStatusSchema = z.enum([
  'DRAFT',
  'CANCELLED',
  'SENT',
  'FAILED',
  'READY_FOR_REVIEW',
  'APPROVED',
  'QUEUED',
  'SENDING',
  'DELIVERED',
  'SUPPRESSED',
  'QUARANTINED',
]);

export const chargeArrearsViewSchema = registry.register(
  'ChargeArrearsView',
  z.object({
    lotLevyChargeId: z.string(),
    publicReference: z.string().openapi({ example: 'LVC-7F2K9' }),
    levyScheduleId: z.string(),
    levyScheduleName: z.string(),
    levyInstallmentId: z.string(),
    dueDate: z.string().openapi({ example: '2026-10-15' }),
    financialFundId: z.string(),
    fundName: z.string(),
    originalAmount: z.string(),
    adjustmentsTotal: z.string(),
    effectiveAmount: z.string(),
    appliedAmount: z.string(),
    outstandingAmount: z.string(),
    isOverdue: z.boolean(),
    daysOverdue: z.number().int(),
    ageingBucket: ageingBucketSchema,
  }),
);

export const lotArrearsSummarySchema = registry.register(
  'LotArrearsSummary',
  z.object({
    spaceId: z.string(),
    lotLabel: z.string(),
    ownerName: z.string().nullable().openapi({
      description: 'Present only when the caller independently holds people.view on top of financials.view.',
    }),
    financialFundId: z.string().nullable(),
    totalOutstanding: z.string(),
    totalOverdue: z.string(),
    oldestDueDate: z.string().nullable(),
    maxDaysOverdue: z.number().int(),
    ageingBucket: ageingBucketSchema.nullable(),
    unappliedCredits: z.string().openapi({
      description: 'Never netted into totalOverdue/totalOutstanding — an honest advance, never force-allocated.',
    }),
    collectionStatus: z.union([collectionCaseStatusSchema, z.literal('NONE')]),
    collectionCaseId: z.string().nullable(),
    lastActivityAt: z.string().nullable(),
  }),
);

export const arrearsRegisterSchema = registry.register(
  'ArrearsRegister',
  z.object({ items: z.array(lotArrearsSummarySchema) }),
);

export const arrearsSummarySchema = registry.register(
  'ArrearsSummary',
  z.object({
    propertyId: z.string(),
    asOfDate: z.string().openapi({ example: '2026-10-21' }),
    currencyCode: z.string().nullable(),
    totalOverdue: z.string(),
    totalCurrentOutstanding: z.string(),
    totalUnappliedCredits: z.string(),
    lotsInArrearsCount: z.number().int(),
    ageingBuckets: z.record(ageingBucketSchema, z.string()),
    overdueByFund: z.array(z.object({ financialFundId: z.string(), fundName: z.string(), totalOverdue: z.string() })),
  }),
);

export const openingBalanceArrearsSchema = registry.register(
  'OpeningBalanceArrears',
  z.object({
    amountOwing: z.string(),
    creditBalance: z.string(),
    asOfDate: z.string(),
    ageingBucket: z.literal('UNKNOWN').openapi({
      description: 'M16.1 opening balances carry no original levy due date — never fabricated, never aged.',
    }),
  }),
);

export const lotArrearsDetailSchema = registry.register(
  'LotArrearsDetail',
  z.object({
    spaceId: z.string(),
    propertyId: z.string(),
    lotLabel: z.string(),
    ownerName: z.string().nullable(),
    asOfDate: z.string(),
    totalOutstanding: z.string(),
    totalOverdue: z.string(),
    unappliedCredits: z.string(),
    charges: z.array(chargeArrearsViewSchema),
    openingPosition: openingBalanceArrearsSchema.nullable(),
    receipts: z.array(
      z.object({
        id: z.string(),
        publicReference: z.string(),
        amount: z.string(),
        status: z.string(),
        receiptDate: z.string(),
        allocations: z.array(
          z.object({
            id: z.string(),
            publicReference: z.string(),
            lotLevyChargePublicReference: z.string(),
            amount: z.string(),
            status: z.string(),
          }),
        ),
      }),
    ),
    collectionCases: z.array(
      z.object({
        id: z.string(),
        publicReference: z.string(),
        status: collectionCaseStatusSchema,
        assignedToUserId: z.string().nullable(),
        nextFollowUpDate: z.string().nullable(),
        openedAt: z.string().datetime(),
        closedAt: z.string().datetime().nullable(),
        closeReason: z.string().nullable(),
        notes: z.array(
          z.object({
            id: z.string(),
            body: z.string(),
            contactAttempted: z.boolean(),
            contactMethod: z.string().nullable(),
            createdByUserId: z.string(),
            createdAt: z.string().datetime(),
          }),
        ),
        reminders: z.array(
          z.object({
            id: z.string(),
            publicReference: z.string(),
            status: paymentReminderStatusSchema,
            asOfDate: z.string(),
            totalAmountOwing: z.string(),
            generatedAt: z.string().datetime(),
          }),
        ),
      }),
    ),
  }),
);

export const collectionCaseSchema = registry.register(
  'CollectionCase',
  z.object({
    id: z.string(),
    publicReference: z.string().openapi({ example: 'COL-3SB5FG' }),
    organisationId: z.string(),
    propertyId: z.string(),
    spaceId: z.string(),
    status: collectionCaseStatusSchema,
    assignedToUserId: z.string().nullable(),
    nextFollowUpDate: z.string().datetime().nullable(),
    openedByUserId: z.string(),
    openedAt: z.string().datetime(),
    closedByUserId: z.string().nullable(),
    closedAt: z.string().datetime().nullable(),
    closeReason: z.string().nullable(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  }),
);

export const collectionNoteSchema = registry.register(
  'CollectionNote',
  z.object({
    id: z.string(),
    collectionCaseId: z.string(),
    organisationId: z.string(),
    propertyId: z.string(),
    body: z.string(),
    contactAttempted: z.boolean(),
    contactMethod: z.string().nullable(),
    createdByUserId: z.string(),
    createdAt: z.string().datetime(),
  }),
);

export const paymentReminderSchema = registry.register(
  'PaymentReminder',
  z.object({
    id: z.string(),
    publicReference: z.string().openapi({ example: 'PRM-2C7Q2M' }),
    organisationId: z.string(),
    propertyId: z.string(),
    spaceId: z.string(),
    collectionCaseId: z.string().nullable(),
    status: paymentReminderStatusSchema,
    asOfDate: z.string(),
    totalAmountOwing: z.string(),
    currencyCode: z.string(),
    content: z.record(z.string(), z.unknown()).openapi({
      description: 'A point-in-time snapshot for preview/print only — never read back as current arrears truth.',
    }),
    generatedByUserId: z.string(),
    generatedAt: z.string().datetime(),
    cancelledByUserId: z.string().nullable(),
    cancelledAt: z.string().datetime().nullable(),
  }),
);

export const contactSummarySchema = registry.register(
  'ContactSummary',
  z.object({
    id: z.string(),
    firstName: z.string(),
    lastName: z.string(),
    email: z.string().email(),
    phone: z.string().nullable(),
    status: z.enum(['ACTIVE', 'INACTIVE']),
  }),
);

export const membershipSchema = registry.register(
  'PropertyMembership',
  z.object({
    id: z.string(),
    propertyId: z.string(),
    spaceId: z.string().nullable(),
    contactId: z.string(),
    role: z.string().openapi({
      example: 'PROPERTY_MANAGER',
      description:
        'A PropertyRole value, e.g. OWNER_REPRESENTATIVE, PROPERTY_MANAGER, TENANT, RESIDENT.',
    }),
    startDate: z.string().datetime(),
    endDate: z.string().datetime().nullable(),
    status: z.enum(['ACTIVE', 'ENDED']),
    contact: contactSummarySchema.optional(),
  }),
);

export const maintenanceRequestSchema = registry.register(
  'MaintenanceRequest',
  z.object({
    id: z.string(),
    publicReference: z.string().openapi({ example: 'MR-P8X3DF' }),
    propertyId: z.string(),
    spaceId: z.string().nullable(),
    assignedToUserId: z.string().nullable().openapi({
      description: 'M1 — the staff member currently responsible for this job, if assigned.',
    }),
    title: z.string().openapi({ example: 'Leaking kitchen tap' }),
    description: z.string(),
    reportedOnBehalfOfName: z.string().nullable().openapi({
      description:
        'M1 — set only when a staff member logged this job on behalf of an owner, tenant, or ' +
        'external party rather than reporting it themselves.',
    }),
    reportedOnBehalfOfContact: z.string().nullable(),
    siteContactName: z.string().nullable().openapi({
      description:
        'M6 final remediation — staff-entered site contact for contractor attendance (first prefill source ' +
        'for formal issuance). Always null for a caller without `work_orders.view` on this property.',
    }),
    siteAccessInstructions: z.string().nullable().openapi({
      description: 'Same visibility as siteContactName. Never alarm codes, key-safe codes or passwords.',
    }),
    category: z.string().openapi({ example: 'PLUMBING' }),
    priority: z.enum(['LOW', 'MEDIUM', 'HIGH', 'URGENT']),
    status: z
      .enum(['NEW', 'UNDER_REVIEW', 'IN_PROGRESS', 'RESOLVED', 'CLOSED', 'CANCELLED', 'REJECTED'])
      .openapi({ description: 'See User & Operational Workflows → Maintenance Management.' }),
    procurementPath: z
      .enum(['DIRECT_WORK', 'REQUEST_QUOTES', 'EMERGENCY_WORK'])
      .nullable()
      .openapi({
        description: 'Null until “Arrange work” is chosen; null forever for pre-M11 requests.',
      }),
    reportedAt: z.string().datetime(),
    resolvedAt: z.string().datetime().nullable(),
    closedAt: z.string().datetime().nullable(),
    financialFundId: z.string().nullable().openapi({
      description:
        'M2 — null unless financially allocated. Stripped (always null) for a caller without ' +
        '`financials.view` on this property, even one who can otherwise see this request.',
    }),
    expenseAccountId: z.string().nullable(),
    financialBudgetLineId: z.string().nullable().openapi({
      description: 'Null when allocated to a bare fund/account with no approved budget yet.',
    }),
    rejectionReason: z.string().nullable().openapi({
      description: 'M4 — set only via the dedicated reject action; null otherwise.',
    }),
    rejectedAt: z.string().datetime().nullable(),
    rejectedByUserId: z.string().nullable(),
    estimatedExpenditure: z.string().nullable().openapi({ example: '450.00' }),
    // Resident (reporter, no operational access) view only — plain progress
    // facts, never contractor, cost, invoice or evidence data (M7 §18.5).
    residentWorkOrderStatus: z.string().nullable().optional().openapi({ description: 'Resident view only — plain-language work progress label.' }),
    workOrderCompletedAt: z.string().datetime().nullable().optional().openapi({ description: 'M7 — resident view only: when the work was accepted as complete.' }),
    completionFeedbackRequested: z.boolean().optional().openapi({
      description: 'M7 — resident view only: true when the reporter may submit completion feedback now.',
    }),
    completionFeedback: z
      .object({ rating: z.number().int(), comment: z.string().nullable(), createdAt: z.string().datetime() })
      .nullable()
      .optional()
      .openapi({ description: 'M7 — resident view only: the reporter’s own feedback.' }),
    ...timestamps,
  }),
);

export const purchaseCommitmentEventSchema = registry.register(
  'PurchaseCommitmentEvent',
  z.object({
    id: z.string(),
    eventType: z.enum([
      'CREATED',
      'ADJUSTED',
      'CONSUMED',
      'RELEASED',
      'CANCELLED',
      'OVERRIDE_APPLIED',
      // M7 (ADR-036)
      'CONSUMPTION_REVERSED',
      'REOPENED',
    ]),
    amount: z.string().openapi({ description: 'Signed delta — see the model’s own doc comment.' }),
    reason: z.string().nullable(),
    sourceType: z.string().openapi({
      description:
        'What produced the event: MANUAL, WORK_ORDER_ISSUANCE, LEGACY_RECONCILIATION, WORK_ORDER_VARIATION, ' +
        'WORK_ORDER_CANCELLATION (or a future M7 invoice source).',
    }),
    performedByUserId: z.string().nullable(),
    createdAt: z.string().datetime(),
  }),
);

export const purchaseCommitmentSchema = registry.register(
  'PurchaseCommitment',
  z.object({
    id: z.string(),
    publicReference: z.string().openapi({ example: 'PCOM-K7M4Q2' }),
    propertyId: z.string(),
    workOrderId: z.string(),
    financialFundId: z.string(),
    financialBudgetLineId: z.string().nullable(),
    originalCommittedAmount: z.string(),
    committedAmount: z.string(),
    consumedAmount: z.string(),
    releasedAmount: z.string(),
    outstandingAmount: z.string().openapi({
      description: 'committedAmount - consumedAmount - releasedAmount. Never stored; computed.',
    }),
    status: z.enum(['OPEN', 'CLOSED', 'CANCELLED']),
    origin: z.enum(['MANUAL', 'WORK_ORDER_ISSUANCE']).openapi({
      description: 'M6 final remediation — rows created before the field existed were backfilled MANUAL.',
    }),
    valuationBasis: z.enum(['GST_INCLUSIVE', 'GST_EXCLUSIVE']).openapi({
      description:
        'M7 (ADR-035 §4) — the budget valuation basis of every amount. Pre-M7 rows were backfilled ' +
        'GST_INCLUSIVE (what M6 committed). Issuance on a GST-registered scheme creates GST_EXCLUSIVE.',
    }),
    lifecycleManaged: z.boolean().openapi({
      description:
        'True when the work order is maintenance-linked or origin = WORK_ORDER_ISSUANCE: manual ' +
        'adjust/consume/release/cancel are refused (409); changes come only from issuance, authorised ' +
        'variations, the cancellation obligation assessment, or M7 invoice matching.',
    }),
    currencyCode: z.string(),
    overBudgetWarning: z.boolean().openapi({
      description: 'True only on the response to the action that caused it — never persisted.',
    }),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    events: z.array(purchaseCommitmentEventSchema).optional(),
  }),
);

export const budgetAvailabilitySchema = registry.register(
  'BudgetAvailability',
  z.union([
    z.object({ noAllocation: z.literal(true) }).openapi({
      description: 'No financialBudgetLineId has been allocated to this request yet.',
    }),
    z.object({ noApprovedBudget: z.literal(true) }).openapi({
      description: 'A budget line was never chosen, or the property has no approved budget — ' +
        'never a misleading $0 available.',
    }),
    z.object({
      financialBudgetLineId: z.string(),
      financialFundId: z.string(),
      accountId: z.string().nullable(),
      plannedAmount: z.string(),
      actual: z.string().openapi({
        description:
          'Net posted GL movement on this line’s own account for its budget’s financial year ' +
          '(accrual basis — an approved-but-unpaid SupplierInvoice counts; a later payment never ' +
          'double-counts).',
      }),
      outstandingCommitments: z.string(),
      available: z.string().openapi({
        description:
          'plannedAmount - actual - outstandingCommitments. An AVAILABLE BUDGET figure, never ' +
          'available cash.',
      }),
    }),
  ]),
);

export const contractorSchema = registry.register(
  'Contractor',
  z.object({
    id: z.string(),
    name: z.string().openapi({ example: 'Acme Plumbing Services' }),
    companyName: z.string().nullable(),
    email: z.string().email(),
    phone: z.string().nullable(),
    status: z.enum(['ACTIVE', 'INACTIVE']),
    tradeTypes: z.array(z.string()),
    tradeCategories: z.array(z.string()).openapi({
      description: 'MaintenanceCategory values this contractor is classified under.',
    }),
    serviceArea: z.string().nullable().openapi({
      description: 'M4 — free text; filtering is a best-effort substring match, not a geo system.',
    }),
    businessNumber: z.string().nullable(),
  }),
);

export const contractorEligibilitySchema = registry.register(
  'ContractorEligibility',
  z.object({
    eligible: z.boolean(),
    reasons: z
      .array(
        z.object({
          code: z.string().openapi({ example: 'MISSING_REQUIRED_CREDENTIAL' }),
          message: z.string(),
        }),
      )
      .openapi({ description: 'Empty when eligible is true.' }),
  }),
);

export const contractorQuoteSchema = registry.register(
  'ContractorQuote',
  z.object({
    id: z.string(),
    workOrderId: z.string().nullable(),
    quoteRoundId: z.string().nullable(),
    contractorId: z.string(),
    amount: z.string().nullable().openapi({ example: '1250.00' }),
    amountExclGst: z.string().nullable().openapi({
      description: 'M4 — additive breakout; amount keeps its existing (total) meaning.',
    }),
    gstAmount: z.string().nullable(),
    quotationReference: z.string().nullable(),
    quotationDate: z.string().datetime().nullable().openapi({
      description: 'M4 — the date the contractor’s own document is dated, distinct from submittedAt.',
    }),
    validUntil: z.string().datetime().nullable(),
    managerNotes: z.string().nullable(),
    previousQuoteId: z.string().nullable().openapi({
      description: 'M4 — set on a revision row, pointing back at the quote it superseded.',
    }),
    supersededAt: z.string().datetime().nullable(),
    currencyCode: z.string().openapi({ example: 'AUD' }),
    description: z.string().nullable(),
    status: z.enum([
      'REQUESTED',
      'SUBMITTED',
      'DECLINED',
      'WITHDRAWN',
      'SELECTED',
      'APPROVED',
      'REJECTED',
      'SUPERSEDED',
    ]),
    source: z.enum(['MANUAL', 'CONTRACTOR_PORTAL']),
    workflowMode: z
      .enum(['NONE', 'APPROVAL_ONLY', 'SIGNATURE_ONLY', 'APPROVAL_THEN_SIGNATURE'])
      .nullable(),
    requiredWorkflowMode: z
      .enum(['NONE', 'APPROVAL_ONLY', 'SIGNATURE_ONLY', 'APPROVAL_THEN_SIGNATURE'])
      .nullable()
      .openapi({ description: 'Resolved once from the Approval Policy; immutable afterwards.' }),
    approvalStatus: z.enum(['PENDING', 'APPROVED', 'REJECTED']).nullable(),
    signatureStatus: z.enum(['PENDING', 'SIGNED', 'DECLINED']).nullable(),
    submittedAt: z.string().datetime().nullable(),
    selectedAt: z.string().datetime().nullable(),
    ...timestamps,
  }),
);

export const quoteRoundSchema = registry.register(
  'QuoteRound',
  z.object({
    id: z.string(),
    publicReference: z.string().openapi({ example: 'RFQ-3H8L2M' }),
    propertyId: z.string(),
    maintenanceRequestId: z.string(),
    category: z.string(),
    title: z.string(),
    scopeDescription: z.string(),
    priority: z.enum(['LOW', 'MEDIUM', 'HIGH', 'URGENT']),
    currencyCode: z.string(),
    status: z.enum(['OPEN', 'CLOSED', 'AWARDED', 'CANCELLED']),
    awardedQuoteId: z.string().nullable(),
    awardedAt: z.string().datetime().nullable(),
    cancelledReason: z.string().nullable().openapi({
      description: 'M4 — structured reason, kept alongside the existing activity-log description.',
    }),
    comparisonNotes: z.string().nullable().openapi({
      description: 'M4 — the manager’s editable, pre-submission commentary draft.',
    }),
    comparisonNotesUpdatedAt: z.string().datetime().nullable(),
    comparisonNotesUpdatedByUserId: z.string().nullable(),
    followUpOfRoundId: z.string().nullable().openapi({
      description: 'M4 — set when this round was created via “request new quotes” after a prior ' +
        'round’s rejection; traceability only.',
    }),
    invitations: z
      .array(
        z.object({
          id: z.string(),
          contractorId: z.string(),
          quoteId: z.string().nullable(),
          lastReminderSentAt: z.string().datetime().nullable().optional(),
        }),
      )
      .optional(),
    quotes: z.array(contractorQuoteSchema).optional(),
    ...timestamps,
  }),
);

const workOrderContractorSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  companyName: z.string().nullable(),
  status: z.enum(['ACTIVE', 'INACTIVE']),
});

const workOrderQuoteSummarySchema = contractorQuoteSchema.extend({
  contractor: z.object({
    id: z.string(),
    name: z.string(),
    companyName: z.string().nullable(),
    email: z.string().email(),
  }),
});

export const workOrderSchema = registry.register(
  'WorkOrder',
  z.object({
    id: z.string(),
    publicReference: z.string().openapi({ example: 'WO-N6K2RT' }),
    propertyId: z.string(),
    spaceId: z.string().nullable(),
    maintenanceRequestId: z.string().nullable(),
    title: z.string(),
    description: z.string(),
    status: z.enum(['DRAFT', 'READY', 'ISSUED', 'SCHEDULED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED']),
    priority: z.enum(['LOW', 'MEDIUM', 'HIGH', 'URGENT']),
    scheduledAt: z.string().datetime().nullable(),
    startedAt: z.string().datetime().nullable(),
    completedAt: z.string().datetime().nullable(),
    estimatedCost: z.string().nullable().openapi({ example: '1250.00' }),
    actualCost: z.string().nullable(),
    currencyCode: z.string(),
    contractorId: z.string().nullable(),
    createdByUserId: z.string(),
    selectedQuoteId: z.string().nullable(),
    quoteRoundId: z.string().nullable(),
    issuedAt: z.string().datetime().nullable().openapi({
      description: 'M6 — set once, the moment status first becomes ISSUED.',
    }),
    issuedByUserId: z.string().nullable(),
    hasPurchaseCommitment: z.boolean().optional().openapi({
      description:
        'M6 final remediation — true when any purchase commitment (any status) exists for this work order; no amounts. ' +
        'Present on GET /work-orders, GET /work-orders/{id} and GET /work-orders/by-request/{maintenanceRequestId}. ' +
        'When true (or the work order is issued), cancelling also requires work_orders.issue.',
    }),
    issuedDocumentVersion: z.number().int().nullable().openapi({
      description:
        'Most recent WorkOrderIssuanceDocument.version for this work order, including a PENDING/FAILED revised version — ' +
        'see GET /work-orders/{id}/issuance/documents for currentVersion (latest GENERATED) vs pending/failed.',
    }),
    acknowledgedAt: z.string().datetime().nullable(),
    acknowledgedMethod: z.string().nullable().openapi({
      description: 'Manager-recorded fact (e.g. "verbal — phone call"), never inferred from delivery.',
    }),
    acknowledgedByUserId: z.string().nullable(),
    cancellationReason: z.string().nullable(),
    cancelledAt: z.string().datetime().nullable(),
    cancelledByUserId: z.string().nullable(),
    siteContactName: z.string().nullable(),
    siteAccessInstructions: z.string().nullable(),
    property: z.object({
      id: z.string(),
      publicReference: z.string(),
      name: z.string(),
      code: z.string(),
    }),
    space: z
      .object({ id: z.string(), publicReference: z.string(), name: z.string(), code: z.string() })
      .nullable(),
    maintenanceRequest: z
      .object({
        id: z.string(),
        publicReference: z.string(),
        title: z.string(),
        category: z.string(),
      })
      .nullable(),
    contractor: workOrderContractorSummarySchema.nullable(),
    createdBy: z.object({ id: z.string(), firstName: z.string(), lastName: z.string() }),
    quotes: z.array(workOrderQuoteSummarySchema),
    selectedQuote: workOrderQuoteSummarySchema.nullable(),
    quoteRound: z
      .object({
        id: z.string(),
        publicReference: z.string(),
        title: z.string(),
        dueAt: z.string().datetime().nullable(),
      })
      .nullable(),
    ...timestamps,
  }),
);

export const workOrderVariationSchema = registry.register(
  'WorkOrderVariation',
  z.object({
    id: z.string(),
    publicReference: z.string().openapi({ example: 'VAR-7Q2X9L' }),
    workOrderId: z.string(),
    description: z.string(),
    amountDelta: z.string().openapi({
      description: 'Decimal; may be negative (a reduction in scope/cost).',
      example: '350.00',
    }),
    amountDeltaExclGst: z.string().nullable().openapi({
      description: 'M7 (ADR-035 §4) — optional GST breakout; amountDeltaExclGst + gstAmountDelta = amountDelta.',
      example: '318.18',
    }),
    gstAmountDelta: z.string().nullable().openapi({ example: '31.82' }),
    currencyCode: z.string(),
    status: z.enum(['PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'CANCELLED']),
    workflowMode: z
      .enum(['NONE', 'APPROVAL_ONLY', 'SIGNATURE_ONLY', 'APPROVAL_THEN_SIGNATURE'])
      .nullable(),
    requiredWorkflowMode: z
      .enum(['NONE', 'APPROVAL_ONLY', 'SIGNATURE_ONLY', 'APPROVAL_THEN_SIGNATURE'])
      .nullable(),
    approvalStatus: z.enum(['PENDING', 'APPROVED', 'REJECTED']).nullable(),
    signatureStatus: z.enum(['PENDING', 'SIGNED', 'DECLINED']).nullable(),
    approvedAt: z.string().datetime().nullable(),
    rejectedAt: z.string().datetime().nullable(),
    cancelledAt: z.string().datetime().nullable(),
    ...timestamps,
  }),
);

export const commercialSummarySchema = registry.register(
  'WorkOrderCommercialSummary',
  z.object({
    originalAmount: z.string().openapi({ example: '1250.00' }),
    approvedVariationsTotal: z.string().openapi({
      description: 'Sum of APPROVED variations’ amountDelta only.',
      example: '350.00',
    }),
    authorisedTotal: z.string().openapi({
      description: 'originalAmount + approvedVariationsTotal, computed at read time.',
      example: '1600.00',
    }),
    currencyCode: z.string(),
    originalAmountExclGst: z.string().nullable().optional().openapi({
      description:
        'M7 (design §13.3) — the governing quote’s amountExclGst (null when it has no breakout, or ' +
        'estimatedCost no longer equals the quote amount).',
    }),
    approvedVariationsExclGst: z.string().nullable().optional().openapi({
      description: 'M7 — Σ approved variations’ amountDeltaExclGst; null when any lacks a breakout.',
    }),
    pendingVariationsExclGst: z.string().nullable().optional(),
    authorisedTotalExclGst: z.string().nullable().optional().openapi({
      description:
        'M7 — originalAmountExclGst + approvedVariationsExclGst; null when either is null. The amount a ' +
        'GST_EXCLUSIVE commitment is valued at.',
    }),
  }),
);

export const workOrderIssuanceDocumentContentSchema = registry.register(
  'WorkOrderIssuanceDocumentContent',
  z.object({
    workOrderReference: z.string(),
    jobReference: z.string().nullable(),
    issuingOrganisationName: z.string(),
    propertyName: z.string(),
    propertyAddress: z.string(),
    spaceName: z.string().nullable(),
    contractorName: z.string(),
    governingQuoteDescription: z.string().openapi({ example: 'Quotation Q-1042 dated 1 Dec 2026 (original)' }),
    scopeOfWork: z.string(),
    inclusions: z.string().nullable(),
    exclusions: z.string().nullable(),
    amountExclGst: z.string().openapi({ example: '1454.55' }),
    gstAmount: z.string().openapi({ example: '145.45' }),
    approvedVariationsAmount: z
      .string()
      .nullable()
      .optional()
      .openapi({ example: '400.00', description: 'Sum of approved variations; null when none.' }),
    totalAmount: z.string().openapi({ example: '2000.00', description: 'Authorised total = original amount + approved variations.' }),
    currencyCode: z.string(),
    siteContactName: z.string().nullable(),
    siteAccessInstructions: z.string().nullable(),
    commencementDate: z.string().nullable(),
    completionDate: z.string().nullable(),
    warrantyInfo: z.string().nullable(),
    conditions: z.string().nullable(),
    supportingDocumentNames: z.array(z.string()),
    issuanceDate: z.string().openapi({ example: '2026-12-28' }),
    issuedByName: z.string(),
  }),
);

const siteDetailSuggestionSchema = z.object({
  value: z.string().nullable(),
  source: z.enum(['MAINTENANCE_REQUEST', 'PROPERTY_DEFAULT', 'NONE']).openapi({
    description:
      'MAINTENANCE_REQUEST = the request’s own staff-entered site fields (never the resident reporter’s ' +
      'personal contact details); PROPERTY_DEFAULT = the property’s work-order site defaults; NONE = empty.',
  }),
});

export const issuanceFinancialAllocationSchema = registry.register(
  'WorkOrderIssuanceFinancialAllocation',
  z.object({
    financiallyManaged: z.boolean().openapi({
      description: 'The property’s FinancialConfiguration is ACTIVE (M2’s own applicability test).',
    }),
    applicable: z.boolean().openapi({
      description: 'financiallyManaged AND authorised total > 0 — a purchase commitment is mandatory at issuance.',
    }),
    reason: z.string(),
    complete: z.boolean().openapi({ description: 'Nothing missing (always true when not applicable).' }),
    missing: z.array(
      z.object({
        code: z.enum(['FUND', 'EXPENSE_ACCOUNT', 'BUDGET_LINE', 'CURRENCY', 'ACCOUNTING_PERIOD', 'GST_BREAKOUT']),
        message: z.string(),
      }),
    ),
    gstRegistrationStatus: z.enum(['REGISTERED', 'NOT_REGISTERED', 'NOT_DECLARED']).openapi({
      description: 'M7 (ADR-035) — the scheme’s GST registration on the issuance date.',
    }),
    valuationBasis: z.enum(['GST_INCLUSIVE', 'GST_EXCLUSIVE']).openapi({
      description: 'M7 (ADR-035 §4) — REGISTERED → GST_EXCLUSIVE; otherwise GST_INCLUSIVE (the M6 behaviour).',
    }),
    warnings: z.array(
      z.object({ code: z.enum(['GST_REGISTRATION_NOT_DECLARED']), message: z.string() }),
    ).openapi({ description: 'M7 — informational; never blocks issuance.' }),
    commitmentAmount: z.string().nullable().openapi({
      description:
        'M7 — the amount the commitment will be created for, on valuationBasis (null when not applicable ' +
        'or the GST breakout is missing).',
    }),
    budgetLineRequired: z.boolean().openapi({
      description:
        'An APPROVED/ACTIVE budget covers the issuance date, so a budget line is mandatory. False = M2’s ' +
        '"no approved budget yet" case (the commitment then follows the no-approved-budget override rule).',
    }),
    commitmentAction: z.enum(['CREATE', 'RECONCILE_LEGACY', 'NONE']).openapi({
      description: 'What issuance will do: create the commitment, reconcile a legacy manual one, or none.',
    }),
  }),
);

export const workOrderIssuancePreviewSchema = registry.register(
  'WorkOrderIssuancePreview',
  z.object({
    document: workOrderIssuanceDocumentContentSchema,
    commercialSummary: commercialSummarySchema,
    eligibility: contractorEligibilitySchema,
    siteDetails: z
      .object({
        siteContactName: siteDetailSuggestionSchema,
        siteAccessInstructions: siteDetailSuggestionSchema,
        confirmationRequired: z.literal(true),
      })
      .openapi({
        description:
          'M6 final remediation — suggestions only. The document prints exactly what the issuance body ' +
          'submits, and issuance requires siteDetailsConfirmed: true.',
      }),
    financialAllocation: issuanceFinancialAllocationSchema,
  }),
);

export const gstRegistrationPeriodSchema = registry.register(
  'GstRegistrationPeriod',
  z.object({
    id: z.string(),
    status: z.enum(['REGISTERED', 'NOT_REGISTERED']),
    effectiveFrom: z.string().openapi({ example: '2026-07-01' }),
    effectiveTo: z.string().nullable().openapi({ description: 'Set once, when a later period supersedes this one.' }),
    reason: z.string().nullable(),
    recordedByUserId: z.string(),
    createdAt: z.string().datetime(),
  }),
);

export const gstRegistrationSchema = registry.register(
  'GstRegistration',
  z.object({
    currentStatus: z.enum(['REGISTERED', 'NOT_REGISTERED', 'NOT_DECLARED']).openapi({
      description: 'The status today. NOT_DECLARED = no period covers today (legacy posting for unlinked invoices).',
    }),
    periods: z.array(gstRegistrationPeriodSchema),
  }),
);

export const workOrderCancellationAssessmentSchema = registry.register(
  'WorkOrderCancellationAssessment',
  z.object({
    id: z.string(),
    workOrderId: z.string(),
    purchaseCommitmentId: z.string(),
    currencyCode: z.string(),
    outstandingBeforeAmount: z.string().openapi({ example: '8000.00' }),
    workPerformedAmount: z.string(),
    workPerformedNotes: z.string().nullable(),
    cancellationChargesAmount: z.string(),
    cancellationChargesNotes: z.string().nullable(),
    materialsAmount: z.string(),
    materialsNotes: z.string().nullable(),
    otherObligationsAmount: z.string(),
    otherObligationsDescription: z.string().nullable(),
    assessmentNotes: z.string().nullable(),
    retainedAmount: z.string().openapi({ description: 'Sum of the four obligation amounts (server-computed).' }),
    releasedAmount: z.string().openapi({ description: 'outstandingBeforeAmount − retainedAmount (server-computed).' }),
    retainedForInvoiceMatching: z.boolean().openapi({
      description: 'True when retainedAmount > 0 — it stays outstanding on the OPEN commitment for M7 invoice matching.',
    }),
    assessedBy: z.object({ id: z.string(), firstName: z.string(), lastName: z.string() }),
    assessedAt: z.string().datetime(),
  }),
);

export const workOrderDocumentAccessTokenStateSchema = registry.register(
  'WorkOrderDocumentAccessTokenState',
  z.object({
    id: z.string(),
    state: z.enum(['ACTIVE', 'REVOKED', 'EXPIRED']),
    expiresAt: z.string().datetime(),
    revokedAt: z.string().datetime().nullable(),
    revokedReason: z.string().nullable().openapi({ description: 'CANCELLED | CONTRACTOR_CHANGED | STAFF_REVOKED' }),
    lastAccessedAt: z.string().datetime().nullable(),
    accessCount: z.number().int(),
  }),
);

export const workOrderDocumentAccessTokenSchema = registry.register(
  'WorkOrderDocumentAccessToken',
  workOrderDocumentAccessTokenStateSchema.extend({
    documentId: z.string(),
    documentVersion: z.number().int(),
    deliveryAttemptId: z.string().nullable(),
    contractor: z.object({ id: z.string(), name: z.string(), companyName: z.string().nullable() }),
    createdAt: z.string().datetime(),
  }),
);

export const workOrderIssuanceDeliveryAttemptSchema = registry.register(
  'WorkOrderIssuanceDeliveryAttempt',
  z.object({
    id: z.string(),
    organisationId: z.string(),
    workOrderIssuanceDocumentId: z.string(),
    recipientContractorId: z.string(),
    recipientEmail: z.string(),
    attemptedAt: z.string().datetime(),
    status: z.enum(['SENT', 'FAILED', 'SUPPRESSED']).openapi({
      description:
        'SENT = accepted by the mail provider (not proof of mailbox delivery); FAILED = provider rejected/errored; SUPPRESSED = not attempted because outbound email is disabled in this environment.',
    }),
    failureReason: z.string().nullable(),
    performedByUserId: z.string().nullable().openapi({
      description: 'Null for an automatic send (issuance, or a revised version delivered by the generation job); set for a manual resend.',
    }),
    documentId: z.string().openapi({ description: 'M6 final remediation — the exact document delivered (= workOrderIssuanceDocumentId).' }),
    documentVersion: z.number().int().openapi({ description: 'M6 final remediation — the exact document version delivered.' }),
    issuanceDocument: z.object({ version: z.number().int() }),
    accessToken: workOrderDocumentAccessTokenStateSchema.nullable().openapi({
      description: 'The contractor access link minted for this attempt (state only — never the token). Null for attempts made before links existed.',
    }),
  }),
);

export const workOrderIssuanceDocumentSchema = registry.register(
  'WorkOrderIssuanceDocument',
  z.object({
    id: z.string(),
    version: z.number().int(),
    status: z.enum(['PENDING', 'GENERATED', 'FAILED']).openapi({
      description:
        'M6 final remediation — GENERATED = rendered and stored; PENDING = a revised version is queued for durable generation; FAILED = generation retries were exhausted (see retry-generation).',
    }),
    isCurrent: z.boolean().openapi({ description: 'True for the latest GENERATED version.' }),
    createdAt: z.string().datetime(),
    generatedAt: z.string().datetime().nullable(),
    generationError: z.string().nullable(),
    pdfSha256: z.string().nullable().openapi({ description: 'sha256 (hex) of the stored PDF bytes; null until generated (and for pre-remediation versions).' }),
    pdfSizeBytes: z.number().int().nullable(),
    generatedByUser: z.object({ id: z.string(), firstName: z.string(), lastName: z.string() }),
  }),
);

export const workOrderIssuanceDocumentListSchema = registry.register(
  'WorkOrderIssuanceDocumentList',
  z.object({
    latestVersion: z.number().int().nullable(),
    currentVersion: z.number().int().nullable().openapi({ description: 'Latest GENERATED version — the one resend sends.' }),
    pendingVersion: z.number().int().nullable().openapi({ description: 'A PENDING version newer than currentVersion (the current one is outdated), else null.' }),
    failedVersion: z.number().int().nullable().openapi({ description: 'A FAILED version newer than currentVersion (retry generation), else null.' }),
    documents: z.array(workOrderIssuanceDocumentSchema),
  }),
);

export const publicWorkOrderDocumentSchema = registry.register(
  'PublicWorkOrderDocument',
  z.object({
    organisationName: z.string(),
    propertyName: z.string(),
    workOrderReference: z.string(),
    workOrderTitle: z.string(),
    contractorName: z.string(),
    documentVersion: z.number().int(),
    generatedAt: z.string().datetime().nullable(),
    superseded: z.boolean().openapi({ description: 'True when a later version has been generated — the page should say so.' }),
    latestVersion: z.number().int(),
    linkExpiresAt: z.string().datetime(),
  }),
);

export const publicWorkOrderDocumentDownloadSchema = registry.register(
  'PublicWorkOrderDocumentDownload',
  z.object({
    url: z.string().url().openapi({ description: 'Presigned S3 URL, valid for expiresInSeconds (60).' }),
    expiresInSeconds: z.number().int(),
    documentVersion: z.number().int(),
    fileName: z.string(),
  }),
);

export const workOrderIssuanceDeliveryResultSchema = registry.register(
  'WorkOrderIssuanceDeliveryResult',
  z.object({
    documentId: z.string(),
    documentVersion: z.number().int(),
    status: z.enum(['SENT', 'FAILED', 'SUPPRESSED']).openapi({
      description:
        'SENT = accepted by the mail provider (not proof of mailbox delivery); FAILED = provider rejected/errored; SUPPRESSED = not attempted because outbound email is disabled in this environment.',
    }),
    failureReason: z.string().nullable(),
  }),
);

export const communicationSchema = registry.register(
  'Communication',
  z.object({
    id: z.string(),
    publicReference: z.string().openapi({ example: 'COM-7D3K8N' }),
    title: z.string(),
    body: z.string(),
    status: z.enum(['DRAFT', 'SCHEDULED', 'SENT', 'CANCELLED']),
    channels: z.array(z.enum(['IN_APP', 'EMAIL', 'WHATSAPP'])).openapi({
      description: 'WHATSAPP exists in the schema but can never be selected by a client today.',
    }),
    audienceCriteria: z.object({
      scope: z.enum(['ORGANISATION', 'PROPERTY', 'SPACE']),
      propertyIds: z.array(z.string()).optional(),
      spaceIds: z.array(z.string()).optional(),
      roles: z.array(z.string()).optional(),
      includeContactIds: z.array(z.string()).optional(),
    }),
    savedAudienceId: z.string().nullable(),
    scheduledAt: z.string().datetime().nullable(),
    sentAt: z.string().datetime().nullable(),
    cancelledAt: z.string().datetime().nullable(),
    ...timestamps,
  }),
);

export const communicationDeliverySchema = registry.register(
  'CommunicationDelivery',
  z.object({
    communicationId: z.string(),
    totalRecipients: z.number().int(),
    byChannel: z.record(
      z.string(),
      z.object({
        pending: z.number().int(),
        sent: z.number().int(),
        failed: z.number().int(),
      }),
    ),
  }),
);

export const savedAudienceSchema = registry.register(
  'SavedAudience',
  z.object({
    id: z.string(),
    name: z.string(),
    criteria: z.object({
      scope: z.enum(['ORGANISATION', 'PROPERTY', 'SPACE']),
      propertyIds: z.array(z.string()).optional(),
      spaceIds: z.array(z.string()).optional(),
      roles: z.array(z.string()).optional(),
      includeContactIds: z.array(z.string()).optional(),
    }),
    ...timestamps,
  }),
);

export const notificationSchema = registry.register(
  'Notification',
  z.object({
    id: z.string(),
    title: z.string(),
    body: z.string().nullable(),
    entityType: z.string().nullable(),
    entityId: z.string().nullable(),
    readAt: z.string().datetime().nullable(),
    createdAt: z.string().datetime(),
  }),
);

export const propertyDocumentSchema = registry.register(
  'PropertyDocument',
  z.object({
    id: z.string(),
    documentType: z.enum(['NSW_STRATA_PLAN']).nullable().openapi({
      description: 'Null until classification completes. Only one document type exists today.',
    }),
    status: z.enum(['UPLOADED', 'ANALYSING', 'REVIEW_REQUIRED', 'READY', 'FAILED', 'CONFIRMED']),
    fileName: z.string(),
    contentType: z.literal('application/pdf'),
    fileSize: z.number().int(),
    pageCount: z.number().int().nullable(),
    draft: z
      .record(z.string(), z.unknown())
      .nullable()
      .openapi({
        description:
          'The current editable review state (property fields + lots[]) — proposed data ' +
          'until the explicit confirm step. Shape is specific to the NSW Strata Plan document ' +
          'type; see Property Document Intelligence → Structured Extraction.',
      }),
    createdPropertyId: z.string().nullable().openapi({
      description: 'Set exactly once, at confirmation. Makes confirm idempotent.',
    }),
    confirmedAt: z.string().datetime().nullable(),
    ...timestamps,
  }),
);

export const documentValidationIssueSchema = z.object({
  code: z.string().openapi({ example: 'UOE_MISMATCH' }),
  severity: z.enum(['BLOCKING', 'WARNING']),
  message: z.string(),
  path: z.string().optional(),
});

export const aiResourceSchema = registry.register(
  'AiResource',
  z.object({
    type: z.enum([
      'MAINTENANCE_REQUEST',
      'WORK_ORDER',
      'CONTRACTOR_QUOTE',
      'QUOTE_ROUND',
      'CONTRACTOR',
      'PROPERTY',
      'WORK_ORDER_VARIATION',
      'COMMUNICATION',
    ]),
    id: z.string(),
    reference: z.string().openapi({ example: 'Maintenance Request — Leaking tap' }),
    publicReference: z.string().nullable().openapi({ example: 'MR-P8X3DF' }),
    label: z.string(),
  }),
);

export const aiFindingSchema = registry.register(
  'AiFinding',
  z.object({
    type: z.enum(['DELAY', 'RISK', 'PATTERN', 'EXCEPTION', 'DIFFERENCE', 'COMPLIANCE', 'INFO']),
    severity: z.enum(['INFO', 'WARNING', 'CRITICAL']),
    title: z.string(),
    explanation: z.string(),
    factOrInference: z.enum(['FACT', 'AI_ANALYSIS']).openapi({
      description:
        'FACT = every word came directly from tool-returned data. AI_ANALYSIS = the model ' +
        'connected or interpreted facts — always hedged, never presented as certain. See ' +
        'ADR-007 — The LLM Is Never Authority.',
    }),
    evidence: z.array(aiResourceSchema),
  }),
);

export const aiSuggestedActionSchema = registry.register(
  'AiSuggestedAction',
  z.union([
    z.object({
      type: z.literal('OPEN_RESOURCE'),
      resourceType: z.string(),
      resourceId: z.string(),
      publicReference: z.string().nullable(),
      label: z.string(),
    }),
    z.object({
      type: z.literal('ASK_FOLLOWUP'),
      prompt: z.string(),
      label: z.string(),
    }),
  ]),
);

export const aiResponseSchema = registry.register(
  'AiResponse',
  z.object({
    answer: z.string(),
    sections: z.array(z.object({ heading: z.string(), body: z.string() })),
    findings: z.array(aiFindingSchema),
    resources: z.array(aiResourceSchema),
    suggestedActions: z.array(aiSuggestedActionSchema),
    clarification: z.string().optional().openapi({
      description: 'Set instead of a normal answer when the assistant needs disambiguation.',
    }),
  }),
);

export const aiConversationSummarySchema = registry.register(
  'AiConversationSummary',
  z.object({
    id: z.string(),
    createdAt: z.string().datetime(),
    lastMessageAt: z.string().datetime(),
    messageCount: z.number().int(),
  }),
);

export const aiConversationDetailSchema = registry.register(
  'AiConversationDetail',
  aiConversationSummarySchema.extend({
    messages: z.array(
      z.object({
        role: z.enum(['user', 'assistant']),
        message: z.string().optional(),
        response: aiResponseSchema.optional(),
        createdAt: z.string().datetime(),
      }),
    ),
  }),
);

export const aiStatusSchema = registry.register(
  'AiStatus',
  z.object({
    available: z.boolean(),
    reason: z.enum(['PLATFORM_DISABLED', 'ORGANISATION_DISABLED', 'NOT_AUTHORISED']).optional(),
  }),
);

// --- M16.7 — Banking & Manual Bank Reconciliation ---

export const bankAccountTypeOpenApiSchema = registry.register(
  'BankAccountType',
  z.enum(['OPERATING', 'RESERVE', 'TRUST', 'OTHER']),
);

export const bankAccountStatusOpenApiSchema = registry.register(
  'BankAccountStatus',
  z.enum(['ACTIVE', 'INACTIVE']),
);

export const bankAccountViewSchema = registry.register(
  'BankAccountView',
  z.object({
    id: z.string(),
    publicReference: z.string().openapi({ example: 'BANK-7F3Q2L' }),
    propertyId: z.string(),
    accountName: z.string().openapi({ example: 'Operating Account — Administration Fund' }),
    institutionName: z.string().openapi({ example: 'Commonwealth Bank' }),
    accountIdentifierMasked: z.string().openapi({
      description: 'The ONLY representation ever persisted — the raw identifier is never stored.',
      example: '••••1234',
    }),
    currencyCode: z.string(),
    accountType: bankAccountTypeOpenApiSchema,
    glCashAccountId: z.string(),
    glCashAccountCode: z.string(),
    glCashAccountName: z.string(),
    financialFundId: z.string().nullable(),
    fundName: z.string().nullable(),
    status: bankAccountStatusOpenApiSchema,
    openingReconciledBalance: z.string().nullable(),
    openingReconciledDate: z.string().nullable().openapi({ example: '2026-07-01' }),
    lastReconciledDate: z.string().nullable().openapi({
      description: 'periodEndDate of the latest RECONCILED reconciliation for this account, or null if never reconciled.',
      example: '2026-09-30',
    }),
    reconciliationStatus: z.enum(['NEVER_RECONCILED', 'UP_TO_DATE', 'DRAFT_IN_PROGRESS', 'REOPENED']),
    createdByUserId: z.string(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  }),
);
export const bankAccountListSchema = registry.register(
  'BankAccountList',
  z.object({ items: z.array(bankAccountViewSchema) }),
);

export const eligibleGlAccountViewSchema = registry.register(
  'EligibleGlAccountView',
  z.object({
    accountId: z.string(),
    accountCode: z.string(),
    accountName: z.string(),
    financialFundId: z.string().nullable(),
    fundName: z.string().nullable(),
  }),
);
export const eligibleGlAccountListSchema = registry.register(
  'EligibleGlAccountList',
  z.object({ items: z.array(eligibleGlAccountViewSchema) }),
);

export const bankImportPreviewRowSchema = registry.register(
  'BankImportPreviewRow',
  z.object({
    rowNumber: z.number().int(),
    transactionDate: z.string().nullable(),
    valueDate: z.string().nullable(),
    amount: z.string().nullable(),
    description: z.string(),
    bankReference: z.string().nullable(),
    runningBalance: z.string().nullable(),
    externalTransactionId: z.string().nullable(),
    sourceRowHash: z.string().nullable(),
    status: z.enum(['READY', 'DUPLICATE', 'ERROR']),
    issues: z.array(z.string()),
  }),
);
export const bankImportPreviewReportSchema = registry.register(
  'BankImportPreviewReport',
  z.object({
    fileName: z.string().nullable(),
    bankAccountId: z.string(),
    totalRows: z.number().int(),
    readyCount: z.number().int(),
    duplicateCount: z.number().int(),
    errorCount: z.number().int(),
    rows: z.array(bankImportPreviewRowSchema),
    fileAlreadyImported: z.boolean(),
  }),
);
export const bankImportApplyResultSchema = registry.register(
  'BankImportApplyResult',
  z.object({
    import: z.object({
      id: z.string(),
      publicReference: z.string().openapi({ example: 'BIMP-5K2J9P' }),
      totalRows: z.number().int(),
      importedCount: z.number().int(),
      duplicateCount: z.number().int(),
    }),
    transactionIds: z.array(z.string()),
  }),
);

export const bankTransactionMatchSummarySchema = registry.register(
  'BankTransactionMatchSummary',
  z.object({
    id: z.string(),
    publicReference: z.string().openapi({ example: 'BMTCH-3H8D1Q' }),
    matchType: z.enum(['RECEIPT', 'JOURNAL_LINE', 'NEW_RECEIPT']),
    status: z.enum(['SUGGESTED', 'CONFIRMED', 'REVERSED']),
    confidence: z.string().openapi({ example: 'UNIQUE_REFERENCE' }),
    explanation: z.string(),
    receiptId: z.string().nullable(),
    receiptPublicReference: z.string().nullable(),
    journalLineId: z.string().nullable(),
    confirmedByUserId: z.string().nullable(),
    confirmedAt: z.string().datetime().nullable(),
  }),
);
export const bankTransactionViewSchema = registry.register(
  'BankTransactionView',
  z.object({
    id: z.string(),
    publicReference: z.string().openapi({ example: 'BTX-2K9F3L' }),
    propertyId: z.string(),
    bankAccountId: z.string(),
    importBatchId: z.string(),
    transactionDate: z.string().openapi({ example: '2026-10-15' }),
    valueDate: z.string().nullable(),
    amount: z.string().openapi({ description: 'Signed — positive for a deposit, negative for a payment.' }),
    currencyCode: z.string(),
    description: z.string(),
    bankReference: z.string().nullable(),
    runningBalance: z.string().nullable(),
    externalTransactionId: z.string().nullable(),
    matchStatus: z.enum(['UNMATCHED', 'SUGGESTED', 'MATCHED', 'IGNORED']),
    reconciliationStatus: z.enum(['UNRECONCILED', 'RECONCILED']),
    reconciliationId: z.string().nullable(),
    createdAt: z.string().datetime(),
    activeMatch: bankTransactionMatchSummarySchema.nullable(),
  }),
);
export const bankTransactionListSchema = registry.register(
  'BankTransactionList',
  z.object({ items: z.array(bankTransactionViewSchema) }),
);

export const bankMatchSuggestionSchema = registry.register(
  'BankMatchSuggestion',
  z.object({
    id: z.string(),
    publicReference: z.string(),
    matchType: z.enum(['RECEIPT', 'JOURNAL_LINE']),
    confidence: z.string(),
    explanation: z.string(),
    receiptId: z.string().nullable(),
    receiptPublicReference: z.string().nullable(),
    receiptAmount: z.string().nullable(),
    journalLineId: z.string().nullable(),
  }),
);

export const bankReconciliationStatusOpenApiSchema = registry.register(
  'BankReconciliationStatus',
  z.enum(['DRAFT', 'IN_REVIEW', 'RECONCILED', 'REOPENED']),
);
export const bankReconciliationViewSchema = registry.register(
  'BankReconciliationView',
  z.object({
    id: z.string(),
    publicReference: z.string().openapi({ example: 'RECN-8G2K1L' }),
    propertyId: z.string(),
    bankAccountId: z.string(),
    periodStartDate: z.string().openapi({ example: '2026-10-01' }),
    periodEndDate: z.string().openapi({ example: '2026-10-31' }),
    statementOpeningBalance: z.string(),
    statementClosingBalance: z.string(),
    glOpeningBalance: z.string(),
    glClosingBalance: z.string(),
    outstandingDepositsTotal: z.string(),
    unpresentedPaymentsTotal: z.string(),
    difference: z.string().openapi({
      description: 'glClosingBalance - outstandingDepositsTotal + unpresentedPaymentsTotal - statementClosingBalance. Must be 0.00 to complete.',
    }),
    status: bankReconciliationStatusOpenApiSchema,
    supersedesReconciliationId: z.string().nullable(),
    preparedByUserId: z.string(),
    reviewedByUserId: z.string().nullable(),
    completedAt: z.string().datetime().nullable(),
    reopenedByUserId: z.string().nullable(),
    reopenedAt: z.string().datetime().nullable(),
    reopenReason: z.string().nullable(),
    statementInternallyConsistent: z.boolean().openapi({
      description: 'True if statementOpeningBalance + sum(imported transactions in period) == statementClosingBalance.',
    }),
    outstandingTransactionCount: z.number().int(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  }),
);
export const bankReconciliationListSchema = registry.register(
  'BankReconciliationList',
  z.object({ items: z.array(bankReconciliationViewSchema) }),
);

// --- M16.8: Arrears Reminder Delivery & Scheduling (ADR-029) ---

export const reminderPolicySchema = registry.register(
  'ReminderPolicy',
  z.object({
    id: z.string(),
    publicReference: z.string().openapi({ example: 'RPOL-9K2F3Q' }),
    propertyId: z.string(),
    enabled: z.boolean().openapi({ description: 'Daily eligibility evaluation on/off. Default false.' }),
    deliveryEnabled: z.boolean().openapi({ description: 'Actual dispatch on/off — independent of `enabled`. Default false.' }),
    initialDelayDays: z.number().int(),
    followUpIntervalDays: z.number().int(),
    minimumOutstandingAmount: z.string(),
    maxRemindersPerCase: z.number().int().nullable(),
    maxRemindersInRollingWindow: z.number().int().nullable(),
    rollingWindowDays: z.number().int().nullable(),
    timezone: z.string().openapi({ example: 'Australia/Sydney' }),
    version: z.number().int(),
    lastEvaluatedAt: z.string().datetime().nullable(),
    lastEvaluationNote: z.string().nullable(),
    updatedByUserId: z.string().nullable(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    emailSendGloballyDisabled: z.boolean().openapi({
      description: 'The process-wide EMAIL_SEND_DISABLED kill switch\'s current effect — true whenever a real send is blocked regardless of this property\'s own deliveryEnabled. Never exposes the underlying configuration value itself.',
    }),
  }),
);

export const reminderEvaluationSummarySchema = registry.register(
  'ReminderEvaluationSummary',
  z.object({
    asOfDate: z.string(),
    lotsConsidered: z.number().int(),
    candidatesCreated: z.number().int(),
    suppressedCreated: z.number().int(),
    skipped: z.number().int(),
  }),
);

export const reminderQueueItemSchema = registry.register(
  'ReminderQueueItem',
  z.object({
    id: z.string(),
    publicReference: z.string().openapi({ example: 'PRM-2C7Q2M' }),
    spaceId: z.string(),
    lotLabel: z.string(),
    collectionCaseId: z.string().nullable(),
    status: paymentReminderStatusSchema,
    asOfDate: z.string(),
    totalAmountOwing: z.string(),
    currencyCode: z.string(),
    content: z.record(z.string(), z.unknown()),
    reminderStage: z.number().int(),
    eligibilityReason: z.string().nullable(),
    recipientEmail: z.string().nullable(),
    recipientResolutionNote: z.string().nullable(),
    dispatchAttempts: z.number().int(),
    lastErrorCategory: z.string().nullable(),
    submittedAt: z.string().datetime().nullable(),
    deliveredAt: z.string().datetime().nullable(),
    generatedAt: z.string().datetime(),
    approvedAt: z.string().datetime().nullable(),
    approvedByUserId: z.string().nullable(),
    templateVersion: z.number().int(),
    policyVersion: z.number().int().nullable(),
    providerMessageId: z.string().nullable().openapi({
      description: 'The email provider\'s own message id once SENT — never a raw provider payload.',
    }),
  }),
);

export const reminderQueueListSchema = registry.register(
  'ReminderQueueList',
  z.object({ items: z.array(reminderQueueItemSchema) }),
);

export const reminderDetailSchema = registry.register(
  'ReminderDetail',
  z.object({
    reminder: reminderQueueItemSchema,
    live: z.object({
      asOfDate: z.string(),
      totalOverdue: z.string(),
      charges: z.array(z.record(z.string(), z.unknown())),
      recipientStatus: z.string(),
      recipientEmail: z.string().nullable(),
      recipientNote: z.string().nullable(),
    }),
    emailPreview: z
      .object({
        subject: z.string(),
        html: z.string(),
        text: z.string(),
        to: z.string(),
      })
      .nullable()
      .openapi({
        description: 'The exact email ReminderDispatchService would send — rendered from the same renderReminderEmail() call, never a frontend approximation. Null when no resolved recipient exists yet.',
      }),
    emailPreviewUnavailableReason: z.string().nullable(),
    stale: z.boolean().openapi({
      description: 'True if the live debt/recipient no longer matches this candidate\'s stored snapshot — re-review before approving.',
    }),
  }),
);

export const reminderBatchApproveResultSchema = registry.register(
  'ReminderBatchApproveResult',
  z.object({
    approvedCount: z.number().int(),
    skippedCount: z.number().int(),
    results: z.array(
      z.object({
        reminderId: z.string(),
        approved: z.boolean(),
        reason: z.string().optional(),
      }),
    ),
  }),
);

export const reminderDeliveryAttemptSchema = registry.register(
  'ReminderDeliveryAttempt',
  z.object({
    id: z.string(),
    publicReference: z.string().openapi({ example: 'PRDA-7H4M1N' }),
    attemptNumber: z.number().int(),
    outcome: z.enum(['SENT', 'FAILED', 'AMBIGUOUS']).nullable(),
    startedAt: z.string().datetime(),
    completedAt: z.string().datetime().nullable(),
    providerMessageId: z.string().nullable(),
    errorCategory: z.string().nullable(),
  }),
);

export const reminderDeliveryAttemptListSchema = registry.register(
  'ReminderDeliveryAttemptList',
  z.object({ items: z.array(reminderDeliveryAttemptSchema) }),
);

// --- M16.8+ — Accounts Payable Foundation (ADR-031) ---

export const supplierSchema = registry.register(
  'Supplier',
  z.object({
    id: z.string(),
    publicReference: z.string().openapi({ example: 'SUPP-K7M4Q2' }),
    propertyId: z.string(),
    name: z.string(),
    legalIdentityType: z.string().nullable().openapi({ example: 'ABN' }),
    legalIdentityValue: z.string().nullable(),
    bankInstitutionName: z.string().nullable(),
    bankAccountName: z.string().nullable(),
    bankAccountIdentifierMasked: z.string().nullable().openapi({
      description: 'The ONLY representation of the account identifier ever persisted — see BankAccount.accountIdentifierMasked.',
      example: '••••1234',
    }),
    defaultExpenseAccountId: z.string().nullable(),
    status: z.enum(['ACTIVE', 'INACTIVE']),
    createdByUserId: z.string().nullable(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  }),
);

export const supplierListSchema = registry.register('SupplierList', z.object({ items: z.array(supplierSchema) }));

export const supplierInvoiceSourceEnumSchema = z.enum(['CREATED', 'MIGRATED_OPENING_BALANCE']).openapi({
  description:
    'MIGRATED_OPENING_BALANCE = captured during onboarding from a scheme’s own Creditors Report, posted directly ' +
    'against OPENING_BALANCE_EQUITY rather than through the live approval workflow — mirrors FinancialBudgetSource’s ' +
    'CREATED/IMPORTED distinction, so a migrated balance can never be mistaken for a native transaction.',
});

export const supplierInvoiceSchema = registry.register(
  'SupplierInvoice',
  z.object({
    id: z.string(),
    publicReference: z.string().openapi({ example: 'SINV-K7M4Q2' }),
    propertyId: z.string(),
    supplierId: z.string(),
    supplierName: z.string(),
    financialFundId: z.string(),
    fundName: z.string(),
    expenseAccountId: z.string(),
    expenseAccountCode: z.string(),
    expenseAccountName: z.string(),
    invoiceNumber: z.string(),
    invoiceDate: z.string().openapi({ example: '2026-11-01' }),
    dueDate: z.string().openapi({ example: '2026-11-30' }),
    amount: z.string().openapi({ description: 'Ex-GST amount.', example: '100.10' }),
    gstAmount: z.string().openapi({ example: '10.01' }),
    totalAmount: z.string().openapi({ example: '110.11' }),
    paidAmount: z.string().openapi({ description: 'SUM of APPLIED allocations — derived, never stored.' }),
    outstandingAmount: z.string(),
    status: z.enum(['DRAFT', 'APPROVED', 'PART_PAID', 'PAID', 'VOID', 'REVERSED']),
    source: supplierInvoiceSourceEnumSchema,
    description: z.string().nullable(),
    journalEntryId: z.string().nullable(),
    createdByUserId: z.string().nullable(),
    approvedByUserId: z.string().nullable(),
    approvedAt: z.string().datetime().nullable(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    workOrder: z
      .object({ id: z.string(), publicReference: z.string() })
      .nullable()
      .openapi({ description: 'M7 — the work order this invoice is linked to (approval/reversal are delegated to it).' }),
    gstTreatment: z
      .enum(['RECOVERABLE', 'NOT_RECOVERABLE', 'NO_GST'])
      .nullable()
      .openapi({ description: 'M7 ADR-035 §3 — set at approval; null before approval and for pre-M7 approvals.' }),
    recognisedExpenseAmount: z
      .string()
      .nullable()
      .openapi({ description: 'M7 — the amount debited to the expense account at approval (the budget-basis amount).' }),
    reversalJournalEntryId: z.string().nullable(),
    reversedAt: z.string().datetime().nullable(),
    reversedByUserId: z.string().nullable(),
    reversalReason: z.string().nullable(),
  }),
);

export const supplierInvoiceListSchema = registry.register(
  'SupplierInvoiceList',
  z.object({ items: z.array(supplierInvoiceSchema) }),
);

export const supplierPaymentAllocationSchema = registry.register(
  'SupplierPaymentAllocation',
  z.object({
    id: z.string(),
    publicReference: z.string().openapi({ example: 'SPAL-K7M4Q2' }),
    supplierPaymentId: z.string(),
    supplierInvoiceId: z.string(),
    supplierInvoicePublicReference: z.string(),
    amount: z.string(),
    status: z.enum(['APPLIED', 'REVERSED']),
    journalEntryId: z.string(),
    reversedByUserId: z.string().nullable(),
    reversedAt: z.string().datetime().nullable(),
    reversalReason: z.string().nullable(),
    createdByUserId: z.string(),
    createdAt: z.string().datetime(),
  }),
);

export const supplierPaymentSchema = registry.register(
  'SupplierPayment',
  z.object({
    id: z.string(),
    publicReference: z.string().openapi({ example: 'SPAY-K7M4Q2' }),
    propertyId: z.string(),
    supplierId: z.string(),
    supplierName: z.string(),
    financialFundId: z.string(),
    fundName: z.string(),
    sourceCashAccountId: z.string(),
    amount: z.string(),
    appliedAmount: z.string(),
    unappliedAmount: z.string(),
    paymentDate: z.string().openapi({ example: '2026-11-15' }),
    paymentMethod: z.enum(['BANK_TRANSFER', 'CASH', 'CHEQUE', 'OTHER']),
    paymentReference: z.string().nullable(),
    description: z.string().nullable(),
    createdByUserId: z.string(),
    createdAt: z.string().datetime(),
    allocations: z.array(supplierPaymentAllocationSchema),
  }),
);

export const supplierPaymentListSchema = registry.register(
  'SupplierPaymentList',
  z.object({ items: z.array(supplierPaymentSchema) }),
);

export const supplierOpeningPositionSchema = registry.register(
  'SupplierOpeningPosition',
  z.object({
    id: z.string(),
    publicReference: z.string().openapi({ example: 'SOPB-K7M4Q2' }),
    supplierId: z.string().nullable(),
    supplierName: z.string().nullable(),
    expenseAccountId: z.string(),
    expenseAccountCode: z.string(),
    expenseAccountName: z.string(),
    financialFundId: z.string(),
    fundName: z.string(),
    amount: z.string(),
    asOfDate: z.string().openapi({ example: '2026-09-30' }),
    currencyCode: z.string(),
    referenceNote: z.string(),
    createdByUserId: z.string().nullable(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  }),
);

export const supplierOpeningPositionListSchema = registry.register(
  'SupplierOpeningPositionList',
  z.object({ items: z.array(supplierOpeningPositionSchema) }),
);

export const migratedPeriodSummaryLineSchema = registry.register(
  'MigratedPeriodSummaryLine',
  z.object({
    id: z.string(),
    publicReference: z.string().openapi({ example: 'MPSL-K7M4Q2' }),
    financialFundId: z.string(),
    fundName: z.string(),
    lineType: z.enum(['LEVY_INCOME', 'EXPENSE']),
    expenseAccountId: z.string().nullable(),
    expenseAccountCode: z.string().nullable(),
    expenseAccountName: z.string().nullable(),
    amount: z.string(),
    referenceNote: z.string().nullable(),
    createdByUserId: z.string().nullable(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  }),
);

export const migratedPeriodSummaryLineListSchema = registry.register(
  'MigratedPeriodSummaryLineList',
  z.object({ items: z.array(migratedPeriodSummaryLineSchema) }),
);
