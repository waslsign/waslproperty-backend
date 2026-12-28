import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * M7 B3a — ADR-036 §5 (design §11.4): reversing an approved work order
 * invoice reverses its journal and, before financial closeout, restores the
 * consumed commitment (CONSUMPTION_REVERSED); after closeout nothing is
 * restored. Invoices with applied payments are not reversible until the
 * allocation is reversed. Payments settle AP without re-recognising expense.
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
import { ap, commitmentFor, createApprovedInvoice } from '../helpers/m7-fixtures.js';
import {
  TODAY,
  approveAcknowledged,
  budgetLine,
  createInvoiceOk,
  invoiceSetup,
  journalsFor,
  money,
  pay,
  reverse,
  woInvoices,
} from '../helpers/m7-invoice-fixtures.js';
import { PurchaseCommitmentService } from '../../src/modules/financials/purchase-commitment.service.js';
import type { InvoiceCtx } from '../helpers/m7-invoice-fixtures.js';

const app = createApp();

async function approvedInvoice(ctx: InvoiceCtx, amount: string, extra: Record<string, unknown> = {}) {
  const created = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount, ...extra });
  const res = await approveAcknowledged(app, ctx.accessToken, ctx.workOrderId, created.invoice.id);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return created.invoice;
}

/** B3b owns the closeout endpoint; this simulates its committed effect. */
async function simulateCloseout(ctx: InvoiceCtx) {
  const commitment = (await commitmentFor(ctx.workOrderId))!;
  const closeoutId = randomUUID();
  await testPrisma.$transaction(async (tx) => {
    const released = await new PurchaseCommitmentService(testPrisma).closeLifecycleCommitmentWithinTransaction(
      tx,
      ctx.organisationId,
      { userId: ctx.userId, organisationId: ctx.organisationId, orgRole: 'OWNER' },
      commitment.id,
      closeoutId,
      'Financial closeout',
    );
    await tx.workOrderFinancialCloseout.create({
      data: {
        id: closeoutId,
        organisationId: ctx.organisationId,
        propertyId: ctx.property.id,
        workOrderId: ctx.workOrderId,
        purchaseCommitmentId: commitment.id,
        releasedAmount: released.releasedAmount,
        releaseEventId: released.releaseEventId,
        noFurtherObligationsConfirmed: true,
        noFurtherInvoicesExpected: true,
        checklistSnapshot: {},
        closedByUserId: ctx.userId,
      },
    });
  });
}

describe('M7 B3a — credits and reversals', () => {
  beforeEach(async () => {
    await resetDb();
    vi.clearAllMocks();
  });
  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('reversal before closeout reverses the journal and restores the consumed commitment', async () => {
    const ctx = await invoiceSetup(app, { amount: 10000 });
    const before = await budgetLine(ctx);
    const invoice = await approvedInvoice(ctx, '4000');
    const afterApproval = await budgetLine(ctx);
    expect(money(afterApproval.available)).toBe(money(before.available));

    // The generic ledger reversal cannot bypass the AP subledger.
    const [journal] = await journalsFor(invoice.id);
    const generic = await request(app)
      .post(`/api/v1/properties/${ctx.property.id}/financials/journals/${journal.id}/reverse`)
      .set(authHeader(ctx.accessToken))
      .send({ reason: 'Trying to bypass AP' });
    expect(generic.status).toBeGreaterThanOrEqual(400);
    expect(generic.status).toBeLessThan(500);

    const res = await reverse(app, ctx.accessToken, ctx.workOrderId, invoice.id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.invoice.status).toBe('REVERSED');
    expect(res.body.invoice.reversalJournalEntryId).toBeTruthy();
    expect(res.body.invoice.reversalReason).toBe('Supplier credited the invoice in full');
    expect(res.body.match.status).toBe('REVERSED');
    expect(res.body.match.consumptionRestored).toBe(true);

    const c = (await commitmentFor(ctx.workOrderId))!;
    expect(money(c.consumedAmount)).toBe('0.00');
    expect(c.status).toBe('OPEN');
    const restored = c.events.filter((e) => e.eventType === 'CONSUMPTION_REVERSED');
    expect(restored).toHaveLength(1);
    expect(money(restored[0].amount)).toBe('4000.00');
    expect(restored[0].sourceId).toBe(invoice.id);

    const journals = await testPrisma.journalEntry.findMany({ where: { OR: [{ sourceId: invoice.id }, { reversalOfJournalId: journal.id }] } });
    expect(journals).toHaveLength(2);
    const afterReversal = await budgetLine(ctx);
    expect(money(afterReversal.actual)).toBe(money(before.actual));
    expect(money(afterReversal.available)).toBe(money(before.available));

    const activity = await testPrisma.activityEvent.findFirst({ where: { eventType: 'WORK_ORDER_INVOICE_REVERSED', entityId: ctx.workOrderId } });
    expect(activity).toBeTruthy();

    // Reversing twice is refused; the invoice number can be reused by a replacement.
    expect((await reverse(app, ctx.accessToken, ctx.workOrderId, invoice.id)).body.error.code).toBe('INVOICE_NOT_REVERSIBLE');
    const replacement = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '3800', invoiceNumber: invoice.invoiceNumber });
    expect(replacement.evaluation.findings.map((f) => f.code)).not.toContain('DUPLICATE_INVOICE_NUMBER');
    const second = await approveAcknowledged(app, ctx.accessToken, ctx.workOrderId, replacement.invoice.id);
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    expect(money((await commitmentFor(ctx.workOrderId))!.consumedAmount)).toBe('3800.00');
  });

  it('payments settle AP without re-recognising expense; paid invoices are not reversible until the allocation is reversed', async () => {
    const ctx = await invoiceSetup(app, { amount: 10000 });
    const invoice = await approvedInvoice(ctx, '2500');
    const beforePayment = await budgetLine(ctx);
    const payment = await pay(app, ctx, invoice.id, '2500');
    const afterPayment = await budgetLine(ctx);
    expect(money(afterPayment.actual)).toBe(money(beforePayment.actual));
    expect(money(afterPayment.available)).toBe(money(beforePayment.available));
    expect(money((await commitmentFor(ctx.workOrderId))!.consumedAmount)).toBe('2500.00');

    const blocked = await reverse(app, ctx.accessToken, ctx.workOrderId, invoice.id);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('INVOICE_HAS_PAYMENTS');
    expect(blocked.body.error.details.appliedAllocations).toBe(1);

    const undo = await request(app)
      .post(`${ap(ctx.property.id)}/payment-allocations/${payment.allocations[0].id}/reverse`)
      .set(authHeader(ctx.accessToken))
      .send({ reason: 'Payment applied to the wrong invoice' });
    expect(undo.status, JSON.stringify(undo.body)).toBeLessThan(300);

    const ok = await reverse(app, ctx.accessToken, ctx.workOrderId, invoice.id);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(money((await commitmentFor(ctx.workOrderId))!.consumedAmount)).toBe('0.00');
  });

  it('after financial closeout a reversal never restores the commitment', async () => {
    const ctx = await invoiceSetup(app, { amount: 10000 });
    const invoice = await approvedInvoice(ctx, '4000');
    await simulateCloseout(ctx);
    const closed = (await commitmentFor(ctx.workOrderId))!;
    expect(closed.status).toBe('CLOSED');
    expect(money(closed.releasedAmount)).toBe('6000.00');

    const res = await reverse(app, ctx.accessToken, ctx.workOrderId, invoice.id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.match.consumptionRestored).toBe(false);
    const after = (await commitmentFor(ctx.workOrderId))!;
    expect(after.status).toBe('CLOSED');
    expect(money(after.consumedAmount)).toBe('4000.00');
    expect(after.events.filter((e) => e.eventType === 'CONSUMPTION_REVERSED')).toHaveLength(0);
    expect(await testPrisma.journalEntry.count({ where: { reversalOfJournalId: (await journalsFor(invoice.id))[0].id } })).toBe(1);

    // Writes on a financially closed work order are refused.
    const created = await request(app)
      .post(woInvoices(ctx.workOrderId))
      .set(authHeader(ctx.accessToken))
      .send({ invoiceNumber: 'LATE-1', invoiceDate: TODAY, dueDate: TODAY, amount: '100', gstAmount: '0', invoiceKind: 'PROGRESS' });
    expect(created.status).toBe(409);
    expect(created.body.error.code).toBe('WORK_ORDER_FINANCIALLY_CLOSED');
  });

  it('the generic AP reverse route delegates for linked invoices and reverses unlinked ones', async () => {
    const ctx = await invoiceSetup(app, { amount: 10000 });
    const linked = await approvedInvoice(ctx, '1500');
    const generic = await request(app)
      .post(`${ap(ctx.property.id)}/invoices/${linked.id}/reverse`)
      .set(authHeader(ctx.accessToken))
      .send({ reason: 'Supplier issued a credit note' });
    expect(generic.status, JSON.stringify(generic.body)).toBe(200);
    expect(generic.body.status).toBe('REVERSED');
    expect(generic.body.workOrder.id).toBe(ctx.workOrderId);
    const match = await testPrisma.workOrderInvoiceMatch.findFirstOrThrow({ where: { supplierInvoiceId: linked.id } });
    expect(match.status).toBe('REVERSED');
    expect(match.consumptionRestored).toBe(true);
    expect(money((await commitmentFor(ctx.workOrderId))!.consumedAmount)).toBe('0.00');

    const unlinked = await createApprovedInvoice(app, ctx.accessToken, ctx.property.id, {
      supplierId: ctx.supplierId,
      financialFundId: ctx.administrationFundId,
      expenseAccountId: ctx.expenseId,
      invoiceNumber: 'UNLINKED-1',
      invoiceDate: TODAY,
      amount: 300,
      gstAmount: 0,
    });
    const reversed = await request(app)
      .post(`${ap(ctx.property.id)}/invoices/${unlinked.id}/reverse`)
      .set(authHeader(ctx.accessToken))
      .send({ reason: 'Duplicate entry' });
    expect(reversed.status, JSON.stringify(reversed.body)).toBe(200);
    expect(reversed.body.status).toBe('REVERSED');
    expect(reversed.body.reversalJournalEntryId).toBeTruthy();
    expect(reversed.body.workOrder).toBeNull();

    const draft = await request(app)
      .post(`${ap(ctx.property.id)}/invoices`)
      .set(authHeader(ctx.accessToken))
      .send({ supplierId: ctx.supplierId, financialFundId: ctx.administrationFundId, expenseAccountId: ctx.expenseId, invoiceNumber: 'DRAFT-1', invoiceDate: TODAY, dueDate: TODAY, amount: 50, gstAmount: 0 });
    expect(draft.status).toBe(201);
    const draftReverse = await request(app)
      .post(`${ap(ctx.property.id)}/invoices/${draft.body.id}/reverse`)
      .set(authHeader(ctx.accessToken))
      .send({ reason: 'Not yet approved' });
    expect(draftReverse.status).toBe(409);
    expect(draftReverse.body.error.code).toBe('INVOICE_NOT_REVERSIBLE');
  });
});
