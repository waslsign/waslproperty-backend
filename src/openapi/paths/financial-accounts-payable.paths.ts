import { z } from 'zod';
import { createSupplierSchema, listSuppliersQuerySchema, updateSupplierSchema } from '../../modules/financials/suppliers.schemas.js';
import {
  approveSupplierInvoiceSchema,
  bulkRecordMigratedSupplierInvoicesSchema,
  createMigratedSupplierInvoiceSchema,
  createSupplierInvoiceSchema,
  listSupplierInvoicesQuerySchema,
  reverseSupplierInvoiceSchema,
} from '../../modules/financials/supplier-invoices.schemas.js';
import {
  bulkSetMigratedPeriodSummaryLinesSchema,
  generateMigratedPeriodSummaryJournalSchema,
} from '../../modules/financials/migrated-period-summary.schemas.js';
import {
  createSupplierPaymentAllocationSchema,
  listSupplierPaymentsQuerySchema,
  recordSupplierPaymentSchema,
} from '../../modules/financials/supplier-payments.schemas.js';
import {
  bulkSetSupplierOpeningPositionsSchema,
  generateSupplierOpeningJournalSchema,
} from '../../modules/financials/supplier-opening-positions.schemas.js';
import { reverseAllocationSchema } from '../../modules/financials/receipts.schemas.js';
import { commonErrors, jsonContent } from '../components/common.schemas.js';
import {
  journalEntrySchema,
  migratedPeriodSummaryLineListSchema,
  supplierInvoiceListSchema,
  supplierInvoiceSchema,
  supplierListSchema,
  supplierOpeningPositionListSchema,
  supplierPaymentAllocationSchema,
  supplierPaymentListSchema,
  supplierPaymentSchema,
  supplierSchema,
} from '../components/entities.schemas.js';
import { registry, SECURITY_CUSTOMER } from '../registry.js';
import { propertyIdPathParam } from './properties.paths.js';

/**
 * M16.8+ — Accounts Payable Foundation (ADR-031). Suppliers are plain CRUD
 * (financials.manage, no ledger posting). Invoice approval/migration and
 * payment recording/allocation are immediate ledger postings, so they sit
 * on financials.approve — mirrors financial-receipts.paths.ts exactly.
 */

const TAG = 'Financial Management';

const supplierIdPathParam = registry.register(
  'SupplierIdPathParam',
  z.object({ propertyId: z.string(), supplierId: z.string() }),
);
const invoiceIdPathParam = registry.register(
  'SupplierInvoiceIdPathParam',
  z.object({ propertyId: z.string(), invoiceId: z.string() }),
);
const paymentIdPathParam = registry.register(
  'SupplierPaymentIdPathParam',
  z.object({ propertyId: z.string(), paymentId: z.string() }),
);
const allocationIdPathParam = registry.register(
  'SupplierPaymentAllocationIdPathParam',
  z.object({ propertyId: z.string(), allocationId: z.string() }),
);

registry.registerPath({
  method: 'post',
  path: '/properties/{propertyId}/financials/accounts-payable/suppliers',
  operationId: 'createSupplier',
  tags: [TAG],
  summary: 'Adds a supplier to this property.',
  description:
    'Requires `financials.manage`. Any bank account identifier supplied is masked (last 4 characters only) before ' +
    'persisting — the raw value is never stored or echoed back. Rejects a duplicate name on the same property.',
  security: SECURITY_CUSTOMER,
  request: { params: propertyIdPathParam, body: { content: { 'application/json': { schema: createSupplierSchema } } } },
  responses: {
    201: jsonContent(supplierSchema, 'Supplier created.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'get',
  path: '/properties/{propertyId}/financials/accounts-payable/suppliers',
  operationId: 'listSuppliers',
  tags: [TAG],
  summary: 'Lists this property’s suppliers.',
  description: 'Requires `financials.view`. Optional `status` filter.',
  security: SECURITY_CUSTOMER,
  request: { params: propertyIdPathParam, query: listSuppliersQuerySchema },
  responses: { 200: jsonContent(supplierListSchema, 'Suppliers.'), 401: commonErrors[401], 403: commonErrors[403], 404: commonErrors[404] },
});

registry.registerPath({
  method: 'get',
  path: '/properties/{propertyId}/financials/accounts-payable/suppliers/{supplierId}',
  operationId: 'getSupplier',
  tags: [TAG],
  summary: 'Returns one supplier.',
  description: 'Requires `financials.view`.',
  security: SECURITY_CUSTOMER,
  request: { params: supplierIdPathParam },
  responses: { 200: jsonContent(supplierSchema, 'Supplier.'), 401: commonErrors[401], 403: commonErrors[403], 404: commonErrors[404] },
});

registry.registerPath({
  method: 'patch',
  path: '/properties/{propertyId}/financials/accounts-payable/suppliers/{supplierId}',
  operationId: 'updateSupplier',
  tags: [TAG],
  summary: 'Updates a supplier, including deactivating it.',
  description: 'Requires `financials.manage`. Deactivate, never delete.',
  security: SECURITY_CUSTOMER,
  request: { params: supplierIdPathParam, body: { content: { 'application/json': { schema: updateSupplierSchema } } } },
  responses: {
    200: jsonContent(supplierSchema, 'Updated.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'post',
  path: '/properties/{propertyId}/financials/accounts-payable/invoices',
  operationId: 'createSupplierInvoice',
  tags: [TAG],
  summary: 'Creates a DRAFT, native supplier invoice (source=CREATED). Not yet posted to the ledger.',
  description: 'Requires `financials.manage`. totalAmount is always server-computed (amount + gstAmount), never client-trusted.',
  security: SECURITY_CUSTOMER,
  request: { params: propertyIdPathParam, body: { content: { 'application/json': { schema: createSupplierInvoiceSchema } } } },
  responses: {
    201: jsonContent(supplierInvoiceSchema, 'Invoice drafted.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'post',
  path: '/properties/{propertyId}/financials/accounts-payable/invoices/migrated',
  operationId: 'createMigratedSupplierInvoice',
  tags: [TAG],
  summary: 'Records a historical creditor invoice captured from onboarding (source=MIGRATED_OPENING_BALANCE).',
  description:
    'Requires `financials.approve`. Only while this property’s financial management is NOT YET ACTIVE (409 once it ' +
    'is — the opening position is historically fixed). Posts immediately: Dr OPENING_BALANCE_EQUITY / ' +
    'Cr ACCOUNTS_PAYABLE, with its own journal entry — never through the live approval workflow, and no GST line ' +
    '(a balance migration, not a live GST-claim event). `invoiceNumber` is required — a balance with no known ' +
    'invoice number belongs in the aggregate opening-position endpoint instead, never fabricated here. Rejected ' +
    '(409) if this supplier+fund already has a lump SupplierOpeningPosition recorded — the two migration paths ' +
    'must not represent the same creditor balance twice.',
  security: SECURITY_CUSTOMER,
  request: { params: propertyIdPathParam, body: { content: { 'application/json': { schema: createMigratedSupplierInvoiceSchema } } } },
  responses: {
    201: jsonContent(supplierInvoiceSchema, 'Migrated invoice recorded and posted.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'post',
  path: '/properties/{propertyId}/financials/accounts-payable/invoices/migrated/bulk',
  operationId: 'bulkRecordMigratedSupplierInvoices',
  tags: [TAG],
  summary:
    'Phase 4B — records many historical creditor invoices from a single supplier/fund as one batch, with NO per-invoice GL posting.',
  description:
    'Requires `financials.approve`. Only while financial management is NOT YET ACTIVE. Each invoice is recorded ' +
    '(source=MIGRATED_OPENING_BALANCE) for later operational tracking/settlement, but — unlike ' +
    'POST .../invoices/migrated — none of them posts its own journal (`journalEntryId` stays null on every row). ' +
    'The GL effect comes solely from a matching aggregate SupplierOpeningPosition lump row ' +
    '(PUT .../opening-positions) for the same supplier+fund, posted once via POST .../opening-journal — avoiding ' +
    '51 individual GL postings for 51 invoices. Deliberately exempt from the lump/individual double-posting ' +
    'guard that POST .../invoices/migrated and PUT .../opening-positions enforce against each other.',
  security: SECURITY_CUSTOMER,
  request: { params: propertyIdPathParam, body: { content: { 'application/json': { schema: bulkRecordMigratedSupplierInvoicesSchema } } } },
  responses: {
    201: jsonContent(supplierInvoiceListSchema, 'Migrated invoices recorded, no GL postings.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'get',
  path: '/properties/{propertyId}/financials/accounts-payable/invoices',
  operationId: 'listSupplierInvoices',
  tags: [TAG],
  summary: 'Lists this property’s supplier invoices.',
  description: 'Requires `financials.view`. Optional `supplierId`/`status` filters.',
  security: SECURITY_CUSTOMER,
  request: { params: propertyIdPathParam, query: listSupplierInvoicesQuerySchema },
  responses: { 200: jsonContent(supplierInvoiceListSchema, 'Invoices.'), 401: commonErrors[401], 403: commonErrors[403], 404: commonErrors[404] },
});

registry.registerPath({
  method: 'get',
  path: '/properties/{propertyId}/financials/accounts-payable/invoices/{invoiceId}',
  operationId: 'getSupplierInvoice',
  tags: [TAG],
  summary: 'Returns one supplier invoice.',
  description: 'Requires `financials.view`.',
  security: SECURITY_CUSTOMER,
  request: { params: invoiceIdPathParam },
  responses: { 200: jsonContent(supplierInvoiceSchema, 'Invoice.'), 401: commonErrors[401], 403: commonErrors[403], 404: commonErrors[404] },
});

registry.registerPath({
  method: 'post',
  path: '/properties/{propertyId}/financials/accounts-payable/invoices/{invoiceId}/approve',
  operationId: 'approveSupplierInvoice',
  tags: [TAG],
  summary: 'Approves a DRAFT invoice — the first real producer of PostingRole.ACCOUNTS_PAYABLE.',
  description:
    'Requires `financials.approve`. Locks the invoice row. Posting follows the scheme GST registration on the invoice ' +
    'date (M7 ADR-035 §3): REGISTERED or NOT_DECLARED (every pre-M7 property — unchanged) → Dr expenseAccount (ex-GST) ' +
    '[+ Dr GST_RECEIVABLE if gstAmount > 0] / Cr ACCOUNTS_PAYABLE (total); NOT_REGISTERED or GST 0 → Dr expenseAccount ' +
    '(total) / Cr ACCOUNTS_PAYABLE (total). Stores gstTreatment and recognisedExpenseAmount. Fails closed (409) if a ' +
    'needed role has no posting-profile account. Rejected (409) if not DRAFT. **Work-order-linked invoices are delegated** ' +
    'to POST /work-orders/{id}/invoices/{invoiceId}/approve (matching revalidated under the work order lock, commitment ' +
    'consumed atomically): the optional body carries `acknowledgedWarningCodes`, and an `Idempotency-Key` header is ' +
    'honoured; 409 INVOICE_MATCH_BLOCKED / MATCH_WARNINGS_NOT_ACKNOWLEDGED as on that route. 409 INVOICE_LINK_CHANGED ' +
    'if the invoice was linked while being approved (retry).',
  security: SECURITY_CUSTOMER,
  request: {
    params: invoiceIdPathParam,
    headers: z.object({ 'Idempotency-Key': z.string().optional() }),
    body: { required: false, content: { 'application/json': { schema: approveSupplierInvoiceSchema } } },
  },
  responses: {
    201: jsonContent(supplierInvoiceSchema, 'Approved and posted.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'post',
  path: '/properties/{propertyId}/financials/accounts-payable/invoices/{invoiceId}/reverse',
  operationId: 'reverseSupplierInvoice',
  tags: [TAG],
  summary: 'Reverses (credits in full) an APPROVED, unpaid invoice — M7 ADR-036 §4.',
  description:
    'Requires `financials.approve`. Reverses the approval journal through the ledger subledger path (effectiveDate ' +
    'defaults to today and must fall in an OPEN period; the original period is never reopened) and sets status ' +
    'REVERSED with reversalJournalEntryId/reversedAt/reversedByUserId/reversalReason. 409 INVOICE_NOT_REVERSIBLE for ' +
    'DRAFT/VOID/REVERSED/migrated invoices; 409 INVOICE_HAS_PAYMENTS when any payment allocation is APPLIED (reverse the ' +
    'allocations first). A partial credit note is a reversal plus a replacement invoice. Work-order-linked invoices are ' +
    'delegated to POST /work-orders/{id}/invoices/{invoiceId}/reverse (restores the commitment consumption before ' +
    'financial closeout only).',
  security: SECURITY_CUSTOMER,
  request: { params: invoiceIdPathParam, body: { content: { 'application/json': { schema: reverseSupplierInvoiceSchema } } } },
  responses: {
    200: jsonContent(supplierInvoiceSchema, 'Reversed.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'post',
  path: '/properties/{propertyId}/financials/accounts-payable/invoices/{invoiceId}/void',
  operationId: 'voidSupplierInvoice',
  tags: [TAG],
  summary: 'Voids a DRAFT invoice (never yet posted).',
  description:
    'Requires `financials.manage`. Only a DRAFT invoice can be voided — reversing an already-APPROVED invoice’s ' +
    'GL effect is out of scope for this foundation milestone. Rejected (409) once approved.',
  security: SECURITY_CUSTOMER,
  request: { params: invoiceIdPathParam },
  responses: {
    201: jsonContent(supplierInvoiceSchema, 'Voided.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
  },
});

registry.registerPath({
  method: 'post',
  path: '/properties/{propertyId}/financials/accounts-payable/payments',
  operationId: 'recordSupplierPayment',
  tags: [TAG],
  summary: 'Records a payment to a supplier, optionally allocating it immediately against named invoices.',
  description:
    'Requires `financials.approve`. Allocation is explicit-only — the payer names which invoice(s) a payment ' +
    'settles; there is no oldest-due-first auto-allocation (unlike the Receipts/AR side).',
  security: SECURITY_CUSTOMER,
  request: { params: propertyIdPathParam, body: { content: { 'application/json': { schema: recordSupplierPaymentSchema } } } },
  responses: {
    201: jsonContent(supplierPaymentSchema, 'Payment recorded.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'get',
  path: '/properties/{propertyId}/financials/accounts-payable/payments',
  operationId: 'listSupplierPayments',
  tags: [TAG],
  summary: 'Lists this property’s supplier payments.',
  description: 'Requires `financials.view`. Optional `supplierId` filter.',
  security: SECURITY_CUSTOMER,
  request: { params: propertyIdPathParam, query: listSupplierPaymentsQuerySchema },
  responses: { 200: jsonContent(supplierPaymentListSchema, 'Payments.'), 401: commonErrors[401], 403: commonErrors[403], 404: commonErrors[404] },
});

registry.registerPath({
  method: 'get',
  path: '/properties/{propertyId}/financials/accounts-payable/payments/{paymentId}',
  operationId: 'getSupplierPayment',
  tags: [TAG],
  summary: 'Returns one supplier payment, with its allocations.',
  description: 'Requires `financials.view`.',
  security: SECURITY_CUSTOMER,
  request: { params: paymentIdPathParam },
  responses: { 200: jsonContent(supplierPaymentSchema, 'Payment.'), 401: commonErrors[401], 403: commonErrors[403], 404: commonErrors[404] },
});

registry.registerPath({
  method: 'post',
  path: '/properties/{propertyId}/financials/accounts-payable/payments/{paymentId}/allocations',
  operationId: 'createSupplierPaymentAllocation',
  tags: [TAG],
  summary: 'Allocates previously-unapplied payment cash against a named invoice.',
  description:
    'Requires `financials.approve`. Posts Dr ACCOUNTS_PAYABLE / Cr FUND_CASH for the allocation amount. Rejects ' +
    'cross-fund allocation, over-allocation beyond the invoice’s outstanding amount, and allocation beyond the ' +
    'payment’s own unapplied balance (all 409).',
  security: SECURITY_CUSTOMER,
  request: { params: paymentIdPathParam, body: { content: { 'application/json': { schema: createSupplierPaymentAllocationSchema } } } },
  responses: {
    201: jsonContent(supplierPaymentAllocationSchema, 'Allocation created and posted.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'post',
  path: '/properties/{propertyId}/financials/accounts-payable/payment-allocations/{allocationId}/reverse',
  operationId: 'reverseSupplierPaymentAllocation',
  tags: [TAG],
  summary: 'Reverses a supplier payment allocation.',
  description:
    'Requires `financials.approve`. Never edits `amount` — posts the exact opposite journal (Dr FUND_CASH / ' +
    'Cr ACCOUNTS_PAYABLE) and flips this row’s own status, mirroring Receipts’ reversal-in-place discipline.',
  security: SECURITY_CUSTOMER,
  request: { params: allocationIdPathParam, body: { content: { 'application/json': { schema: reverseAllocationSchema } } } },
  responses: {
    201: jsonContent(supplierPaymentAllocationSchema, 'Reversed.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'put',
  path: '/properties/{propertyId}/financials/accounts-payable/opening-positions',
  operationId: 'bulkSetSupplierOpeningPositions',
  tags: [TAG],
  summary: 'Replaces the whole list of aggregate (lump) supplier opening-balance positions.',
  description:
    'Requires `financials.manage`. Only while financial management is NOT YET ACTIVE (409 once it is — mirrors ' +
    'LotOpeningPosition’s own freeze). Represents ONLY a lump balance with no invoice-level detail — a scheme ' +
    'with known invoice-level detail uses POST .../invoices/migrated instead. A replace-all call, not a per-row ' +
    'upsert, so a resubmission never accumulates duplicates. Rejected (409) if any entry’s supplier already has an ' +
    'individually-posted migrated invoice for the same fund (POST .../invoices/migrated) — never POST ' +
    '.../invoices/migrated/bulk, which is deliberately exempt since it never posts its own GL entry.',
  security: SECURITY_CUSTOMER,
  request: { params: propertyIdPathParam, body: { content: { 'application/json': { schema: bulkSetSupplierOpeningPositionsSchema } } } },
  responses: {
    200: jsonContent(supplierOpeningPositionListSchema, 'Positions recorded.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'get',
  path: '/properties/{propertyId}/financials/accounts-payable/opening-positions',
  operationId: 'listSupplierOpeningPositions',
  tags: [TAG],
  summary: 'Lists the recorded aggregate supplier opening-balance positions.',
  description: 'Requires `financials.view`.',
  security: SECURITY_CUSTOMER,
  request: { params: propertyIdPathParam },
  responses: {
    200: jsonContent(supplierOpeningPositionListSchema, 'Positions.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'post',
  path: '/properties/{propertyId}/financials/accounts-payable/opening-journal',
  operationId: 'generateSupplierOpeningJournal',
  tags: [TAG],
  summary: 'Posts the aggregate supplier opening-balance journal (the AP-side opening bridge).',
  description:
    'Requires `financials.approve` and financial management to already be ACTIVE. Reads ONLY the lump/aggregate ' +
    'opening positions (invoice-level migrated invoices already posted their own journal at creation — never ' +
    're-posted here). Posts Dr OPENING_BALANCE_EQUITY / Cr ACCOUNTS_PAYABLE per lump row. Uses its own ' +
    '`AP_OPENING_BALANCE` idempotency key — safe to call again, returns the existing journal, never a duplicate; ' +
    'never collides with the lot/fund opening journal’s own key.',
  security: SECURITY_CUSTOMER,
  request: { params: propertyIdPathParam, body: { content: { 'application/json': { schema: generateSupplierOpeningJournalSchema } } } },
  responses: {
    201: jsonContent(journalEntrySchema, 'Journal posted (or the existing one, if already posted).'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

// --- Phase 4B — Financial Onboarding migration posting (pre-cutover activity summary) ---

registry.registerPath({
  method: 'put',
  path: '/properties/{propertyId}/financials/migrated-period-summary',
  operationId: 'bulkSetMigratedPeriodSummaryLines',
  tags: [TAG],
  summary: 'Replaces the whole list of pre-cutover current-financial-year activity summary lines.',
  description:
    'Requires `financials.manage`. Only while financial management is NOT YET ACTIVE. Represents a mid-year ' +
    'migration’s pre-cutover income/expense as a per-fund total (never transaction-level detail that doesn’t ' +
    'exist in the source documents). A replace-all call, not a per-row upsert. `expenseAccountId` is required ' +
    'for an EXPENSE line and must be omitted for a LEVY_INCOME line (422 otherwise).',
  security: SECURITY_CUSTOMER,
  request: { params: propertyIdPathParam, body: { content: { 'application/json': { schema: bulkSetMigratedPeriodSummaryLinesSchema } } } },
  responses: {
    200: jsonContent(migratedPeriodSummaryLineListSchema, 'Lines recorded.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});

registry.registerPath({
  method: 'get',
  path: '/properties/{propertyId}/financials/migrated-period-summary',
  operationId: 'listMigratedPeriodSummaryLines',
  tags: [TAG],
  summary: 'Lists the recorded pre-cutover period summary lines.',
  description: 'Requires `financials.view`.',
  security: SECURITY_CUSTOMER,
  request: { params: propertyIdPathParam },
  responses: {
    200: jsonContent(migratedPeriodSummaryLineListSchema, 'Lines.'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
  },
});

registry.registerPath({
  method: 'post',
  path: '/properties/{propertyId}/financials/migrated-period-summary/opening-journal',
  operationId: 'generateMigratedPeriodSummaryJournal',
  tags: [TAG],
  summary: 'Posts the pre-cutover period summary journal — the mid-year migration activity bridge.',
  description:
    'Requires `financials.approve` and financial management to already be ACTIVE. LEVY_INCOME lines resolve ' +
    'PostingRole.LEVY_INCOME per fund; EXPENSE lines post to each line’s own `expenseAccountId`. Each fund’s net ' +
    '(income − expense) is balanced by an automatic OPENING_BALANCE_EQUITY counter-entry for that same fund — the ' +
    'same double-entry mechanic the lot/fund opening journal already applies, never a fabricated figure. Uses its ' +
    'own `MIGRATED_PERIOD_SUMMARY` idempotency key — never collides with the lot/fund or AP opening journals’ own ' +
    'keys.',
  security: SECURITY_CUSTOMER,
  request: { params: propertyIdPathParam, body: { content: { 'application/json': { schema: generateMigratedPeriodSummaryJournalSchema } } } },
  responses: {
    201: jsonContent(journalEntrySchema, 'Journal posted (or the existing one, if already posted).'),
    401: commonErrors[401],
    403: commonErrors[403],
    404: commonErrors[404],
    409: commonErrors[409],
    422: commonErrors[422],
  },
});
