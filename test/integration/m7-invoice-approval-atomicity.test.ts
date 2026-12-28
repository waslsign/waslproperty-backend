import request from 'supertest';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * M7 B3a — design §11 (client §8), ADR-035 §3, ADR-036 §1. Approval of a
 * work-order-linked invoice is ONE transaction: revalidate → post the
 * existing SUPPLIER_INVOICE journal → consume the commitment on the
 * valuation basis → record the match + immutable activity. It is
 * idempotent on the invoice id (and the Idempotency-Key), and posting /
 * consumption succeed or fail together. The generic AP approve delegates
 * linked invoices (no bypass); unlinked invoices keep today's behaviour.
 */

vi.mock('../../src/lib/s3.js', () => ({
  putObjectBytes: vi.fn(async () => undefined),
  getObjectBytes: vi.fn(async () => Buffer.from('%PDF-1.4\n%%EOF\n')),
  deleteObjectBestEffort: vi.fn(async () => undefined),
  presignGet: vi.fn(async (key: string) => `https://s3.example.com/${key}`),
  presignPut: vi.fn(async (key: string) => `https://s3.example.com/${key}`),
}));

import { createApp } from '../../src/app.js';
import { LedgerPostingService } from '../../src/modules/financials/ledger-posting.service.js';
import { PurchaseCommitmentService } from '../../src/modules/financials/purchase-commitment.service.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import { authHeader } from '../helpers/auth.js';
import { ap, commitmentFor, createApprovedInvoice, createSupplier, standardSetup } from '../helpers/m7-fixtures.js';
import {
  approve,
  approveAcknowledged,
  budgetLine,
  consumptionEvents,
  createInvoiceOk,
  declareGst,
  getMatch,
  invoiceSetup,
  journalsFor,
  money,
  TODAY,
} from '../helpers/m7-invoice-fixtures.js';

const app = createApp();

async function expectNothingWritten(workOrderId: string, invoiceId: string) {
  expect(await journalsFor(invoiceId)).toHaveLength(0);
  expect(await consumptionEvents(workOrderId)).toHaveLength(0);
  const commitment = await commitmentFor(workOrderId);
  expect(money(commitment!.consumedAmount)).toBe('0.00');
  const invoice = await testPrisma.supplierInvoice.findUniqueOrThrow({ where: { id: invoiceId } });
  expect(invoice.status).toBe('DRAFT');
  expect(invoice.journalEntryId).toBeNull();
  const match = await testPrisma.workOrderInvoiceMatch.findUniqueOrThrow({ where: { supplierInvoiceId: invoiceId } });
  expect([match.status, match.approvalIdempotencyKey, match.commitmentConsumptionEventId]).toEqual(['DRAFT', null, null]);
  expect(await testPrisma.activityEvent.count({ where: { eventType: 'WORK_ORDER_INVOICE_APPROVED', entityId: workOrderId } })).toBe(0);
}

describe('M7 B3a — atomic work order invoice approval', () => {
  beforeEach(async () => {
    await resetDb();
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('posts the journal and consumes the commitment in one transaction (NOT_REGISTERED: GST expensed, gross = expense)', async () => {
    const ctx = await invoiceSetup(app, { gst: 'NOT_REGISTERED', amount: 10000 });
    const before = await budgetLine(ctx);
    const created = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '3636.36', gstAmount: '363.64' });
    // Receiving / matching alone never posts or consumes (client §17 step 9).
    expect(await journalsFor(created.invoice.id)).toHaveLength(0);
    expect((await budgetLine(ctx)).actual).toBe(before.actual);

    const res = await approveAcknowledged(app, ctx.accessToken, ctx.workOrderId, created.invoice.id, 'key-1');
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.replayed).toBe(false);
    expect(res.body.invoice).toMatchObject({ status: 'APPROVED', gstTreatment: 'NOT_RECOVERABLE', recognisedExpenseAmount: '4000.00' });
    expect(res.body.match).toMatchObject({ status: 'APPROVED', approvedBasisAmount: '4000.00', approvedValuationBasis: 'GST_INCLUSIVE' });

    const [journal] = await journalsFor(created.invoice.id);
    const lines = journal!.lines.map((l) => [l.accountId, money(l.debit), money(l.credit)]);
    expect(lines).toEqual(
      expect.arrayContaining([
        [ctx.expenseId, '4000.00', '0.00'],
        [ctx.accountsPayableId, '0.00', '4000.00'],
      ]),
    );
    expect(lines).toHaveLength(2);
    const commitment = (await commitmentFor(ctx.workOrderId))!;
    expect([money(commitment.consumedAmount), commitment.status]).toEqual(['4000.00', 'OPEN']);
    const events = await consumptionEvents(ctx.workOrderId);
    expect(events).toHaveLength(1);
    expect([events[0]!.sourceType, events[0]!.sourceId, money(events[0]!.amount)]).toEqual(['SUPPLIER_INVOICE', created.invoice.id, '-4000.00']);
    expect(res.body.match.commitmentConsumptionEventId).toBe(events[0]!.id);

    const after = await budgetLine(ctx);
    expect(money(after.actual)).toBe(money(Number(before.actual) + 4000));
    expect(after.available).toBe(before.available); // actual +4,000, outstanding −4,000
    const activity = await testPrisma.activityEvent.findFirstOrThrow({ where: { eventType: 'WORK_ORDER_INVOICE_APPROVED', entityId: ctx.workOrderId } });
    expect(activity.metadata).toMatchObject({ invoiceId: created.invoice.id, journalEntryId: journal!.id, commitmentEventId: events[0]!.id, basisAmount: '4000.00' });
    const match = await testPrisma.workOrderInvoiceMatch.findUniqueOrThrow({ where: { supplierInvoiceId: created.invoice.id } });
    expect(match.approvalSnapshot).toMatchObject({ basisAmount: '4000.00', journalEntryId: journal!.id, gstTreatment: 'NOT_RECOVERABLE' });
  });

  it('replays the same Idempotency-Key (200, nothing written twice) and refuses a different key or a reused key', async () => {
    const ctx = await invoiceSetup(app, { gst: 'NOT_REGISTERED', amount: 10000 });
    const a = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '1000' });
    const b = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '1500' });

    expect((await approveAcknowledged(app, ctx.accessToken, ctx.workOrderId, a.invoice.id, 'retry-key')).status).toBe(201);
    const replay = await approveAcknowledged(app, ctx.accessToken, ctx.workOrderId, a.invoice.id, 'retry-key');
    expect(replay.status).toBe(200);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.invoice.status).toBe('APPROVED');
    // A concurrent double-click with the same key is also a replay.
    const [x, y] = await Promise.all([
      approveAcknowledged(app, ctx.accessToken, ctx.workOrderId, a.invoice.id, 'retry-key'),
      approveAcknowledged(app, ctx.accessToken, ctx.workOrderId, a.invoice.id, 'retry-key'),
    ]);
    expect([x.status, y.status]).toEqual([200, 200]);

    const other = await approveAcknowledged(app, ctx.accessToken, ctx.workOrderId, a.invoice.id, 'other-key');
    expect([other.status, other.body.error.code]).toEqual([409, 'INVOICE_ALREADY_APPROVED']);
    const noKey = await approveAcknowledged(app, ctx.accessToken, ctx.workOrderId, a.invoice.id);
    expect([noKey.status, noKey.body.error.code]).toEqual([409, 'INVOICE_ALREADY_APPROVED']);
    const reused = await approveAcknowledged(app, ctx.accessToken, ctx.workOrderId, b.invoice.id, 'retry-key');
    expect([reused.status, reused.body.error.code]).toEqual([409, 'IDEMPOTENCY_KEY_REUSED']);

    expect(await journalsFor(a.invoice.id)).toHaveLength(1);
    expect(await consumptionEvents(ctx.workOrderId)).toHaveLength(1);
    expect(money((await commitmentFor(ctx.workOrderId))!.consumedAmount)).toBe('1000.00');
    expect(await testPrisma.activityEvent.count({ where: { eventType: 'WORK_ORDER_INVOICE_APPROVED', entityId: ctx.workOrderId } })).toBe(1);
  });

  it('rolls back the consumption when the ledger posting fails (after writing its journal)', async () => {
    const ctx = await invoiceSetup(app, { gst: 'NOT_REGISTERED', amount: 10000 });
    const created = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '2000' });
    const real = LedgerPostingService.prototype.postWithinTransaction;
    vi.spyOn(LedgerPostingService.prototype, 'postWithinTransaction').mockImplementation(async function (this: LedgerPostingService, ...args) {
      await real.apply(this, args); // the journal row IS written inside the transaction …
      throw new Error('simulated posting failure'); // … then the posting step fails
    });
    const res = await approveAcknowledged(app, ctx.accessToken, ctx.workOrderId, created.invoice.id, 'k');
    expect(res.status).toBe(500);
    await expectNothingWritten(ctx.workOrderId, created.invoice.id);
  });

  it('rolls back the journal when the commitment consumption fails (after consuming)', async () => {
    const ctx = await invoiceSetup(app, { gst: 'NOT_REGISTERED', amount: 10000 });
    const created = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '2000' });
    const real = PurchaseCommitmentService.prototype.consumeForInvoiceWithinTransaction;
    const spy = vi
      .spyOn(PurchaseCommitmentService.prototype, 'consumeForInvoiceWithinTransaction')
      .mockImplementation(async function (this: PurchaseCommitmentService, ...args) {
        await real.apply(this, args);
        throw new Error('simulated consumption failure');
      });
    const res = await approveAcknowledged(app, ctx.accessToken, ctx.workOrderId, created.invoice.id, 'k');
    expect(res.status).toBe(500);
    expect(spy).toHaveBeenCalledOnce();
    await expectNothingWritten(ctx.workOrderId, created.invoice.id);

    // Recovery: the same key retried after the fault clears approves exactly once.
    vi.restoreAllMocks();
    const retry = await approveAcknowledged(app, ctx.accessToken, ctx.workOrderId, created.invoice.id, 'k');
    expect(retry.status).toBe(201);
    expect(await journalsFor(created.invoice.id)).toHaveLength(1);
    expect(await consumptionEvents(ctx.workOrderId)).toHaveLength(1);
  });

  it('refuses a closed accounting period with nothing written, and blocked / unacknowledged matches', async () => {
    const ctx = await invoiceSetup(app, { gst: 'NOT_REGISTERED', amount: 10000 });
    const created = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '2000' });

    const unacknowledged = await approve(app, ctx.accessToken, ctx.workOrderId, created.invoice.id, {}, 'k');
    expect([unacknowledged.status, unacknowledged.body.error.code]).toEqual([409, 'MATCH_WARNINGS_NOT_ACKNOWLEDGED']);
    expect(unacknowledged.body.error.details.unacknowledged.map((u: { code: string }) => u.code)).toEqual(
      expect.arrayContaining(['INVOICE_DOCUMENT_MISSING', 'COMPLETION_EVIDENCE_OUTSTANDING']),
    );

    await testPrisma.accountingPeriod.updateMany({ where: { propertyId: ctx.property.id }, data: { status: 'CLOSED' } });
    const closed = await approveAcknowledged(app, ctx.accessToken, ctx.workOrderId, created.invoice.id, 'k');
    expect([closed.status, closed.body.error.code]).toEqual([409, 'INVOICE_MATCH_BLOCKED']);
    expect(closed.body.error.details.findings.map((f: { code: string }) => f.code)).toContain('ACCOUNTING_PERIOD_CLOSED');
    await expectNothingWritten(ctx.workOrderId, created.invoice.id);
  });

  it('delegates the generic AP approve of a linked invoice to the work order path (no bypass, same acknowledgement)', async () => {
    const ctx = await invoiceSetup(app, { gst: 'NOT_REGISTERED', amount: 10000 });
    const created = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '2500' });
    const generic = (body: Record<string, unknown>) =>
      request(app).post(`${ap(ctx.property.id)}/invoices/${created.invoice.id}/approve`).set(authHeader(ctx.accessToken)).send(body);

    const refused = await generic({});
    expect([refused.status, refused.body.error.code]).toEqual([409, 'MATCH_WARNINGS_NOT_ACKNOWLEDGED']);
    await expectNothingWritten(ctx.workOrderId, created.invoice.id);

    // A blocked match is blocked on the generic route too.
    await testPrisma.purchaseCommitment.update({ where: { workOrderId: ctx.workOrderId }, data: { committedAmount: { increment: 1 } } });
    const blocked = await generic({ acknowledgedWarningCodes: ['INVOICE_DOCUMENT_MISSING', 'COMPLETION_EVIDENCE_OUTSTANDING'] });
    expect([blocked.status, blocked.body.error.code]).toEqual([409, 'INVOICE_MATCH_BLOCKED']);
    await testPrisma.purchaseCommitment.update({ where: { workOrderId: ctx.workOrderId }, data: { committedAmount: { decrement: 1 } } });

    const ok = await generic({ acknowledgedWarningCodes: ['INVOICE_DOCUMENT_MISSING', 'COMPLETION_EVIDENCE_OUTSTANDING'] });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body).toMatchObject({ status: 'APPROVED', workOrder: { id: ctx.workOrderId } });
    expect(money((await commitmentFor(ctx.workOrderId))!.consumedAmount)).toBe('2500.00');
    expect((await testPrisma.workOrderInvoiceMatch.findUniqueOrThrow({ where: { supplierInvoiceId: created.invoice.id } })).status).toBe('APPROVED');

    // The generic void cannot desync a linked invoice either.
    const other = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '100' });
    const voided = await request(app).post(`${ap(ctx.property.id)}/invoices/${other.invoice.id}/void`).set(authHeader(ctx.accessToken));
    expect(voided.status).toBe(409);
  });

  it('keeps unlinked invoices on the legacy posting (NOT_DECLARED with GST → GST receivable) and expenses GST on NOT_REGISTERED', async () => {
    const legacy = await standardSetup(app);
    const supplier = await createSupplier(app, legacy.accessToken, legacy.property.id);
    const inv = await createApprovedInvoice(app, legacy.accessToken, legacy.property.id, {
      supplierId: supplier.id,
      financialFundId: legacy.administrationFundId,
      expenseAccountId: legacy.expenseId,
      invoiceNumber: 'G4-UNLINKED',
      invoiceDate: TODAY,
      amount: 400,
      gstAmount: 40,
    });
    const [journal] = await journalsFor(inv.id);
    expect(journal!.lines.map((l) => [l.accountId, money(l.debit), money(l.credit)])).toEqual(
      expect.arrayContaining([
        [legacy.expenseId, '400.00', '0.00'],
        [legacy.gstReceivableId, '40.00', '0.00'],
        [legacy.accountsPayableId, '0.00', '440.00'],
      ]),
    );
    expect((await testPrisma.supplierInvoice.findUniqueOrThrow({ where: { id: inv.id } })).gstTreatment).toBe('RECOVERABLE');

    const ctx = await invoiceSetup(app, { gst: 'NOT_REGISTERED' });
    const unlinked = await createApprovedInvoice(app, ctx.accessToken, ctx.property.id, {
      supplierId: ctx.supplierId,
      financialFundId: ctx.administrationFundId,
      expenseAccountId: ctx.expenseId,
      invoiceNumber: 'NR-UNLINKED',
      invoiceDate: TODAY,
      amount: 100,
      gstAmount: 10,
    });
    const [nr] = await journalsFor(unlinked.id);
    expect(nr!.lines.map((l) => [l.accountId, money(l.debit), money(l.credit)])).toEqual([
      [ctx.expenseId, '110.00', '0.00'],
      [ctx.accountsPayableId, '0.00', '110.00'],
    ]);
    const stored = await testPrisma.supplierInvoice.findUniqueOrThrow({ where: { id: unlinked.id } });
    expect([stored.gstTreatment, money(stored.recognisedExpenseAmount!)]).toEqual(['NOT_RECOVERABLE', '110.00']);
    // An unlinked invoice never touches the work order commitment.
    expect(money((await commitmentFor(ctx.workOrderId))!.consumedAmount)).toBe('0.00');
  });

  describe('GST registration and valuation basis (ADR-035)', () => {
    it('G1 REGISTERED: gross liability = expense + GST receivable; consumption = ex-GST expense', async () => {
      const ctx = await invoiceSetup(app, {
        gst: 'REGISTERED',
        amount: 8800,
        breakout: { amountExclGst: '8000.00', gstAmount: '800.00' },
        supplierAbn: '51 824 753 556',
      });
      await testPrisma.contractor.update({ where: { id: ctx.contractorId }, data: { businessNumber: '51824753556' } });
      const commitment = (await commitmentFor(ctx.workOrderId))!;
      expect([commitment.valuationBasis, money(commitment.committedAmount)]).toEqual(['GST_EXCLUSIVE', '8000.00']);
      const before = await budgetLine(ctx);

      const created = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '4000', gstAmount: '400' });
      const res = await approveAcknowledged(app, ctx.accessToken, ctx.workOrderId, created.invoice.id, 'g1');
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body.invoice).toMatchObject({ gstTreatment: 'RECOVERABLE', recognisedExpenseAmount: '4000.00', totalAmount: '4400.00' });
      const [journal] = await journalsFor(created.invoice.id);
      expect(journal!.lines.map((l) => [l.accountId, money(l.debit), money(l.credit)])).toEqual(
        expect.arrayContaining([
          [ctx.expenseId, '4000.00', '0.00'],
          [ctx.gstReceivableId, '400.00', '0.00'],
          [ctx.accountsPayableId, '0.00', '4400.00'],
        ]),
      );
      expect(money((await commitmentFor(ctx.workOrderId))!.consumedAmount)).toBe('4000.00');
      const after = await budgetLine(ctx);
      expect(money(Number(after.actual) - Number(before.actual))).toBe('4000.00');
      expect(after.available).toBe(before.available);
    });

    it('G3: a GST_INCLUSIVE commitment with a recoverable invoice is blocked until the audited basis correction', async () => {
      const ctx = await invoiceSetup(app, { gst: 'NONE', amount: 11000, breakout: { amountExclGst: '10000.00', gstAmount: '1000.00' }, supplierAbn: '51824753556' });
      expect((await commitmentFor(ctx.workOrderId))!.valuationBasis).toBe('GST_INCLUSIVE');
      await declareGst(app, ctx.accessToken, ctx.property.id, 'REGISTERED');
      const created = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '4000', gstAmount: '400' });
      const blocked = await approveAcknowledged(app, ctx.accessToken, ctx.workOrderId, created.invoice.id, 'g3');
      expect(blocked.body.error.details.findings.map((f: { code: string }) => f.code)).toContain('COMMITMENT_VALUATION_BASIS_MISMATCH');

      const correction = (value: string) =>
        request(app)
          .post(`/api/v1/work-orders/${ctx.workOrderId}/commitment/valuation-basis-correction`)
          .set(authHeader(ctx.accessToken))
          .send({ authorisedTotalExclGst: value, reason: 'Scheme registered for GST; value ex-GST' });
      const outOfRange = await correction('9999.00');
      expect([outOfRange.status, outOfRange.body.error.code]).toEqual([422, 'VALUATION_BASIS_CORRECTION_OUT_OF_RANGE']);
      const corrected = await correction('10000.00');
      expect(corrected.status, JSON.stringify(corrected.body)).toBe(200);
      expect(corrected.body).toMatchObject({ valuationBasis: 'GST_EXCLUSIVE', committedAmount: '10000.00' });
      const adjusted = (await commitmentFor(ctx.workOrderId))!.events.find((e) => e.sourceType === 'VALUATION_BASIS_CORRECTION')!;
      expect([adjusted.eventType, money(adjusted.amount)]).toEqual(['ADJUSTED', '-1000.00']);

      const ok = await approveAcknowledged(app, ctx.accessToken, ctx.workOrderId, created.invoice.id, 'g3');
      expect(ok.status, JSON.stringify(ok.body)).toBe(201);
      expect(money((await commitmentFor(ctx.workOrderId))!.consumedAmount)).toBe('4000.00');
      const again = await correction('10000.00');
      expect([again.status, again.body.error.code]).toEqual([409, 'VALUATION_BASIS_CORRECTION_NOT_POSSIBLE']);
    });

    it('G4 NOT_DECLARED: a linked invoice with GST is blocked; a GST-free one expenses the total', async () => {
      const ctx = await invoiceSetup(app, { gst: 'NONE', amount: 10000 });
      const withGst = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '400', gstAmount: '40' });
      const blocked = await approveAcknowledged(app, ctx.accessToken, ctx.workOrderId, withGst.invoice.id);
      expect(blocked.body.error.details.findings.map((f: { code: string }) => f.code)).toContain('GST_REGISTRATION_NOT_DECLARED');
      const gstFree = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '500', gstAmount: '0' });
      const ok = await approveAcknowledged(app, ctx.accessToken, ctx.workOrderId, gstFree.invoice.id);
      expect(ok.status, JSON.stringify(ok.body)).toBe(201);
      expect(ok.body.invoice).toMatchObject({ gstTreatment: 'NO_GST', recognisedExpenseAmount: '500.00' });
      expect(money((await commitmentFor(ctx.workOrderId))!.consumedAmount)).toBe('500.00');
    });
  });

  it('a non-matching evaluation is informational only — GET …/match never writes', async () => {
    const ctx = await invoiceSetup(app, { gst: 'NOT_REGISTERED' });
    const created = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '20000' });
    const before = await testPrisma.workOrderInvoiceMatch.findUniqueOrThrow({ where: { supplierInvoiceId: created.invoice.id } });
    const match = await getMatch(app, ctx.accessToken, ctx.workOrderId, created.invoice.id);
    expect(match.body.status).toBe('BLOCKED');
    const after = await testPrisma.workOrderInvoiceMatch.findUniqueOrThrow({ where: { supplierInvoiceId: created.invoice.id } });
    expect(after.lastEvaluatedAt).toEqual(before.lastEvaluatedAt);
    await expectNothingWritten(ctx.workOrderId, created.invoice.id);
  });
});
