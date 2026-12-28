import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * M7 B2 — design §7: the contractor ↔ supplier link is explicit (never
 * inferred from a matching name / ABN), property-scoped, one active link
 * per contractor per scheme, financials.manage to create / end, and cannot
 * be ended while a draft work order invoice depends on it.
 */

vi.mock('../../src/lib/s3.js', () => ({
  putObjectBytes: vi.fn().mockResolvedValue(undefined),
  getObjectBytes: vi.fn(),
  deleteObjectBestEffort: vi.fn().mockResolvedValue(true),
  presignGet: vi.fn(async (key: string) => `https://s3.example.com/${key}?download=1`),
  presignPut: vi.fn(async (key: string) => `https://s3.example.com/${key}?upload=1`),
}));

import { createApp } from '../../src/app.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import { authHeader } from '../helpers/auth.js';
import { ap, createActiveScheme, createSupplier, registerAuOrg, roleToken, standardSetup } from '../helpers/m7-fixtures.js';

const app = createApp();
const links = (propertyId: string) => `${ap(propertyId)}/contractor-supplier-links`;

describe('M7 B2 — contractor supplier link', () => {
  beforeEach(async () => {
    await resetDb();
  });

  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('is never inferred, links explicitly, allows one active link per contractor and validates scope', async () => {
    const ctx = await standardSetup(app);
    const t = authHeader(ctx.accessToken);
    // Same name as the contractor: still no link until one is made.
    const supplier = await createSupplier(app, ctx.accessToken, ctx.property.id, 'Acme Lift Co');
    const empty = await request(app).get(links(ctx.property.id)).set(t);
    expect(empty.status).toBe(200);
    expect(empty.body.items).toEqual([]);

    const created = await request(app).post(links(ctx.property.id)).set(t).send({ contractorId: ctx.contractorId, supplierId: supplier.id });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({ active: true, contractor: { id: ctx.contractorId }, supplier: { id: supplier.id } });
    expect(JSON.stringify(created.body)).not.toMatch(/bsb|accountNumber|bank/i);
    expect(await testPrisma.activityEvent.count({ where: { eventType: 'CONTRACTOR_SUPPLIER_LINKED' } })).toBe(1);

    const second = await createSupplier(app, ctx.accessToken, ctx.property.id, 'Acme Lift Pty Ltd');
    const duplicate = await request(app).post(links(ctx.property.id)).set(t).send({ contractorId: ctx.contractorId, supplierId: second.id });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.code).toBe('CONTRACTOR_SUPPLIER_LINK_EXISTS');

    // A supplier from another scheme of the same organisation is not eligible.
    const otherScheme = await createActiveScheme(app, ctx.accessToken);
    const foreignSupplier = await createSupplier(app, ctx.accessToken, otherScheme.property.id, 'Elsewhere Supplies');
    const foreign = await request(app).post(links(ctx.property.id)).set(t).send({ contractorId: ctx.contractorId, supplierId: foreignSupplier.id });
    expect(foreign.status).toBe(409);
    expect(foreign.body.error.code).toBe('SUPPLIER_NOT_ELIGIBLE');

    // Inactive supplier / contractor.
    await testPrisma.supplier.update({ where: { id: second.id }, data: { status: 'INACTIVE' } });
    const otherContractor = await request(app)
      .post('/api/v1/contractors')
      .set(t)
      .send({ name: 'Second Co', email: 'ops@second.example', tradeTypes: ['STRUCTURAL'] });
    const inactiveSupplier = await request(app).post(links(ctx.property.id)).set(t).send({ contractorId: otherContractor.body.id, supplierId: second.id });
    expect(inactiveSupplier.body.error.code).toBe('SUPPLIER_NOT_ELIGIBLE');
    await testPrisma.contractor.update({ where: { id: otherContractor.body.id }, data: { status: 'INACTIVE' } });
    expect((await request(app).post(links(ctx.property.id)).set(t).send({ contractorId: otherContractor.body.id, supplierId: supplier.id })).status).toBe(409);

    // Another organisation's contractor / supplier: 404.
    const other = await registerAuOrg(app);
    const theirContractor = await request(app)
      .post('/api/v1/contractors')
      .set(authHeader(other.accessToken))
      .send({ name: 'Theirs', email: 'ops@theirs.example', tradeTypes: ['STRUCTURAL'] });
    expect((await request(app).post(links(ctx.property.id)).set(t).send({ contractorId: theirContractor.body.id, supplierId: supplier.id })).status).toBe(404);
    expect((await request(app).post(links(ctx.property.id)).set(t).send({ contractorId: ctx.contractorId, supplierId: 'nope' })).status).toBe(404);
    // And the other organisation cannot see or reach this property's links.
    expect((await request(app).get(links(ctx.property.id)).set(authHeader(other.accessToken))).status).toBe(404);
  });

  it('cannot be ended while a draft work order invoice depends on it; ended links are history', async () => {
    const ctx = await standardSetup(app);
    const t = authHeader(ctx.accessToken);
    const supplier = await createSupplier(app, ctx.accessToken, ctx.property.id);
    const link = (await request(app).post(links(ctx.property.id)).set(t).send({ contractorId: ctx.contractorId, supplierId: supplier.id })).body as { id: string };

    const invoice = await request(app)
      .post(`${ap(ctx.property.id)}/invoices`)
      .set(t)
      .send({
        supplierId: supplier.id,
        financialFundId: ctx.administrationFundId,
        expenseAccountId: ctx.expenseId,
        invoiceNumber: 'INV-1',
        invoiceDate: '2026-12-01',
        dueDate: '2027-01-31',
        amount: 1100,
        gstAmount: 100,
      });
    expect(invoice.status, JSON.stringify(invoice.body)).toBe(201);
    const match = await testPrisma.workOrderInvoiceMatch.create({
      data: {
        organisationId: ctx.organisationId,
        propertyId: ctx.property.id,
        workOrderId: ctx.workOrderId,
        supplierInvoiceId: invoice.body.id,
        invoiceKind: 'FINAL',
        intakeChannel: 'STAFF_ENTRY',
        declaredCurrencyCode: 'AUD',
        linkedByUserId: ctx.userId,
      },
    });

    const end = (reason = 'Supplier record replaced') =>
      request(app).post(`${links(ctx.property.id)}/${link.id}/end`).set(t).send({ reason });
    const refused = await end();
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('CONTRACTOR_SUPPLIER_LINK_IN_USE');

    await testPrisma.workOrderInvoiceMatch.update({ where: { id: match.id }, data: { status: 'UNLINKED', unlinkedAt: new Date(), unlinkedByUserId: ctx.userId } });
    const ended = await end();
    expect(ended.status, JSON.stringify(ended.body)).toBe(200);
    expect(ended.body).toMatchObject({ active: false, endReason: 'Supplier record replaced' });
    expect((await end()).status).toBe(409);
    expect((await request(app).get(links(ctx.property.id)).set(t)).body.items).toEqual([]);
    expect((await request(app).get(`${links(ctx.property.id)}?includeEnded=true`).set(t)).body.items).toHaveLength(1);
    // A new link can now be made.
    expect((await request(app).post(links(ctx.property.id)).set(t).send({ contractorId: ctx.contractorId, supplierId: supplier.id })).status).toBe(201);
    expect(await testPrisma.activityEvent.count({ where: { eventType: 'CONTRACTOR_SUPPLIER_UNLINKED' } })).toBe(1);
  });

  it('needs financials.view to list and financials.manage to change', async () => {
    const ctx = await standardSetup(app);
    const supplier = await createSupplier(app, ctx.accessToken, ctx.property.id);
    const pm = await roleToken(app, ctx.accessToken, ctx.organisationId, ctx.property.id, 'PROPERTY_MANAGER');
    const fm = await roleToken(app, ctx.accessToken, ctx.organisationId, ctx.property.id, 'FACILITY_MANAGER');
    expect((await request(app).get(links(ctx.property.id)).set(authHeader(pm))).status).toBe(200);
    expect((await request(app).get(links(ctx.property.id)).set(authHeader(fm))).status).toBe(403);
    expect((await request(app).post(links(ctx.property.id)).set(authHeader(pm)).send({ contractorId: ctx.contractorId, supplierId: supplier.id })).status).toBe(403);
  });
});
