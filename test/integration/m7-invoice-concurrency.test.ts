import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * M7 B3a — design §7.3 / §22 (client §8, §18): every path takes the work
 * order row lock first, so concurrent approvals can never exceed the
 * remaining authority, an approval racing a cancellation can never consume
 * an amount the cancellation released, and an approval racing a variation
 * authorisation never decides on a stale authorised total.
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
import { cancel, commitmentFor } from '../helpers/m7-fixtures.js';
import { approve, createInvoiceOk, invoiceSetup, journalsFor, money } from '../helpers/m7-invoice-fixtures.js';

const app = createApp();
const ACK = { acknowledgedWarningCodes: ['INVOICE_DOCUMENT_MISSING', 'COMPLETION_EVIDENCE_OUTSTANDING', 'POSSIBLE_DUPLICATE', 'REVISED_WORK_ORDER_DOCUMENT_PENDING'] };

async function assertCommitmentConsistent(workOrderId: string) {
  const c = (await commitmentFor(workOrderId))!;
  const outstanding = c.committedAmount.minus(c.consumedAmount).minus(c.releasedAmount);
  expect(outstanding.greaterThanOrEqualTo(0)).toBe(true);
  // Consumption always equals the approved invoices' basis amounts.
  const approved = await testPrisma.workOrderInvoiceMatch.findMany({ where: { workOrderId, status: 'APPROVED' } });
  const approvedBasis = approved.reduce((s, m) => s + Number(m.approvedBasisAmount), 0);
  expect(money(c.consumedAmount)).toBe(money(approvedBasis));
  return c;
}

describe('M7 B3a — concurrent invoice approval', () => {
  beforeEach(async () => {
    await resetDb();
    vi.clearAllMocks();
  });
  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('two concurrent 6,000 approvals against 10,000 authorised: exactly one succeeds', async () => {
    const ctx = await invoiceSetup(app, { amount: 10000 });
    const a = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '6000' });
    const b = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '6000' });
    const results = await Promise.all([
      approve(app, ctx.accessToken, ctx.workOrderId, a.invoice.id, ACK, 'ka'),
      approve(app, ctx.accessToken, ctx.workOrderId, b.invoice.id, ACK, 'kb'),
    ]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses, JSON.stringify(results.map((r) => r.body))).toEqual([201, 409]);
    const refused = results.find((r) => r.status === 409)!;
    expect(refused.body.error.code).toBe('INVOICE_MATCH_BLOCKED');
    expect(refused.body.error.details.findings.map((f: { code: string }) => f.code)).toContain('EXCEEDS_REMAINING_AUTHORITY');
    const c = await assertCommitmentConsistent(ctx.workOrderId);
    expect(money(c.consumedAmount)).toBe('6000.00');
    expect((await journalsFor(a.invoice.id)).length + (await journalsFor(b.invoice.id)).length).toBe(1);
  });

  it('approval racing cancellation: never consumes released commitment (both orders)', async () => {
    for (const order of ['approve-first', 'cancel-first', 'concurrent'] as const) {
      await resetDb();
      const ctx = await invoiceSetup(app, { amount: 10000 });
      const inv = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '4000' });
      const doApprove = () => approve(app, ctx.accessToken, ctx.workOrderId, inv.invoice.id, ACK, 'k');
      const doCancel = () =>
        cancel(app, ctx.accessToken, ctx.workOrderId, {
          reason: 'Owner withdrew the job',
          obligationAssessment: { workPerformedAmount: '0', cancellationChargesAmount: '0', materialsAmount: '0', otherObligationsAmount: '0', expectedReleaseAmount: '10000' },
        });
      let approval: request.Response;
      let cancellation: request.Response;
      if (order === 'approve-first') {
        approval = await doApprove();
        cancellation = await doCancel();
        expect(approval.status).toBe(201);
        expect(cancellation.status).toBe(409); // the release it was assessed on is stale
      } else if (order === 'cancel-first') {
        cancellation = await doCancel();
        approval = await doApprove();
        expect(cancellation.status).toBeLessThan(300);
        expect(approval.status).toBe(409);
        expect(approval.body.error.details.findings.map((f: { code: string }) => f.code)).toContain('CANCELLED_WITHOUT_RETAINED_OBLIGATION');
      } else {
        [approval, cancellation] = await Promise.all([doApprove(), doCancel()]);
        // Exactly one of them wins; never both.
        expect([approval.status < 300, cancellation.status < 300].filter(Boolean)).toHaveLength(1);
      }
      const c = await assertCommitmentConsistent(ctx.workOrderId);
      expect(c.consumedAmount.plus(c.releasedAmount).lessThanOrEqualTo(c.committedAmount)).toBe(true);
      if (approval.status === 201) expect(money(c.releasedAmount)).toBe('0.00');
      else expect(money(c.consumedAmount)).toBe('0.00');
    }
  });

  it('approval racing variation authorisation never uses a stale authorised total', async () => {
    for (const order of ['variation-first', 'invoice-first', 'concurrent'] as const) {
      await resetDb();
      const ctx = await invoiceSetup(app, { amount: 10000 });
      const variation = await request(app)
        .post(`/api/v1/work-order-variations/work-order/${ctx.workOrderId}`)
        .set(authHeader(ctx.accessToken))
        .send({ description: 'Replace the relay as well', amountDelta: 2000 });
      expect(variation.status, JSON.stringify(variation.body)).toBe(201);
      const inv = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '12000' });
      const doApprove = () => approve(app, ctx.accessToken, ctx.workOrderId, inv.invoice.id, ACK, 'k');
      const doVariation = () => request(app).post(`/api/v1/work-order-variations/${variation.body.id}/approve`).set(authHeader(ctx.accessToken));
      let approval: request.Response;
      let authorised: request.Response;
      if (order === 'variation-first') {
        authorised = await doVariation();
        approval = await doApprove();
        expect(approval.status, JSON.stringify(approval.body)).toBe(201);
      } else if (order === 'invoice-first') {
        approval = await doApprove();
        authorised = await doVariation();
        expect(approval.status).toBe(409);
        expect(approval.body.error.details.findings.map((f: { code: string }) => f.code)).toContain('DEPENDS_ON_PENDING_VARIATION');
      } else {
        [approval, authorised] = await Promise.all([doApprove(), doVariation()]);
        expect([201, 409]).toContain(approval.status);
      }
      expect(authorised.status, JSON.stringify(authorised.body)).toBe(200);
      const c = await assertCommitmentConsistent(ctx.workOrderId);
      expect(money(c.committedAmount)).toBe('12000.00');
      if (approval.status === 201) expect(money(c.consumedAmount)).toBe('12000.00');
      else expect(money(c.consumedAmount)).toBe('0.00');
    }
  });
});
