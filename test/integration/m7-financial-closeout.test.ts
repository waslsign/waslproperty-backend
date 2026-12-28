import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * M7 B3b — design §16 / ADR-036 §5 (client §11, §12): operational completion
 * is not financial closeout; closeout re-checks everything under the work
 * order → commitment locks, releases the unused commitment through the
 * commitment service (never automatically), never touches a journal,
 * revokes submission links, and "financially closed" is derived only once
 * closed out AND fully paid. A cancelled work order stays CANCELLED.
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
import { authHeader, registerTestUser } from '../helpers/auth.js';
import { commitmentFor, roleToken } from '../helpers/m7-fixtures.js';
import {
  approveAcknowledged,
  cancelRetaining,
  createInvoiceOk,
  invoiceSetup,
  money,
  pay,
  type InvoiceCtx,
} from '../helpers/m7-invoice-fixtures.js';

const app = createApp();

const closeoutPath = (id: string) => `/api/v1/work-orders/${id}/financial-closeout`;
const statusPath = (id: string) => `/api/v1/work-orders/${id}/financial-status`;

function readiness(token: string, workOrderId: string) {
  return request(app).get(closeoutPath(workOrderId)).set(authHeader(token));
}
function closeOut(token: string, workOrderId: string, body: Record<string, unknown>) {
  return request(app).post(closeoutPath(workOrderId)).set(authHeader(token)).send(body);
}
const CONFIRM = { noFurtherObligationsConfirmed: true, noFurtherInvoicesExpected: true };

async function acceptCompletion(ctx: InvoiceCtx) {
  const res = await request(app).post(`/api/v1/work-orders/${ctx.workOrderId}/completion/accept`).set(authHeader(ctx.accessToken)).send({});
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

async function approvedInvoice(ctx: InvoiceCtx, amount: string, kind = 'PROGRESS') {
  const inv = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount, invoiceKind: kind });
  const res = await approveAcknowledged(app, ctx.accessToken, ctx.workOrderId, inv.invoice.id, `k-${inv.invoice.id}`);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return inv.invoice.id;
}

describe('M7 B3b — financial closeout', () => {
  beforeEach(async () => {
    await resetDb();
  });
  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('completion never releases; closeout re-checks, releases the unused commitment once, never posts a journal, revokes links', async () => {
    const ctx = await invoiceSetup(app, { amount: 10000 });
    const invoiceId = await approvedInvoice(ctx, '4000');

    // Not yet accepted → blocked, nothing released.
    const early = await closeOut(ctx.accessToken, ctx.workOrderId, { ...CONFIRM, expectedReleaseAmount: '6000.00' });
    expect(early.status).toBe(422);
    expect(early.body.error.code).toBe('FINANCIAL_CLOSEOUT_BLOCKED');
    const failed = (early.body.error.details.checks as Array<{ code: string; satisfied: boolean }>).filter((c) => !c.satisfied).map((c) => c.code);
    expect(failed).toEqual(['COMPLETION_ACCEPTED']);

    const link = await request(app)
      .post(`/api/v1/work-orders/${ctx.workOrderId}/submission-links`)
      .set(authHeader(ctx.accessToken))
      .send({ purposes: ['COMPLETION_FEEDBACK'] });
    expect(link.status, JSON.stringify(link.body)).toBe(201);

    await acceptCompletion(ctx);
    // COMPLETED does not release anything (no auto-release).
    const afterAccept = (await commitmentFor(ctx.workOrderId))!;
    expect(afterAccept.status).toBe('OPEN');
    expect(money(afterAccept.releasedAmount)).toBe('0.00');
    expect(money(afterAccept.committedAmount.minus(afterAccept.consumedAmount))).toBe('6000.00');

    const ready = await readiness(ctx.accessToken, ctx.workOrderId);
    expect(ready.status).toBe(200);
    expect(ready.body).toMatchObject({ applicable: true, alreadyClosed: false, releasableAmount: '6000.00', canClose: true, viewer: { canRecordCloseout: true } });
    expect(ready.body.requiredConfirmations).toEqual(['noFurtherObligationsConfirmed', 'noFurtherInvoicesExpected']);

    const unconfirmed = await closeOut(ctx.accessToken, ctx.workOrderId, { noFurtherObligationsConfirmed: true, noFurtherInvoicesExpected: false, expectedReleaseAmount: '6000.00' });
    expect(unconfirmed.status).toBe(422);
    expect(unconfirmed.body.error.details.checks.find((c: { code: string }) => c.code === 'OBLIGATIONS_CONFIRMED').satisfied).toBe(false);

    const stale = await closeOut(ctx.accessToken, ctx.workOrderId, { ...CONFIRM, expectedReleaseAmount: '5000.00' });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('CLOSEOUT_RELEASE_AMOUNT_CHANGED');
    expect(stale.body.error.details).toEqual({ expectedReleaseAmount: '5000.00', currentReleaseAmount: '6000.00' });

    const journalsBefore = await testPrisma.journalEntry.count();
    const res = await closeOut(ctx.accessToken, ctx.workOrderId, { ...CONFIRM, expectedReleaseAmount: '6000.00', notes: 'All work invoiced' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.closeout).toMatchObject({ releasedAmount: '6000.00', noFurtherObligationsConfirmed: true, notes: 'All work invoiced' });
    expect(await testPrisma.journalEntry.count()).toBe(journalsBefore);

    const commitment = (await commitmentFor(ctx.workOrderId))!;
    expect(commitment.status).toBe('CLOSED');
    expect(money(commitment.releasedAmount)).toBe('6000.00');
    const release = commitment.events.filter((e) => e.sourceType === 'WORK_ORDER_FINANCIAL_CLOSEOUT');
    expect(release).toHaveLength(1);
    expect(release[0].sourceId).toBe(res.body.closeout.id);
    expect(res.body.closeout.releaseEventId).toBe(release[0].id);

    const tokens = await testPrisma.workOrderSubmissionToken.findMany({ where: { workOrderId: ctx.workOrderId } });
    expect(tokens.length).toBeGreaterThan(0);
    expect(tokens.every((t) => t.revokedReason === 'FINANCIALLY_CLOSED')).toBe(true);
    expect(await testPrisma.activityEvent.count({ where: { eventType: 'WORK_ORDER_FINANCIAL_CLOSEOUT', entityId: ctx.workOrderId } })).toBe(1);
    expect(await testPrisma.activityEvent.count({ where: { eventType: 'PURCHASE_COMMITMENT_RELEASED', entityId: commitment.id } })).toBe(1);

    // Closed out but unpaid → not FINANCIALLY_CLOSED yet.
    expect(res.body.financialStatus).toMatchObject({ paymentStatus: 'UNPAID', financialStage: 'OUTSTANDING_OBLIGATIONS', financiallyClosed: false });
    const again = await closeOut(ctx.accessToken, ctx.workOrderId, { ...CONFIRM, expectedReleaseAmount: '0.00' });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('CLOSEOUT_ALREADY_RECORDED');

    // Writes freeze; payments remain possible.
    const variation = await request(app)
      .post(`/api/v1/work-order-variations/work-order/${ctx.workOrderId}`)
      .set(authHeader(ctx.accessToken))
      .send({ description: 'More work', amountDelta: 500 });
    expect(variation.status).toBe(409);
    expect(variation.body.error.code).toBe('WORK_ORDER_FINANCIALLY_CLOSED');

    await pay(app, ctx, invoiceId, '1500.00');
    const partial = await request(app).get(statusPath(ctx.workOrderId)).set(authHeader(ctx.accessToken));
    expect(partial.body).toMatchObject({ paymentStatus: 'PARTIALLY_PAID', financialStage: 'PARTIALLY_PAID', totals: { approvedGross: '4000.00', paid: '1500.00', outstandingLiability: '2500.00' } });
    await pay(app, ctx, invoiceId, '2500.00');
    const closed = await request(app).get(statusPath(ctx.workOrderId)).set(authHeader(ctx.accessToken));
    expect(closed.body).toMatchObject({ paymentStatus: 'FULLY_PAID', financialStage: 'FINANCIALLY_CLOSED', financiallyClosed: true, workOrderStatus: 'COMPLETED' });
    expect(closed.body.commitment).toMatchObject({ status: 'CLOSED', committed: '10000.00', consumed: '4000.00', released: '6000.00', outstanding: '0.00' });
  });

  it('draft invoices, unprocessed submissions and pending variations block closeout', async () => {
    const ctx = await invoiceSetup(app, { amount: 10000 });
    await acceptCompletion(ctx);
    await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '1000' });
    const variation = await request(app)
      .post(`/api/v1/work-order-variations/work-order/${ctx.workOrderId}`)
      .set(authHeader(ctx.accessToken))
      .send({ description: 'Extra relay', amountDelta: 500 });
    expect(variation.status, JSON.stringify(variation.body)).toBe(201);
    await testPrisma.workOrderSubmission.create({
      data: {
        organisationId: ctx.organisationId,
        propertyId: ctx.property.id,
        workOrderId: ctx.workOrderId,
        contractorId: ctx.contractorId,
        kind: 'INVOICE',
        channel: 'STAFF_RECORDED',
        status: 'RECEIVED',
        declaredInvoiceNumber: 'C-1',
        declaredTotalAmount: '100.00',
        declaredGstAmount: '0.00',
        declaredCurrencyCode: 'AUD',
        declaredInvoiceKind: 'PROGRESS',
      },
    });

    const ready = await readiness(ctx.accessToken, ctx.workOrderId);
    expect(ready.body.canClose).toBe(false);
    const unmet = (ready.body.checks as Array<{ code: string; satisfied: boolean }>).filter((c) => !c.satisfied).map((c) => c.code);
    expect(unmet.sort()).toEqual(['NO_DRAFT_INVOICES', 'NO_PENDING_VARIATIONS', 'NO_UNPROCESSED_INVOICE_SUBMISSIONS']);
    const status = await request(app).get(statusPath(ctx.workOrderId)).set(authHeader(ctx.accessToken));
    expect(status.body).toMatchObject({ financialStage: 'INVOICE_REVIEW', invoiceCounts: { received: 1, awaitingReview: 1 } });

    const res = await closeOut(ctx.accessToken, ctx.workOrderId, { ...CONFIRM, expectedReleaseAmount: '10000.00' });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('FINANCIAL_CLOSEOUT_BLOCKED');
    expect((await commitmentFor(ctx.workOrderId))!.status).toBe('OPEN');
  });

  it('only financials.manage + financials.approve may close out; reads need financials.view; other orgs get 404', async () => {
    const ctx = await invoiceSetup(app, { amount: 10000 });
    await acceptCompletion(ctx);
    const pm = await roleToken(app, ctx.accessToken, ctx.organisationId, ctx.property.id, 'PROPERTY_MANAGER');
    const fm = await roleToken(app, ctx.accessToken, ctx.organisationId, ctx.property.id, 'FACILITY_MANAGER');
    const other = await registerTestUser(app);

    const pmRead = await readiness(pm, ctx.workOrderId);
    expect(pmRead.status).toBe(200);
    expect(pmRead.body.viewer.canRecordCloseout).toBe(false);
    const pmPost = await closeOut(pm, ctx.workOrderId, { ...CONFIRM, expectedReleaseAmount: '10000.00' });
    expect(pmPost.status).toBe(403);
    expect(pmPost.body.error.code).toBe('CLOSEOUT_REQUIRES_FINANCIAL_APPROVAL');
    expect((await readiness(fm, ctx.workOrderId)).status).toBe(403);
    expect((await request(app).get(statusPath(ctx.workOrderId)).set(authHeader(fm))).status).toBe(403);
    expect((await closeOut(fm, ctx.workOrderId, { ...CONFIRM, expectedReleaseAmount: '10000.00' })).status).toBe(403);
    expect((await readiness(other.accessToken, ctx.workOrderId)).status).toBe(404);
    expect((await closeOut(other.accessToken, ctx.workOrderId, { ...CONFIRM, expectedReleaseAmount: '10000.00' })).status).toBe(404);
    expect(await testPrisma.workOrderFinancialCloseout.count()).toBe(0);
    expect((await commitmentFor(ctx.workOrderId))!.status).toBe('OPEN');
  });

  it('no commitment and no invoices → CLOSEOUT_NOT_APPLICABLE and financial stage NOT_APPLICABLE', async () => {
    const ctx = await invoiceSetup(app, { amount: 10000, issue: false });
    const status = await request(app).get(statusPath(ctx.workOrderId)).set(authHeader(ctx.accessToken));
    expect(status.body).toMatchObject({ applicable: false, financialStage: 'NOT_APPLICABLE', paymentStatus: 'NONE', commitment: null });
    const ready = await readiness(ctx.accessToken, ctx.workOrderId);
    expect(ready.body).toMatchObject({ applicable: false, canClose: false, checks: [] });
    const res = await closeOut(ctx.accessToken, ctx.workOrderId, { ...CONFIRM, expectedReleaseAmount: '0.00' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CLOSEOUT_NOT_APPLICABLE');
  });

  it('cancelled work order: retained 3,500, invoice 3,000, closeout releases the 500, stays CANCELLED, closes once paid', async () => {
    const ctx = await invoiceSetup(app, { amount: 10000 });
    await cancelRetaining(app, ctx.accessToken, ctx.workOrderId, '3500');
    const invoiceId = await approvedInvoice(ctx, '3000', 'CANCELLATION_CHARGE');
    const before = (await commitmentFor(ctx.workOrderId))!;
    expect(before.status).toBe('OPEN');
    expect(money(before.committedAmount.minus(before.consumedAmount).minus(before.releasedAmount))).toBe('500.00');
    const status = await request(app).get(statusPath(ctx.workOrderId)).set(authHeader(ctx.accessToken));
    expect(status.body).toMatchObject({ workOrderStatus: 'CANCELLED', financialStage: 'OUTSTANDING_OBLIGATIONS' });

    const ready = await readiness(ctx.accessToken, ctx.workOrderId);
    expect(ready.body).toMatchObject({ canClose: true, releasableAmount: '500.00' });
    const res = await closeOut(ctx.accessToken, ctx.workOrderId, { ...CONFIRM, expectedReleaseAmount: '500.00' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.closeout.releasedAmount).toBe('500.00');

    await pay(app, ctx, invoiceId, '3000.00');
    const closed = await request(app).get(statusPath(ctx.workOrderId)).set(authHeader(ctx.accessToken));
    expect(closed.body).toMatchObject({ workOrderStatus: 'CANCELLED', financialStage: 'FINANCIALLY_CLOSED', paymentStatus: 'FULLY_PAID' });
    expect((await testPrisma.workOrder.findUniqueOrThrow({ where: { id: ctx.workOrderId } })).status).toBe('CANCELLED');
  });

  it('two concurrent closeouts: exactly one succeeds and the commitment is released once', async () => {
    const ctx = await invoiceSetup(app, { amount: 10000 });
    await acceptCompletion(ctx);
    const body = { ...CONFIRM, expectedReleaseAmount: '10000.00' };
    const results = await Promise.all([closeOut(ctx.accessToken, ctx.workOrderId, body), closeOut(ctx.accessToken, ctx.workOrderId, body)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(results.find((r) => r.status === 409)!.body.error.code).toBe('CLOSEOUT_ALREADY_RECORDED');
    const commitment = (await commitmentFor(ctx.workOrderId))!;
    expect(money(commitment.releasedAmount)).toBe('10000.00');
    expect(commitment.events.filter((e) => e.eventType === 'RELEASED')).toHaveLength(1);
  });
});
