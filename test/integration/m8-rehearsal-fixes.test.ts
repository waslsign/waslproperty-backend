import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * M8 rehearsal defects (docs/handover/deferred-and-open-items.md §0) —
 * one regression per backend-side fix: D-02 (a quote recorded or revised
 * on a work order is its authorised original), D-04/D-05 (a lot owner's
 * own-request view), D-06 (no work on a rejected/cancelled job). D-03 is
 * covered in quote-m4-enhancements.test.ts. Storage is mocked; nothing
 * here sends email or calls AI.
 */

vi.mock('../../src/lib/s3.js', () => ({
  putObjectBytes: vi.fn().mockResolvedValue(undefined),
  deleteObjectBestEffort: vi.fn().mockResolvedValue(true),
  presignGet: vi.fn(async (key: string) => `https://s3.example.com/${key}?download=1`),
  presignPut: vi.fn(async (key: string) => `https://s3.example.com/${key}?upload=1`),
}));

import { createApp } from '../../src/app.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import { authHeader, createPlainUser, registerTestUser, residentAccessToken } from '../helpers/auth.js';
import {
  commitmentFor,
  configurePolicy,
  createActiveScheme,
  createBudgetWithLine,
  issue,
  registerAuOrg,
} from '../helpers/m7-fixtures.js';

const app = createApp();

async function ok(res: request.Response, status: number) {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return res;
}

async function createContractor(token: string, name = 'Bondi Lift Engineering') {
  return (
    await ok(
      await request(app)
        .post('/api/v1/contractors')
        .set(authHeader(token))
        .send({ name, email: `ops-${Math.random().toString(36).slice(2, 10)}@example.com`, tradeTypes: ['STRUCTURAL'] }),
      201,
    )
  ).body.id as string;
}

async function createRequest(token: string, body: Record<string, unknown>) {
  return (
    await ok(
      await request(app)
        .post('/api/v1/maintenance-requests')
        .set(authHeader(token))
        .send({ title: 'Lift stuck', description: 'Lift is stuck on level 3', category: 'STRUCTURAL', priority: 'HIGH', ...body }),
      201,
    )
  ).body as { id: string };
}

async function createDirectWorkOrder(token: string, maintenanceRequestId: string) {
  return request(app)
    .post('/api/v1/work-orders')
    .set(authHeader(token))
    .send({ maintenanceRequestId, title: 'Lift repair', description: 'Engage a lift technician', priority: 'HIGH' });
}

describe('M8 rehearsal fixes', () => {
  beforeEach(async () => {
    await resetDb();
    vi.clearAllMocks();
  });

  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('D-02: a quote recorded on a direct-work order is its authorised original — revision keeps it in sync, issuance commits it, and it freezes at issuance', async () => {
    const session = await registerAuOrg(app);
    const token = session.accessToken;
    const scheme = await createActiveScheme(app, token);
    const { lineId } = await createBudgetWithLine(app, token, scheme.property.id, scheme.administrationFundId, scheme.expenseId, 50000);
    await configurePolicy(app, token, [{ maxAmount: null, workflowMode: 'APPROVAL_ONLY', overBudgetRequiresCommittee: false }]);
    const mr = await createRequest(token, { propertyId: scheme.property.id });
    await ok(
      await request(app)
        .patch(`/api/v1/maintenance-requests/${mr.id}/financial-allocation`)
        .set(authHeader(token))
        .send({ financialFundId: scheme.administrationFundId, financialBudgetLineId: lineId, expenseAccountId: scheme.expenseId }),
      200,
    );
    const contractorId = await createContractor(token);
    const workOrderId = (await ok(await createDirectWorkOrder(token, mr.id), 201)).body.id as string;
    await ok(await request(app).patch(`/api/v1/work-orders/${workOrderId}/contractor`).set(authHeader(token)).send({ contractorId }), 200);

    // The inline "Record quote" form (POST /quotes) — the W18 path.
    const quote = (
      await ok(await request(app).post('/api/v1/quotes').set(authHeader(token)).send({ workOrderId, contractorId, amount: 8800, description: 'Lift repair' }), 201)
    ).body as { id: string };
    expect((await testPrisma.workOrder.findUniqueOrThrow({ where: { id: workOrderId } })).estimatedCost?.toFixed(2)).toBe('8800.00');
    const summary = await ok(await request(app).get(`/api/v1/work-order-variations/work-order/${workOrderId}/commercial-summary`).set(authHeader(token)), 200);
    expect([summary.body.originalAmount, summary.body.authorisedTotal]).toEqual([8800, 8800]);

    // Approve it (the policy requires an approval), then revise the amount:
    // the revision is the new governing quote, the authorised original
    // follows it, and the earlier approval does not carry over — issuance
    // is refused until the revision is approved in its own right.
    await ok(await request(app).patch(`/api/v1/quotes/${quote.id}/submit`).set(authHeader(token)).send({}), 200);
    await ok(await request(app).patch(`/api/v1/quotes/${quote.id}/workflow-mode`).set(authHeader(token)).send({ workflowMode: 'APPROVAL_ONLY' }), 200);
    await ok(await request(app).post(`/api/v1/quotes/${quote.id}/approve`).set(authHeader(token)).send({}), 200);
    expect((await testPrisma.workOrder.findUniqueOrThrow({ where: { id: workOrderId } })).status).toBe('READY');
    const revised = (await ok(await request(app).post(`/api/v1/quotes/${quote.id}/revise`).set(authHeader(token)).send({ amount: 9900 }), 201)).body as {
      id: string;
    };
    expect((await testPrisma.workOrder.findUniqueOrThrow({ where: { id: workOrderId } })).estimatedCost?.toFixed(2)).toBe('9900.00');
    expect((await issue(app, token, workOrderId)).status).toBe(409);
    expect(await commitmentFor(workOrderId)).toBeNull();
    await ok(await request(app).patch(`/api/v1/quotes/${revised.id}/workflow-mode`).set(authHeader(token)).send({ workflowMode: 'APPROVAL_ONLY' }), 200);
    await ok(await request(app).post(`/api/v1/quotes/${revised.id}/approve`).set(authHeader(token)).send({}), 200);

    const preview = await ok(await request(app).get(`/api/v1/work-orders/${workOrderId}/issuance/preview`).set(authHeader(token)), 200);
    expect(preview.body.document.totalAmount).toBe('9900.00');
    await ok(await issue(app, token, workOrderId), 200);
    const commitment = await commitmentFor(workOrderId);
    expect(commitment?.committedAmount.toFixed(2)).toBe('9900.00');

    // From issuance on, a new quote can't replace the authorised original.
    const late = await request(app).post('/api/v1/quotes').set(authHeader(token)).send({ workOrderId, contractorId, amount: 20000 });
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('AUTHORISED_AMOUNT_FROZEN');
    expect((await testPrisma.workOrder.findUniqueOrThrow({ where: { id: workOrderId } })).estimatedCost?.toFixed(2)).toBe('9900.00');
  });

  it('D-02: a non-financial direct-work order shows its quote as the authorised total (W17)', async () => {
    const { accessToken } = await registerTestUser(app);
    const property = (
      await ok(
        await request(app)
          .post('/api/v1/properties')
          .set(authHeader(accessToken))
          .send({ name: 'Plain House', code: 'PLAIN-1', addressLine1: '1 Main St', city: 'Sydney', country: 'Australia', propertyType: 'RESIDENTIAL' }),
        201,
      )
    ).body as { id: string };
    const mr = await createRequest(accessToken, { propertyId: property.id });
    const contractorId = await createContractor(accessToken);
    const workOrderId = (await ok(await createDirectWorkOrder(accessToken, mr.id), 201)).body.id as string;
    await ok(await request(app).post('/api/v1/quotes').set(authHeader(accessToken)).send({ workOrderId, contractorId, amount: 250 }), 201);
    const summary = await ok(
      await request(app).get(`/api/v1/work-order-variations/work-order/${workOrderId}/commercial-summary`).set(authHeader(accessToken)),
      200,
    );
    expect(summary.body.authorisedTotal).toBe(250);
  });

  it('D-04/D-05: a lot owner’s own-request view lists only what they reported, and shows them the reporter’s progress and Work completed fields', async () => {
    const { accessToken: staffToken, organisationId } = await registerTestUser(app);
    const auth = authHeader(staffToken);
    const property = (
      await ok(
        await request(app)
          .post('/api/v1/properties')
          .set(auth)
          .send({ name: 'Harbour View', code: 'HV-1', addressLine1: '1 Harbour St', city: 'Sydney', country: 'Australia', propertyType: 'RESIDENTIAL' }),
        201,
      )
    ).body as { id: string };
    const space = async (code: string) =>
      (await ok(await request(app).post(`/api/v1/properties/${property.id}/spaces`).set(auth).send({ name: `Lot ${code}`, code, spaceType: 'APARTMENT' }), 201))
        .body.id as string;
    const lot1 = await space('1');
    const lot2 = await space('2');
    const member = async (role: string, spaceId: string) => {
      const user = await createPlainUser();
      const res = await request(app)
        .post(`/api/v1/properties/${property.id}/memberships`)
        .set(auth)
        .send({ email: user.email, firstName: 'Lena', lastName: role, role, spaceId });
      expect(res.status).toBeLessThan(300);
      return { userId: user.userId, token: residentAccessToken(user.userId, organisationId, res.body.contactId as string) };
    };
    const owner = await member('OWNER', lot1);
    const tenant = await member('TENANT', lot2);

    const own = await createRequest(owner.token, { propertyId: property.id, spaceId: lot1, title: 'Lot 1 door' });
    await createRequest(tenant.token, { propertyId: property.id, spaceId: lot2, title: 'Lot 2 water leak' });
    await createRequest(staffToken, { propertyId: property.id, title: 'Common lobby light' });

    // A work order on the owner's own request, accepted as complete
    // (status set directly: the completion flow itself is covered by the M7 suites).
    const workOrderId = (await ok(await createDirectWorkOrder(staffToken, own.id), 201)).body.id as string;
    await testPrisma.workOrder.update({
      where: { id: workOrderId },
      data: { status: 'COMPLETED', completedAt: new Date('2026-12-20T03:00:00Z') },
    });

    const mine = await ok(await request(app).get('/api/v1/maintenance-requests?mine=true').set(authHeader(owner.token)), 200);
    expect(mine.body.total).toBe(1);
    expect(mine.body.items.map((r: { title: string }) => r.title)).toEqual(['Lot 1 door']);
    expect(mine.body.items[0].residentWorkOrderStatus).toBe('Completed');
    // mine=false reads as false (no "false" → true coercion).
    expect((await request(app).get('/api/v1/maintenance-requests?mine=false').set(authHeader(owner.token))).body.total).toBe(3);
    // The tenant's own view is unchanged.
    const tenantMine = await ok(await request(app).get('/api/v1/maintenance-requests?mine=true').set(authHeader(tenant.token)), 200);
    expect(tenantMine.body.items.map((r: { title: string }) => r.title)).toEqual(['Lot 2 water leak']);

    const detail = await ok(await request(app).get(`/api/v1/maintenance-requests/${own.id}`).set(authHeader(owner.token)), 200);
    expect(detail.body.residentWorkOrderStatus).toBe('Completed');
    expect(detail.body.workOrderCompletedAt).toBe('2026-12-20T03:00:00.000Z');
    expect(detail.body.completionFeedback).toBeNull();
  });

  it('D-06: no work order, quote round or assignment on a rejected or cancelled job, and the reporter is not told work has started', async () => {
    const { accessToken: staffToken, organisationId } = await registerTestUser(app);
    const auth = authHeader(staffToken);
    const property = (
      await ok(
        await request(app)
          .post('/api/v1/properties')
          .set(auth)
          .send({ name: 'Bondi Flats', code: 'BONDI-1', addressLine1: '1 Beach Rd', city: 'Sydney', country: 'Australia', propertyType: 'RESIDENTIAL' }),
        201,
      )
    ).body as { id: string };
    const lot = (await ok(await request(app).post(`/api/v1/properties/${property.id}/spaces`).set(auth).send({ name: 'Lot 1', code: '1', spaceType: 'APARTMENT' }), 201))
      .body.id as string;
    const resident = await createPlainUser();
    const membership = await request(app)
      .post(`/api/v1/properties/${property.id}/memberships`)
      .set(auth)
      .send({ email: resident.email, firstName: 'Rita', lastName: 'Caller', role: 'TENANT', spaceId: lot });
    expect(membership.status).toBeLessThan(300);
    const residentToken = residentAccessToken(resident.userId, organisationId, membership.body.contactId as string);
    const contractorId = await createContractor(staffToken);

    const rejected = await createRequest(residentToken, { propertyId: property.id, spaceId: lot });
    await ok(await request(app).patch(`/api/v1/maintenance-requests/${rejected.id}/reject`).set(auth).send({ reason: 'Owner responsibility' }), 200);

    const wo = await createDirectWorkOrder(staffToken, rejected.id);
    expect(wo.status).toBe(409);
    expect(wo.body.error.code).toBe('MAINTENANCE_REQUEST_CLOSED_FOR_WORK');
    const round = await request(app)
      .post('/api/v1/quote-rounds')
      .set(auth)
      .send({ maintenanceRequestId: rejected.id, title: 'Quotes', scopeDescription: 'Fix it', contractorIds: [contractorId] });
    expect(round.status).toBe(409);
    expect(round.body.error.code).toBe('MAINTENANCE_REQUEST_CLOSED_FOR_WORK');
    const assign = await request(app).patch(`/api/v1/maintenance-requests/${rejected.id}/assign`).set(auth).send({ assignedToUserId: null });
    expect(assign.status).toBe(409);

    const cancelled = await createRequest(staffToken, { propertyId: property.id });
    await ok(await request(app).patch(`/api/v1/maintenance-requests/${cancelled.id}/status`).set(auth).send({ status: 'CANCELLED' }), 200);
    const woOnCancelled = await createDirectWorkOrder(staffToken, cancelled.id);
    expect(woOnCancelled.status).toBe(409);
    expect(woOnCancelled.body.error.code).toBe('MAINTENANCE_REQUEST_CLOSED_FOR_WORK');

    expect(await testPrisma.workOrder.count({ where: { organisationId } })).toBe(0);
    expect(await testPrisma.quoteRound.count({ where: { organisationId } })).toBe(0);
    expect(
      await testPrisma.notification.count({ where: { userId: resident.userId, title: { startsWith: 'Work has started' } } }),
    ).toBe(0);
  });
});
