import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * M7 B1 — contract §3: once a work order is issued its authorised amount is
 * fixed (variations change it), a financially tracked work order's actual
 * cost is derived from invoices, and a financially closed work order's
 * costs and variations are frozen.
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
import { ZERO_ASSESSMENT, buildReadyWorkOrder, cancel, configurePolicy, issue, registerAuOrg, standardSetup } from '../helpers/m7-fixtures.js';

const app = createApp();

const patchCost = (token: string, workOrderId: string, body: Record<string, unknown>) =>
  request(app).patch(`/api/v1/work-orders/${workOrderId}/cost`).set(authHeader(token)).send(body);

describe('M7 B1 — work order cost freeze', () => {
  beforeEach(async () => {
    await resetDb();
    vi.clearAllMocks();
  });

  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('freezes the authorised amount after issuance and derives the actual cost of a financially tracked work order', async () => {
    const ctx = await standardSetup(app);
    // Pre-issuance: the actual cost of a work order with no commitment can still be recorded.
    expect((await patchCost(ctx.accessToken, ctx.workOrderId, { actualCost: 10 })).status).toBe(200);
    expect((await issue(app, ctx.accessToken, ctx.workOrderId)).status).toBe(200);

    const estimated = await patchCost(ctx.accessToken, ctx.workOrderId, { estimatedCost: 9000 });
    expect(estimated.status).toBe(409);
    expect(estimated.body.error.code).toBe('AUTHORISED_AMOUNT_FROZEN');
    const actual = await patchCost(ctx.accessToken, ctx.workOrderId, { actualCost: 7000 });
    expect(actual.status).toBe(409);
    expect(actual.body.error.code).toBe('ACTUAL_COST_DERIVED');
    const wo = await testPrisma.workOrder.findUniqueOrThrow({ where: { id: ctx.workOrderId } });
    expect([wo.estimatedCost?.toFixed(2), wo.actualCost?.toFixed(2)]).toEqual(['8000.00', '10.00']);
  });

  it('keeps the authorised amount frozen on a cancelled work order', async () => {
    const ctx = await standardSetup(app);
    expect((await issue(app, ctx.accessToken, ctx.workOrderId)).status).toBe(200);
    expect(
      (await cancel(app, ctx.accessToken, ctx.workOrderId, { reason: 'Withdrawn', obligationAssessment: { ...ZERO_ASSESSMENT, expectedReleaseAmount: '8000.00' } })).status,
    ).toBe(200);
    const res = await patchCost(ctx.accessToken, ctx.workOrderId, { estimatedCost: 1 });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('AUTHORISED_AMOUNT_FROZEN');
  });

  it('still lets a work order outside financial management record its actual cost after issuance', async () => {
    const session = await registerAuOrg(app);
    const property = await request(app)
      .post('/api/v1/properties')
      .set(authHeader(session.accessToken))
      .send({ name: 'Plain Building', code: `PLAIN-${Date.now()}`, addressLine1: '1 Main St', city: 'Sydney', state: 'NSW', country: 'Australia', propertyType: 'RESIDENTIAL' });
    expect(property.status).toBe(201);
    await configurePolicy(app, session.accessToken);
    const wo = await buildReadyWorkOrder(app, session.accessToken, property.body.id, 1200);
    expect((await issue(app, session.accessToken, wo.workOrderId)).status).toBe(200);
    expect(await testPrisma.purchaseCommitment.count({ where: { workOrderId: wo.workOrderId } })).toBe(0);
    expect((await patchCost(session.accessToken, wo.workOrderId, { actualCost: 1100 })).status).toBe(200);
    expect((await patchCost(session.accessToken, wo.workOrderId, { estimatedCost: 1300 })).body.error.code).toBe('AUTHORISED_AMOUNT_FROZEN');
  });

  it('refuses cost changes and new variations once the work order is financially closed', async () => {
    const ctx = await standardSetup(app);
    expect((await issue(app, ctx.accessToken, ctx.workOrderId)).status).toBe(200);
    await testPrisma.workOrderFinancialCloseout.create({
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
    const cost = await patchCost(ctx.accessToken, ctx.workOrderId, { actualCost: 1 });
    expect(cost.status).toBe(409);
    expect(cost.body.error.code).toBe('WORK_ORDER_FINANCIALLY_CLOSED');
    const variation = await request(app)
      .post(`/api/v1/work-order-variations/work-order/${ctx.workOrderId}`)
      .set(authHeader(ctx.accessToken))
      .send({ description: 'More', amountDelta: 100 });
    expect(variation.status).toBe(409);
    expect(variation.body.error.code).toBe('WORK_ORDER_FINANCIALLY_CLOSED');
  });
});
