import { Prisma } from '@prisma/client';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * M7 B1 — purchase commitment integrity (design §2.3 D1, ADR-036 §2/§5/§6).
 * Every commitment mutation locks the row and reads it after the lock, so
 * concurrent writers serialise instead of losing updates; lifecycle-managed
 * commitments stay OPEN at zero outstanding until financial closeout; the
 * new invoice consumption / reversal / closeout / obligation-exception
 * primitives are idempotent on their source.
 */

vi.mock('../../src/lib/s3.js', () => ({
  putObjectBytes: vi.fn().mockResolvedValue(undefined),
  deleteObjectBestEffort: vi.fn().mockResolvedValue(true),
  presignGet: vi.fn(async (key: string) => `https://s3.example.com/${key}?download=1`),
  presignPut: vi.fn(async (key: string) => `https://s3.example.com/${key}?upload=1`),
}));

import { createApp } from '../../src/app.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import { commitmentFor, issue, standardSetup } from '../helpers/m7-fixtures.js';
import { PurchaseCommitmentService } from '../../src/modules/financials/purchase-commitment.service.js';

const app = createApp();
const D = (value: string) => new Prisma.Decimal(value);

async function issuedCommitment() {
  const ctx = await standardSetup(app);
  expect((await issue(app, ctx.accessToken, ctx.workOrderId)).status).toBe(200);
  const commitment = (await commitmentFor(ctx.workOrderId))!;
  const service = new PurchaseCommitmentService(testPrisma);
  const auth = { userId: ctx.userId, organisationId: ctx.organisationId, orgRole: 'OWNER' as const };
  const run = <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => testPrisma.$transaction(fn);
  const consume = (amount: string, invoiceId: string) =>
    run((tx) => service.consumeForInvoiceWithinTransaction(tx, ctx.organisationId, commitment.id, D(amount), invoiceId, ctx.userId));
  const reload = async () => (await commitmentFor(ctx.workOrderId))!;
  return { ctx, commitment, service, auth, run, consume, reload };
}

describe('M7 B1 — purchase commitment locking and lifecycle primitives', () => {
  beforeEach(async () => {
    await resetDb();
    vi.clearAllMocks();
  });

  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('serialises concurrent invoice consumptions: no lost update, and never past the outstanding amount', async () => {
    const { consume, reload } = await issuedCommitment();
    const both = await Promise.allSettled([consume('3000.00', 'inv-a'), consume('3000.00', 'inv-b')]);
    expect(both.every((r) => r.status === 'fulfilled')).toBe(true);
    expect((await reload()).consumedAmount.toFixed(2)).toBe('6000.00');

    const racing = await Promise.allSettled([consume('1500.00', 'inv-c'), consume('1500.00', 'inv-d')]);
    expect(racing.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = racing.find((r): r is PromiseRejectedResult => r.status === 'rejected')!;
    expect(rejected.reason).toMatchObject({ statusCode: 409 });
    const after = await reload();
    expect(after.consumedAmount.toFixed(2)).toBe('7500.00');
    expect(after.events.filter((e) => e.eventType === 'CONSUMED')).toHaveLength(3);
  });

  it('serialises concurrent authorised adjustments (lock-then-read)', async () => {
    const { ctx, commitment, service, run, reload } = await issuedCommitment();
    await Promise.all(
      [1, 2, 3].map((i) =>
        run((tx) =>
          service.applyAuthorisedAdjustmentWithinTransaction(tx, ctx.organisationId, commitment.id, D('100.00'), 'Variation approved', ctx.userId, `variation-${i}`),
        ),
      ),
    );
    expect((await reload()).committedAmount.toFixed(2)).toBe('8300.00');
  });

  it('is idempotent per invoice, stays OPEN at zero outstanding, and restores a reversed consumption', async () => {
    const { consume, reload, ctx, commitment, service, run } = await issuedCommitment();
    const first = await consume('8000.00', 'inv-1');
    const repeat = await consume('8000.00', 'inv-1');
    expect(repeat.eventId).toBe(first.eventId);
    let state = await reload();
    expect([state.status, state.consumedAmount.toFixed(2)]).toEqual(['OPEN', '8000.00']);
    expect(state.events.filter((e) => e.eventType === 'CONSUMED')).toHaveLength(1);
    expect(state.events.find((e) => e.eventType === 'CONSUMED')).toMatchObject({ sourceType: 'SUPPLIER_INVOICE', sourceId: 'inv-1' });

    const reverse = (amount: string, invoiceId: string) =>
      run((tx) => service.reverseInvoiceConsumptionWithinTransaction(tx, ctx.organisationId, commitment.id, D(amount), invoiceId, ctx.userId));
    await expect(reverse('8000.01', 'inv-1')).rejects.toMatchObject({ statusCode: 409 });
    const reversed = await reverse('8000.00', 'inv-1');
    expect((await reverse('8000.00', 'inv-1')).eventId).toBe(reversed.eventId);
    state = await reload();
    expect([state.status, state.consumedAmount.toFixed(2)]).toEqual(['OPEN', '0.00']);
    const event = state.events.find((e) => e.eventType === 'CONSUMPTION_REVERSED')!;
    expect([event.amount.toFixed(2), event.sourceType, event.sourceId]).toEqual(['8000.00', 'SUPPLIER_INVOICE_REVERSAL', 'inv-1']);
  });

  it('closes out by releasing the remainder, idempotently, after which nothing more can be consumed', async () => {
    const { consume, reload, ctx, commitment, service, auth, run } = await issuedCommitment();
    await consume('5000.00', 'inv-1');
    const close = () =>
      run((tx) => service.closeLifecycleCommitmentWithinTransaction(tx, ctx.organisationId, auth, commitment.id, 'closeout-1', 'Work complete'));
    const closed = await close();
    expect(closed.releasedAmount.toFixed(2)).toBe('3000.00');
    const again = await close();
    expect([again.releasedAmount.toFixed(2), again.releaseEventId]).toEqual(['3000.00', closed.releaseEventId]);
    const state = await reload();
    expect([state.status, state.releasedAmount.toFixed(2)]).toEqual(['CLOSED', '3000.00']);
    expect(state.events.filter((e) => e.eventType === 'RELEASED')).toHaveLength(1);
    await expect(consume('1.00', 'inv-2')).rejects.toMatchObject({ statusCode: 409 });
  });

  it('reopens a CLOSED commitment for an obligation exception, and refuses a CANCELLED one', async () => {
    const { reload, ctx, commitment, service, auth, run } = await issuedCommitment();
    await run((tx) => service.closeLifecycleCommitmentWithinTransaction(tx, ctx.organisationId, auth, commitment.id, 'closeout-1', 'Cancelled, nothing retained'));
    const result = await run((tx) =>
      service.applyObligationExceptionWithinTransaction(tx, ctx.organisationId, auth, commitment.id, D('400.00'), 'exception-1', 'Late call-out invoice'),
    );
    expect(result.reopened).toBe(true);
    const state = await reload();
    expect(state.status).toBe('OPEN');
    expect(state.committedAmount.toFixed(2)).toBe('8400.00');
    expect(state.events.slice(-2).map((e) => [e.eventType, e.sourceType, e.sourceId])).toEqual([
      ['REOPENED', 'OBLIGATION_EXCEPTION', 'exception-1:reopen'],
      ['ADJUSTED', 'OBLIGATION_EXCEPTION', 'exception-1'],
    ]);
    expect(await testPrisma.activityEvent.count({ where: { eventType: 'PURCHASE_COMMITMENT_REOPENED' } })).toBe(1);

    await testPrisma.purchaseCommitment.update({ where: { id: commitment.id }, data: { status: 'CANCELLED' } });
    await expect(
      run((tx) => service.applyObligationExceptionWithinTransaction(tx, ctx.organisationId, auth, commitment.id, D('10.00'), 'exception-2', 'x')),
    ).rejects.toMatchObject({ code: 'OBLIGATION_EXCEPTION_NOT_APPLICABLE' });
  });

  it('refuses another organisation’s commitment with 404', async () => {
    const { commitment, service, run } = await issuedCommitment();
    await expect(
      run((tx) => service.consumeForInvoiceWithinTransaction(tx, 'another-org', commitment.id, D('1.00'), 'inv-x', null)),
    ).rejects.toMatchObject({ statusCode: 404 });
  });
});
