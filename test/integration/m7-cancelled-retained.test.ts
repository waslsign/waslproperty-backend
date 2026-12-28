import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * M7 B3a — ADR-036 §6, design §11.5 (client §19): a cancelled work order
 * keeps only its retained obligation. Invoices consume the retained amount,
 * the remainder stays outstanding (never auto-released), the released part
 * can never be consumed, and anything above the retained obligation needs an
 * explicit, audited obligation exception.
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
import { commitmentFor, roleToken } from '../helpers/m7-fixtures.js';
import {
  approve,
  approveAcknowledged,
  budgetLine,
  cancelRetaining,
  createInvoiceOk,
  getMatch,
  invoiceSetup,
  money,
} from '../helpers/m7-invoice-fixtures.js';

const app = createApp();

function exception(token: string, workOrderId: string, body: Record<string, unknown>) {
  return request(app).post(`/api/v1/work-orders/${workOrderId}/obligation-exceptions`).set(authHeader(token)).send(body);
}

const codes = (findings: Array<{ code: string }>) => findings.map((f) => f.code);

describe('M7 B3a — cancelled work orders and retained obligations', () => {
  beforeEach(async () => {
    await resetDb();
    vi.clearAllMocks();
  });
  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('10,000 → retain 3,500 → invoice 3,000 leaves 500 outstanding; the excess needs an obligation exception', async () => {
    const ctx = await invoiceSetup(app, { amount: 10000 });
    await cancelRetaining(app, ctx.accessToken, ctx.workOrderId, '3500');
    let c = (await commitmentFor(ctx.workOrderId))!;
    expect(money(c.releasedAmount)).toBe('6500.00');

    const first = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '3000', invoiceKind: 'CANCELLATION_CHARGE' });
    const approved = await approveAcknowledged(app, ctx.accessToken, ctx.workOrderId, first.invoice.id);
    expect(approved.status, JSON.stringify(approved.body)).toBe(201);
    c = (await commitmentFor(ctx.workOrderId))!;
    expect(money(c.consumedAmount)).toBe('3000.00');
    expect(money(c.releasedAmount)).toBe('6500.00');
    expect(money(c.committedAmount.minus(c.consumedAmount).minus(c.releasedAmount))).toBe('500.00');
    expect(c.status).toBe('OPEN'); // the 500 is not auto-released
    expect((await testPrisma.workOrder.findUniqueOrThrow({ where: { id: ctx.workOrderId } })).status).toBe('CANCELLED');

    // 1,200 exceeds the 500 retained: blocked, never consuming released commitment.
    const excess = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '1200', invoiceKind: 'RETAINED_OBLIGATION' });
    const match = await getMatch(app, ctx.accessToken, ctx.workOrderId, excess.invoice.id);
    expect(match.body.status).toBe('BLOCKED');
    expect(codes(match.body.findings)).toContain('EXCEEDS_RETAINED_OBLIGATION');
    const refused = await approve(app, ctx.accessToken, ctx.workOrderId, excess.invoice.id, { acknowledgedWarningCodes: codes(match.body.findings) });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('INVOICE_MATCH_BLOCKED');
    expect(money((await commitmentFor(ctx.workOrderId))!.consumedAmount)).toBe('3000.00');

    // Persona without financials.approve cannot record an exception.
    const fm = await roleToken(app, ctx.accessToken, ctx.organisationId, ctx.property.id, 'FACILITY_MANAGER');
    const forbidden = await exception(fm, ctx.workOrderId, { supplierInvoiceId: excess.invoice.id, reason: 'Extra make-safe work was performed', expectedAdditionalAmount: '700' });
    expect(forbidden.status).toBe(403);

    // The confirmed amount must equal the server's shortfall (1,200 − 500).
    const stale = await exception(ctx.accessToken, ctx.workOrderId, { supplierInvoiceId: excess.invoice.id, reason: 'Extra make-safe work was performed', expectedAdditionalAmount: '1200' });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('OBLIGATION_EXCEPTION_AMOUNT_CHANGED');
    expect(stale.body.error.details.amount).toBe('700.00');

    const budgetBefore = await budgetLine(ctx);
    const recorded = await exception(ctx.accessToken, ctx.workOrderId, { supplierInvoiceId: excess.invoice.id, reason: 'Extra make-safe work was performed', expectedAdditionalAmount: '700' });
    expect(recorded.status, JSON.stringify(recorded.body)).toBe(201);
    expect(recorded.body.reopened).toBe(false);
    expect(money(recorded.body.exception.amount)).toBe('700.00');
    c = (await commitmentFor(ctx.workOrderId))!;
    expect(money(c.committedAmount)).toBe('10700.00');
    const adjusted = c.events.filter((e) => e.eventType === 'ADJUSTED' && e.sourceType === 'OBLIGATION_EXCEPTION');
    expect(adjusted).toHaveLength(1);
    const budgetAfter = await budgetLine(ctx);
    expect(money(Number(budgetBefore.available) - Number(budgetAfter.available))).toBe('700.00');

    // A second exception for the same invoice is refused.
    const again = await exception(ctx.accessToken, ctx.workOrderId, { supplierInvoiceId: excess.invoice.id, reason: 'Extra make-safe work was performed', expectedAdditionalAmount: '700' });
    expect(again.status).toBe(409);

    const ok = await approveAcknowledged(app, ctx.accessToken, ctx.workOrderId, excess.invoice.id);
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    c = (await commitmentFor(ctx.workOrderId))!;
    expect(money(c.consumedAmount)).toBe('4200.00');
    expect(money(c.committedAmount.minus(c.consumedAmount).minus(c.releasedAmount))).toBe('0.00');
    expect(await testPrisma.activityEvent.count({ where: { eventType: 'WORK_ORDER_OBLIGATION_EXCEPTION_APPROVED', entityId: ctx.workOrderId } })).toBe(1);
  });

  it('nothing retained: invoices are blocked until an exception reopens the closed commitment', async () => {
    const ctx = await invoiceSetup(app, { amount: 10000 });
    await cancelRetaining(app, ctx.accessToken, ctx.workOrderId, '0');
    let c = (await commitmentFor(ctx.workOrderId))!;
    expect(money(c.releasedAmount)).toBe('10000.00');
    expect(c.status).toBe('CLOSED');

    const late = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '400', invoiceKind: 'CANCELLATION_CHARGE' });
    expect(late.evaluation.status).toBe('BLOCKED');
    expect(codes(late.evaluation.findings)).toContain('CANCELLED_WITHOUT_RETAINED_OBLIGATION');

    const deposit = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '100', invoiceKind: 'DEPOSIT' });
    expect(codes(deposit.evaluation.findings)).toContain('INVOICE_KIND_INVALID');

    const recorded = await exception(ctx.accessToken, ctx.workOrderId, { supplierInvoiceId: late.invoice.id, reason: 'Call-out fee owed under the contract', expectedAdditionalAmount: '400' });
    expect(recorded.status, JSON.stringify(recorded.body)).toBe(201);
    expect(recorded.body.reopened).toBe(true);
    c = (await commitmentFor(ctx.workOrderId))!;
    expect(c.status).toBe('OPEN');

    const ok = await approveAcknowledged(app, ctx.accessToken, ctx.workOrderId, late.invoice.id);
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(money((await commitmentFor(ctx.workOrderId))!.consumedAmount)).toBe('400.00');
  });

  it('obligation exceptions only apply to cancelled work orders', async () => {
    const ctx = await invoiceSetup(app, { amount: 10000 });
    const inv = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '12000' });
    const res = await exception(ctx.accessToken, ctx.workOrderId, { supplierInvoiceId: inv.invoice.id, reason: 'Contractor needed more parts', expectedAdditionalAmount: '2000' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('OBLIGATION_EXCEPTION_NOT_APPLICABLE');
    expect(codes(inv.evaluation.findings)).toContain('EXCEEDS_REMAINING_AUTHORITY');
  });
});
