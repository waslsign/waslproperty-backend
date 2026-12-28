import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * M7 B1 — design §2.3 (supplier payment locking): allocations lock the
 * invoice (ascending id) then the payment before reading balances, so two
 * concurrent payments can never over-pay one invoice, and a REVERSED
 * invoice can never be paid.
 */

vi.mock('../../src/lib/s3.js', () => ({
  putObjectBytes: vi.fn().mockResolvedValue(undefined),
  deleteObjectBestEffort: vi.fn().mockResolvedValue(true),
  presignGet: vi.fn(async (key: string) => `https://s3.example.com/${key}?download=1`),
  presignPut: vi.fn(async (key: string) => `https://s3.example.com/${key}?upload=1`),
}));

import { createApp } from '../../src/app.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import { authHeader } from '../helpers/auth.js';
import { ap, createActiveScheme, createApprovedInvoice, createSupplier, registerAuOrg } from '../helpers/m7-fixtures.js';

const app = createApp();

async function setup() {
  const session = await registerAuOrg(app);
  const scheme = await createActiveScheme(app, session.accessToken);
  const supplier = await createSupplier(app, session.accessToken, scheme.property.id);
  const invoice = await createApprovedInvoice(app, session.accessToken, scheme.property.id, {
    supplierId: supplier.id,
    financialFundId: scheme.administrationFundId,
    expenseAccountId: scheme.expenseId,
    invoiceNumber: 'INV-100',
    invoiceDate: '2026-11-01',
    amount: 100,
    gstAmount: 10,
  });
  const pay = (amount: number, allocations?: Array<{ supplierInvoiceId: string; amount: number }>) =>
    request(app)
      .post(`${ap(scheme.property.id)}/payments`)
      .set(authHeader(session.accessToken))
      .send({ supplierId: supplier.id, financialFundId: scheme.administrationFundId, amount, paymentDate: '2026-11-15', paymentMethod: 'BANK_TRANSFER', ...(allocations ? { allocations } : {}) });
  return { session, scheme, supplier, invoice, pay };
}

describe('M7 B1 — supplier payment locking', () => {
  beforeEach(async () => {
    await resetDb();
    vi.clearAllMocks();
  });

  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('never over-pays an invoice under concurrent payments', async () => {
    const { session, scheme, invoice, pay } = await setup();
    const results = await Promise.all([pay(80, [{ supplierInvoiceId: invoice.id, amount: 80 }]), pay(80, [{ supplierInvoiceId: invoice.id, amount: 80 }])]);
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    const refused = results.find((r) => r.status !== 201)!;
    expect([409, 422], JSON.stringify(refused.body)).toContain(refused.status);
    const row = (await request(app).get(`${ap(scheme.property.id)}/invoices/${invoice.id}`).set(authHeader(session.accessToken))).body;
    expect([row.paidAmount, row.status]).toEqual(['80.00', 'PART_PAID']);
  });

  it('never over-pays an invoice under concurrent allocations of unapplied payments', async () => {
    const { session, scheme, invoice, pay } = await setup();
    const p1 = await pay(70);
    const p2 = await pay(70);
    expect([p1.status, p2.status]).toEqual([201, 201]);
    const allocate = (paymentId: string) =>
      request(app)
        .post(`${ap(scheme.property.id)}/payments/${paymentId}/allocations`)
        .set(authHeader(session.accessToken))
        .send({ supplierInvoiceId: invoice.id, amount: 70 });
    const results = await Promise.all([allocate(p1.body.id), allocate(p2.body.id)]);
    expect(results.filter((r) => r.status < 300)).toHaveLength(1);
    const row = (await request(app).get(`${ap(scheme.property.id)}/invoices/${invoice.id}`).set(authHeader(session.accessToken))).body;
    expect([row.paidAmount, row.status]).toEqual(['70.00', 'PART_PAID']);
  });

  it('refuses to pay a reversed invoice', async () => {
    const { invoice, pay } = await setup();
    await testPrisma.supplierInvoice.update({ where: { id: invoice.id }, data: { status: 'REVERSED', reversedAt: new Date() } });
    const res = await pay(10, [{ supplierInvoiceId: invoice.id, amount: 10 }]);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/reversed/);
  });
});
