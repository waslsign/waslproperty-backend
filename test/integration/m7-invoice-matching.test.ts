import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * M7 B3a — design §9: every matching finding code is produced by the rule
 * the design states, with the severity it states. Rules fed by AI
 * extraction (§17) are exercised through `overrides.extracted`, the same
 * input B3b's accepted extraction fields provide.
 */

vi.mock('../../src/lib/s3.js', () => ({
  putObjectBytes: vi.fn(async () => undefined),
  getObjectBytes: vi.fn(async () => Buffer.from('%PDF-1.4\n%%EOF\n')),
  deleteObjectBestEffort: vi.fn(async () => undefined),
  presignGet: vi.fn(async (key: string) => `https://s3.example.com/${key}`),
  presignPut: vi.fn(async (key: string) => `https://s3.example.com/${key}`),
}));

import { createApp } from '../../src/app.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import { authHeader } from '../helpers/auth.js';
import { createSupplier } from '../helpers/m7-fixtures.js';
import {
  approveAcknowledged,
  cancelRetaining,
  createInvoice,
  createInvoiceOk,
  declareGst,
  getMatch,
  invoiceSetup,
  type InvoiceCtx,
} from '../helpers/m7-invoice-fixtures.js';
import { MATCH_FINDING_CODES, evaluateInvoiceMatch, type MatchOverrides } from '../../src/modules/work-orders/invoice-matching.js';

const app = createApp();
const seen = new Map<string, string>();

async function findings(ctx: InvoiceCtx, invoiceId: string, overrides?: MatchOverrides) {
  const evaluation = await evaluateInvoiceMatch(testPrisma, { organisationId: ctx.organisationId, workOrderId: ctx.workOrderId, invoiceId, overrides });
  for (const f of evaluation.findings) seen.set(f.code, f.severity);
  return evaluation;
}

async function expectCode(ctx: InvoiceCtx, invoiceId: string, code: string, severity: string, overrides?: MatchOverrides) {
  const evaluation = await findings(ctx, invoiceId, overrides);
  const hit = evaluation.findings.find((f) => f.code === code);
  expect(hit, `${code} missing from ${evaluation.findings.map((f) => f.code).join(',')}`).toBeTruthy();
  expect(hit!.severity).toBe(severity);
  expect(hit!.message.length).toBeGreaterThan(0);
  expect(hit!.explanation.length).toBeGreaterThan(0);
  if (severity === 'BLOCKING') expect(evaluation.status).toBe('BLOCKED');
  return evaluation;
}

async function attachment(ctx: InvoiceCtx, sha256: string) {
  return testPrisma.workOrderAttachment.create({
    data: {
      organisationId: ctx.organisationId,
      propertyId: ctx.property.id,
      workOrderId: ctx.workOrderId,
      kind: 'SUPPLIER_INVOICE',
      storageKey: `test/${randomUUID()}.pdf`,
      fileName: 'invoice.pdf',
      contentType: 'application/pdf',
      fileSize: 100,
      sha256,
      uploadedByUserId: ctx.userId,
    },
  });
}

describe('M7 B3a — invoice matching rules (design §9)', () => {
  beforeEach(async () => {
    await resetDb();
    vi.clearAllMocks();
  });
  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('a clean progress invoice only carries the evidence warnings', async () => {
    const ctx = await invoiceSetup(app, { amount: 10000 });
    const inv = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '2000' });
    expect(inv.evaluation.status).toBe('MATCHED_WITH_WARNINGS');
    expect(inv.evaluation.findings.map((f) => f.code).sort()).toEqual(['COMPLETION_EVIDENCE_OUTSTANDING', 'INVOICE_DOCUMENT_MISSING']);
    const before = await testPrisma.activityEvent.count();
    const read = await getMatch(app, ctx.accessToken, ctx.workOrderId, inv.invoice.id);
    expect(read.status).toBe(200);
    expect(read.body.summary.currentInvoice).toBeTruthy();
    expect(await testPrisma.activityEvent.count()).toBe(before);
  });

  it('live work order rules (NOT_REGISTERED scheme)', async () => {
    const ctx = await invoiceSetup(app, { amount: 10000, supplierAbn: '51 824 753 556' });
    const inv = (await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '1000', invoiceNumber: 'DUP-001' })).invoice;

    // Duplicates: the API refuses a second entry with the same normalised number.
    const dupe = await createInvoice(app, ctx.accessToken, ctx.workOrderId, { amount: '1000', invoiceNumber: 'dup 001' });
    expect(dupe.status).toBe(409);
    expect(dupe.body.error.code).toBe('DUPLICATE_INVOICE_NUMBER');
    const other = (await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '1000' })).invoice;
    await expectCode(ctx, inv.id, 'POSSIBLE_DUPLICATE', 'WARNING');
    await testPrisma.supplierInvoice.update({ where: { id: other.id }, data: { invoiceNumberNormalised: 'DUP001' } });
    await expectCode(ctx, inv.id, 'DUPLICATE_INVOICE_NUMBER', 'BLOCKING');
    await testPrisma.supplierInvoice.update({ where: { id: other.id }, data: { status: 'VOID', invoiceNumberNormalised: 'OTHER' } });

    const docA = await attachment(ctx, 'a'.repeat(64));
    const docB = await attachment(ctx, 'a'.repeat(64));
    const third = (await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '300' })).invoice;
    await testPrisma.workOrderInvoiceMatch.update({ where: { supplierInvoiceId: inv.id }, data: { invoiceDocumentId: docA.id } });
    await testPrisma.workOrderInvoiceMatch.update({ where: { supplierInvoiceId: third.id }, data: { invoiceDocumentId: docB.id } });
    await expectCode(ctx, inv.id, 'DUPLICATE_INVOICE_DOCUMENT', 'BLOCKING');
    await testPrisma.workOrderInvoiceMatch.update({ where: { supplierInvoiceId: third.id }, data: { invoiceDocumentId: null } });

    // Supplier identity.
    await testPrisma.contractorSupplierLink.update({ where: { id: ctx.linkId }, data: { endedAt: new Date() } });
    await expectCode(ctx, inv.id, 'SUPPLIER_LINK_MISSING', 'BLOCKING');
    await testPrisma.contractorSupplierLink.update({ where: { id: ctx.linkId }, data: { endedAt: null } });
    await testPrisma.supplier.update({ where: { id: ctx.supplierId }, data: { status: 'INACTIVE' } });
    await expectCode(ctx, inv.id, 'SUPPLIER_INACTIVE', 'BLOCKING');
    await testPrisma.supplier.update({ where: { id: ctx.supplierId }, data: { status: 'ACTIVE' } });
    const stranger = await createSupplier(app, ctx.accessToken, ctx.property.id, 'Unrelated Plumbing');
    await testPrisma.supplierInvoice.update({ where: { id: third.id }, data: { supplierId: stranger.id } });
    await expectCode(ctx, third.id, 'SUPPLIER_CONTRACTOR_MISMATCH', 'BLOCKING');

    // Extraction-fed rules.
    await expectCode(ctx, inv.id, 'ABN_MISMATCH', 'WARNING', { extracted: { supplierAbn: '11 111 111 111' } });
    await expectCode(ctx, inv.id, 'WORK_ORDER_REFERENCE_MISMATCH', 'WARNING', { extracted: { workOrderReference: 'WO-NOTTHIS' } });
    await expectCode(ctx, inv.id, 'UNAUTHORISED_ADDITIONAL_CHARGES', 'BLOCKING', {
      extracted: { lines: [{ description: 'After-hours surcharge', amount: '250.00', outsideAuthorisedScope: true, variationId: null }] },
    });
    await expectCode(ctx, inv.id, 'GST_ARITHMETIC_MISMATCH', 'BLOCKING', { extracted: { subtotal: '1000.00', gstAmount: '100.00', totalAmount: '1200.00' } });
    const clean = await findings(ctx, inv.id, { extracted: { supplierAbn: '51824753556', workOrderReference: (await testPrisma.workOrder.findUniqueOrThrow({ where: { id: ctx.workOrderId } })).publicReference } });
    expect(clean.findings.map((f) => f.code)).not.toContain('ABN_MISMATCH');
    expect(clean.findings.map((f) => f.code)).not.toContain('WORK_ORDER_REFERENCE_MISMATCH');

    // Work order state.
    await testPrisma.workOrder.update({ where: { id: ctx.workOrderId }, data: { status: 'READY' } });
    await expectCode(ctx, inv.id, 'WORK_ORDER_NOT_ISSUED', 'BLOCKING');
    await testPrisma.workOrder.update({ where: { id: ctx.workOrderId }, data: { status: 'ISSUED' } });
    const closeout = await testPrisma.workOrderFinancialCloseout.create({
      data: {
        organisationId: ctx.organisationId,
        propertyId: ctx.property.id,
        workOrderId: ctx.workOrderId,
        releasedAmount: '0',
        noFurtherObligationsConfirmed: true,
        noFurtherInvoicesExpected: true,
        checklistSnapshot: {},
        closedByUserId: ctx.userId,
      },
    });
    await expectCode(ctx, inv.id, 'WORK_ORDER_FINANCIALLY_CLOSED', 'BLOCKING');
    await testPrisma.workOrderFinancialCloseout.delete({ where: { id: closeout.id } });

    // Entered figures.
    const early = (await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '150', invoiceDate: '2026-07-15' })).invoice;
    await expectCode(ctx, early.id, 'INVOICE_DATE_BEFORE_ISSUANCE', 'WARNING');
    const nzd = (await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '151', declaredCurrencyCode: 'NZD' })).invoice;
    await expectCode(ctx, nzd.id, 'CURRENCY_MISMATCH', 'BLOCKING');
    const oddGst = (await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '1000', gstAmount: '50' })).invoice;
    await expectCode(ctx, oddGst.id, 'GST_RATE_UNUSUAL', 'WARNING');
    const old = (await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '152', invoiceDate: '2025-01-15', dueDate: '2025-02-15' })).invoice;
    await expectCode(ctx, old.id, 'ACCOUNTING_PERIOD_CLOSED', 'BLOCKING');
    await expectCode(ctx, old.id, 'INVOICE_DATE_OUTSIDE_COMMITMENT_YEAR', 'WARNING');

    // Kinds.
    const final = (await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '153', invoiceKind: 'FINAL' })).invoice;
    await expectCode(ctx, final.id, 'COMPLETION_NOT_ACCEPTED', 'BLOCKING');
    const charge = (await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '154', invoiceKind: 'CANCELLATION_CHARGE' })).invoice;
    await expectCode(ctx, charge.id, 'INVOICE_KIND_INVALID', 'BLOCKING');
    const deposit = (await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '155', invoiceKind: 'DEPOSIT' })).invoice;
    await expectCode(ctx, deposit.id, 'DEPOSIT_NOT_PERMITTED', 'BLOCKING');
    await expectCode(ctx, inv.id, 'COMPLETION_EVIDENCE_OUTSTANDING', 'WARNING');
    await expectCode(ctx, third.id, 'INVOICE_DOCUMENT_MISSING', 'WARNING');

    // Allocation.
    const capitalWorks = await testPrisma.financialFund.findFirstOrThrow({ where: { propertyId: ctx.property.id, fundType: 'CAPITAL_WORKS' } });
    await testPrisma.supplierInvoice.update({ where: { id: early.id }, data: { financialFundId: capitalWorks.id } });
    await expectCode(ctx, early.id, 'ALLOCATION_MISMATCH', 'BLOCKING');
    const wrongFund = await createInvoice(app, ctx.accessToken, ctx.workOrderId, { amount: '10', financialFundId: capitalWorks.id });
    expect(wrongFund.status).toBe(422);
    expect(wrongFund.body.error.code).toBe('ALLOCATION_MISMATCH');

    // Commitment integrity.
    const commitment = await testPrisma.purchaseCommitment.findUniqueOrThrow({ where: { workOrderId: ctx.workOrderId } });
    await testPrisma.purchaseCommitment.update({ where: { id: commitment.id }, data: { committedAmount: '9000' } });
    await expectCode(ctx, inv.id, 'COMMITMENT_OUT_OF_SYNC', 'BLOCKING');
    await testPrisma.purchaseCommitment.update({ where: { id: commitment.id }, data: { committedAmount: commitment.committedAmount } });

    // Authority and variations.
    const big = (await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '11500' })).invoice;
    await expectCode(ctx, big.id, 'EXCEEDS_REMAINING_AUTHORITY', 'BLOCKING');
    const variation = await request(app)
      .post(`/api/v1/work-order-variations/work-order/${ctx.workOrderId}`)
      .set(authHeader(ctx.accessToken))
      .send({ description: 'Replace the relay as well', amountDelta: 2000 });
    expect(variation.status, JSON.stringify(variation.body)).toBe(201);
    await expectCode(ctx, big.id, 'DEPENDS_ON_PENDING_VARIATION', 'BLOCKING');
    const info = await expectCode(ctx, inv.id, 'PENDING_VARIATION_EXISTS', 'INFO');
    expect(info.findings.find((f) => f.code === 'PENDING_VARIATION_EXISTS')!.severity).toBe('INFO');
    const authorised = await request(app).post(`/api/v1/work-order-variations/${variation.body.id}/approve`).set(authHeader(ctx.accessToken));
    expect(authorised.status, JSON.stringify(authorised.body)).toBe(200);
    await expectCode(ctx, inv.id, 'REVISED_WORK_ORDER_DOCUMENT_PENDING', 'WARNING');
    const now = await findings(ctx, big.id);
    expect(now.findings.map((f) => f.code)).not.toContain('EXCEEDS_REMAINING_AUTHORITY');
    expect(now.findings.map((f) => f.code)).not.toContain('DEPENDS_ON_PENDING_VARIATION');
  });

  it('GST registration rules (scheme declares REGISTERED after issuance)', async () => {
    const ctx = await invoiceSetup(app, { gst: 'NONE', amount: 11000, breakout: { amountExclGst: '10000.00', gstAmount: '1000.00' } });
    const gstInvoice = (await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '1000', gstAmount: '100' })).invoice;
    await expectCode(ctx, gstInvoice.id, 'GST_REGISTRATION_NOT_DECLARED', 'BLOCKING');
    const noGst = (await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '500' })).invoice;
    await expectCode(ctx, noGst.id, 'GST_TREATMENT_DIFFERS_FROM_QUOTE', 'WARNING');

    await declareGst(app, ctx.accessToken, ctx.property.id, 'REGISTERED');
    const evaluation = await expectCode(ctx, gstInvoice.id, 'COMMITMENT_VALUATION_BASIS_MISMATCH', 'BLOCKING');
    expect(evaluation.findings.map((f) => f.code)).not.toContain('GST_REGISTRATION_NOT_DECLARED');
    await expectCode(ctx, gstInvoice.id, 'TAX_INVOICE_DETAILS_MISSING', 'WARNING');
    await testPrisma.supplier.update({ where: { id: ctx.supplierId }, data: { legalIdentityType: 'ABN', legalIdentityValue: '51824753556' } });
    expect((await findings(ctx, gstInvoice.id)).findings.map((f) => f.code)).not.toContain('TAX_INVOICE_DETAILS_MISSING');
  });

  it('cancelled work order rules', async () => {
    const ctx = await invoiceSetup(app, { amount: 10000 });
    await cancelRetaining(app, ctx.accessToken, ctx.workOrderId, '1000');
    const excess = (await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '1500', invoiceKind: 'RETAINED_OBLIGATION' })).invoice;
    await expectCode(ctx, excess.id, 'EXCEEDS_RETAINED_OBLIGATION', 'BLOCKING');
    const deposit = (await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '10', invoiceKind: 'DEPOSIT' })).invoice;
    await expectCode(ctx, deposit.id, 'INVOICE_KIND_INVALID', 'BLOCKING');
    const fits = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '1000', invoiceKind: 'CANCELLATION_CHARGE' });
    expect(fits.evaluation.status).not.toBe('BLOCKED');
    expect((await approveAcknowledged(app, ctx.accessToken, ctx.workOrderId, fits.invoice.id)).status).toBe(201);
    await expectCode(ctx, excess.id, 'CANCELLED_WITHOUT_RETAINED_OBLIGATION', 'BLOCKING');
  });

  it('a second approved FINAL invoice is an invalid kind', async () => {
    const ctx = await invoiceSetup(app, { amount: 10000 });
    await testPrisma.workOrder.update({ where: { id: ctx.workOrderId }, data: { status: 'COMPLETED' } });
    const first = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '1000', invoiceKind: 'FINAL' });
    expect((await approveAcknowledged(app, ctx.accessToken, ctx.workOrderId, first.invoice.id)).status).toBe(201);
    const second = (await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '1100', invoiceKind: 'FINAL' })).invoice;
    await expectCode(ctx, second.id, 'INVOICE_KIND_INVALID', 'BLOCKING');
  });

  it('every §9 finding code was produced with its stated severity', () => {
    const missing = MATCH_FINDING_CODES.filter((code) => !seen.has(code));
    expect(missing).toEqual([]);
    expect(seen.get('PENDING_VARIATION_EXISTS')).toBe('INFO');
  });
});
