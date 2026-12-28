import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import {
  authHeader,
  createPlainUser,
  registerTestUser,
  residentAccessToken,
} from '../helpers/auth.js';

const app = createApp();

const validProperty = {
  name: 'Marina Heights',
  code: 'MARINA-HT',
  addressLine1: '1 Marina Blvd',
  city: 'Dubai',
  country: 'UAE',
  propertyType: 'MIXED_USE',
};

const validSpace = { name: 'Apartment 1204', code: '1204', spaceType: 'APARTMENT' };

const validRequestPayload = {
  title: 'Bedroom AC leaking',
  description: 'The bedroom AC is leaking water and has stopped cooling.',
  category: 'HVAC',
  priority: 'HIGH',
};

async function setupPropertySpaceAndRequest(accessToken: string) {
  const propertyRes = await request(app)
    .post('/api/v1/properties')
    .set(authHeader(accessToken))
    .send(validProperty);
  const spaceRes = await request(app)
    .post(`/api/v1/properties/${propertyRes.body.id}/spaces`)
    .set(authHeader(accessToken))
    .send(validSpace);
  const requestRes = await request(app)
    .post('/api/v1/maintenance-requests')
    .set(authHeader(accessToken))
    .send({ ...validRequestPayload, propertyId: propertyRes.body.id, spaceId: spaceRes.body.id });
  return {
    propertyId: propertyRes.body.id as string,
    spaceId: spaceRes.body.id as string,
    maintenanceRequestId: requestRes.body.id as string,
  };
}

describe('work orders', () => {
  beforeEach(async () => {
    await resetDb();
  });

  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('requires authentication', async () => {
    const res = await request(app).get('/api/v1/work-orders');
    expect(res.status).toBe(401);
  });

  it('lets a manager create a work order from a maintenance request', async () => {
    const { accessToken, organisationId } = await registerTestUser(app);
    const { maintenanceRequestId, propertyId, spaceId } =
      await setupPropertySpaceAndRequest(accessToken);

    const res = await request(app).post('/api/v1/work-orders').set(authHeader(accessToken)).send({
      maintenanceRequestId,
      title: 'Repair leaking AC unit',
      description: 'Replace the drain pan and re-seal the unit.',
      priority: 'HIGH',
    });

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('DRAFT');
    expect(res.body.propertyId).toBe(propertyId);
    expect(res.body.spaceId).toBe(spaceId);
    expect(res.body.maintenanceRequestId).toBe(maintenanceRequestId);

    const activity = await testPrisma.activityEvent.findMany({
      where: { organisationId, eventType: 'WORK_ORDER_CREATED' },
    });
    expect(activity).toHaveLength(1);
  });

  it('prevents a second non-cancelled work order on the same maintenance request', async () => {
    const { accessToken } = await registerTestUser(app);
    const { maintenanceRequestId } = await setupPropertySpaceAndRequest(accessToken);

    const payload = {
      maintenanceRequestId,
      title: 'Repair AC',
      description: 'Fix it.',
      priority: 'HIGH',
    };
    const first = await request(app)
      .post('/api/v1/work-orders')
      .set(authHeader(accessToken))
      .send(payload);
    expect(first.status).toBe(201);

    const second = await request(app)
      .post('/api/v1/work-orders')
      .set(authHeader(accessToken))
      .send(payload);
    expect(second.status).toBe(409);
  });

  it('allows creating a new work order once the previous one was cancelled', async () => {
    const { accessToken } = await registerTestUser(app);
    const { maintenanceRequestId } = await setupPropertySpaceAndRequest(accessToken);
    const payload = {
      maintenanceRequestId,
      title: 'Repair AC',
      description: 'Fix it.',
      priority: 'HIGH',
    };

    const first = await request(app)
      .post('/api/v1/work-orders')
      .set(authHeader(accessToken))
      .send(payload);
    const cancelRes = await request(app)
      .post(`/api/v1/work-orders/${first.body.id}/cancel`)
      .set(authHeader(accessToken))
      .send({ reason: 'Raised in error' });
    expect(cancelRes.status).toBe(200);

    const second = await request(app)
      .post('/api/v1/work-orders')
      .set(authHeader(accessToken))
      .send(payload);
    expect(second.status).toBe(201);
  });

  it('is organisation-isolated', async () => {
    const orgA = await registerTestUser(app);
    const orgB = await registerTestUser(app);
    const { maintenanceRequestId } = await setupPropertySpaceAndRequest(orgA.accessToken);

    const created = await request(app)
      .post('/api/v1/work-orders')
      .set(authHeader(orgA.accessToken))
      .send({ maintenanceRequestId, title: 'Repair AC', description: 'Fix it.', priority: 'HIGH' });

    const res = await request(app)
      .get(`/api/v1/work-orders/${created.body.id}`)
      .set(authHeader(orgB.accessToken));
    expect(res.status).toBe(404);
  });

  it('rejects a work order for a maintenance request from another organisation', async () => {
    const orgA = await registerTestUser(app);
    const orgB = await registerTestUser(app);
    const { maintenanceRequestId } = await setupPropertySpaceAndRequest(orgA.accessToken);

    const res = await request(app)
      .post('/api/v1/work-orders')
      .set(authHeader(orgB.accessToken))
      .send({ maintenanceRequestId, title: 'Repair AC', description: 'Fix it.', priority: 'HIGH' });
    expect(res.status).toBe(404);
  });

  it('enforces the explicit lifecycle transitions', async () => {
    const { accessToken } = await registerTestUser(app);
    const { maintenanceRequestId } = await setupPropertySpaceAndRequest(accessToken);
    const created = await request(app)
      .post('/api/v1/work-orders')
      .set(authHeader(accessToken))
      .send({ maintenanceRequestId, title: 'Repair AC', description: 'Fix it.', priority: 'HIGH' });
    const id = created.body.id;

    // DRAFT -> IN_PROGRESS is not a legal jump.
    const invalid = await request(app)
      .patch(`/api/v1/work-orders/${id}/status`)
      .set(authHeader(accessToken))
      .send({ status: 'IN_PROGRESS' });
    expect(invalid.status).toBe(409);

    const toReady = await request(app)
      .patch(`/api/v1/work-orders/${id}/status`)
      .set(authHeader(accessToken))
      .send({ status: 'READY' });
    expect(toReady.status).toBe(200);
    expect(toReady.body.status).toBe('READY');

    const missingDate = await request(app)
      .patch(`/api/v1/work-orders/${id}/status`)
      .set(authHeader(accessToken))
      .send({ status: 'SCHEDULED' });
    expect(missingDate.status).toBe(409);

    const toScheduled = await request(app)
      .patch(`/api/v1/work-orders/${id}/status`)
      .set(authHeader(accessToken))
      .send({ status: 'SCHEDULED', scheduledAt: new Date(Date.now() + 86_400_000).toISOString() });
    expect(toScheduled.status).toBe(200);
    expect(toScheduled.body.scheduledAt).toBeTruthy();

    const toInProgress = await request(app)
      .patch(`/api/v1/work-orders/${id}/status`)
      .set(authHeader(accessToken))
      .send({ status: 'IN_PROGRESS' });
    expect(toInProgress.status).toBe(200);
    expect(toInProgress.body.startedAt).toBeTruthy();

    // M7 (maintenance-m7-architecture-design.md §3.1): the generic status
    // PATCH no longer reaches COMPLETED — completion is a staff acceptance
    // through POST /completion/accept (a policy-less, non-financial work order
    // still completes).
    const patchCompleted = await request(app)
      .patch(`/api/v1/work-orders/${id}/status`)
      .set(authHeader(accessToken))
      .send({ status: 'COMPLETED' });
    expect(patchCompleted.status).toBe(409);
    expect(patchCompleted.body.error.code).toBe('COMPLETION_ACCEPTANCE_REQUIRED');

    const toCompleted = await request(app)
      .post(`/api/v1/work-orders/${id}/completion/accept`)
      .set(authHeader(accessToken))
      .send({});
    expect(toCompleted.status).toBe(200);
    expect(toCompleted.body.workOrder.completedAt).toBeTruthy();

    const activityTypes = (
      await testPrisma.activityEvent.findMany({
        where: { entityId: id },
        orderBy: { createdAt: 'asc' },
      })
    ).map((e) => e.eventType);
    expect(activityTypes).toEqual([
      'WORK_ORDER_CREATED',
      'WORK_ORDER_STATUS_CHANGED',
      'WORK_ORDER_STATUS_CHANGED',
      'WORK_ORDER_STATUS_CHANGED',
      'WORK_ORDER_COMPLETION_ACCEPTED',
    ]);
  });

  it('assigns a contractor and records activity', async () => {
    const { accessToken, organisationId } = await registerTestUser(app);
    const { maintenanceRequestId } = await setupPropertySpaceAndRequest(accessToken);
    const created = await request(app)
      .post('/api/v1/work-orders')
      .set(authHeader(accessToken))
      .send({ maintenanceRequestId, title: 'Repair AC', description: 'Fix it.', priority: 'HIGH' });

    const contractorRes = await request(app)
      .post('/api/v1/contractors')
      .set(authHeader(accessToken))
      .send({ name: 'Acme HVAC', email: 'ops@acmehvac.com', tradeTypes: ['HVAC'] });

    const assignRes = await request(app)
      .patch(`/api/v1/work-orders/${created.body.id}/contractor`)
      .set(authHeader(accessToken))
      .send({ contractorId: contractorRes.body.id });

    expect(assignRes.status).toBe(200);
    expect(assignRes.body.contractorId).toBe(contractorRes.body.id);

    const activity = await testPrisma.activityEvent.findFirst({
      where: { organisationId, eventType: 'CONTRACTOR_ASSIGNED' },
    });
    expect(activity).toBeTruthy();
  });

  it('includes each quote contractor when fetching a work order (regression: the frontend renders quote.contractor.name directly)', async () => {
    const { accessToken } = await registerTestUser(app);
    const { maintenanceRequestId } = await setupPropertySpaceAndRequest(accessToken);
    const workOrder = await request(app)
      .post('/api/v1/work-orders')
      .set(authHeader(accessToken))
      .send({ maintenanceRequestId, title: 'Repair AC', description: 'Fix it.', priority: 'HIGH' });

    const contractorRes = await request(app)
      .post('/api/v1/contractors')
      .set(authHeader(accessToken))
      .send({ name: 'Acme HVAC', email: 'ops@acmehvac.com', tradeTypes: ['HVAC'] });
    await request(app)
      .patch(`/api/v1/work-orders/${workOrder.body.id}/contractor`)
      .set(authHeader(accessToken))
      .send({ contractorId: contractorRes.body.id });

    await request(app)
      .post('/api/v1/quotes')
      .set(authHeader(accessToken))
      .send({ workOrderId: workOrder.body.id, contractorId: contractorRes.body.id, amount: 500 });

    const res = await request(app)
      .get(`/api/v1/work-orders/${workOrder.body.id}`)
      .set(authHeader(accessToken));
    expect(res.status).toBe(200);
    expect(res.body.quotes).toHaveLength(1);
    expect(res.body.quotes[0].contractor).toMatchObject({
      id: contractorRes.body.id,
      name: 'Acme HVAC',
    });
  });

  it('filters by a comma-separated list of statuses (used by dashboard deep-links)', async () => {
    const { accessToken } = await registerTestUser(app);
    const { propertyId, maintenanceRequestId: reqA } =
      await setupPropertySpaceAndRequest(accessToken);
    const draft = await request(app).post('/api/v1/work-orders').set(authHeader(accessToken)).send({
      maintenanceRequestId: reqA,
      title: 'Repair AC',
      description: 'Fix it.',
      priority: 'HIGH',
    });

    const spaceRes = await request(app)
      .post(`/api/v1/properties/${propertyId}/spaces`)
      .set(authHeader(accessToken))
      .send({ name: 'Apartment 2001', code: '2001', spaceType: 'APARTMENT' });
    const reqBRes = await request(app)
      .post('/api/v1/maintenance-requests')
      .set(authHeader(accessToken))
      .send({ ...validRequestPayload, propertyId, spaceId: spaceRes.body.id });
    const ready = await request(app).post('/api/v1/work-orders').set(authHeader(accessToken)).send({
      maintenanceRequestId: reqBRes.body.id,
      title: 'Repair heater',
      description: 'Fix it.',
      priority: 'LOW',
    });
    await request(app)
      .patch(`/api/v1/work-orders/${ready.body.id}/status`)
      .set(authHeader(accessToken))
      .send({ status: 'READY' });

    // Single value keeps working exactly as before.
    const singleStatus = await request(app)
      .get('/api/v1/work-orders?status=DRAFT')
      .set(authHeader(accessToken));
    expect(singleStatus.status).toBe(200);
    expect(singleStatus.body.items.map((w: { id: string }) => w.id)).toEqual([draft.body.id]);

    // Comma-separated list matches the union.
    const multiStatus = await request(app)
      .get('/api/v1/work-orders?status=DRAFT,READY')
      .set(authHeader(accessToken));
    expect(multiStatus.status).toBe(200);
    expect(multiStatus.body.items.map((w: { id: string }) => w.id).sort()).toEqual(
      [draft.body.id, ready.body.id].sort(),
    );
  });

  it('filters by a comma-separated list of priorities', async () => {
    const { accessToken } = await registerTestUser(app);
    const { propertyId, maintenanceRequestId: reqA } =
      await setupPropertySpaceAndRequest(accessToken);
    const high = await request(app).post('/api/v1/work-orders').set(authHeader(accessToken)).send({
      maintenanceRequestId: reqA,
      title: 'Repair AC',
      description: 'Fix it.',
      priority: 'HIGH',
    });

    const spaceRes = await request(app)
      .post(`/api/v1/properties/${propertyId}/spaces`)
      .set(authHeader(accessToken))
      .send({ name: 'Apartment 2001', code: '2001', spaceType: 'APARTMENT' });
    const reqBRes = await request(app)
      .post('/api/v1/maintenance-requests')
      .set(authHeader(accessToken))
      .send({ ...validRequestPayload, propertyId, spaceId: spaceRes.body.id });
    const low = await request(app).post('/api/v1/work-orders').set(authHeader(accessToken)).send({
      maintenanceRequestId: reqBRes.body.id,
      title: 'Repair heater',
      description: 'Fix it.',
      priority: 'LOW',
    });

    const singlePriority = await request(app)
      .get('/api/v1/work-orders?priority=HIGH')
      .set(authHeader(accessToken));
    expect(singlePriority.status).toBe(200);
    expect(singlePriority.body.items.map((w: { id: string }) => w.id)).toEqual([high.body.id]);

    const multiPriority = await request(app)
      .get('/api/v1/work-orders?priority=LOW,HIGH')
      .set(authHeader(accessToken));
    expect(multiPriority.status).toBe(200);
    expect(multiPriority.body.items.map((w: { id: string }) => w.id).sort()).toEqual(
      [high.body.id, low.body.id].sort(),
    );
  });

  it('denies resident access entirely', async () => {
    const { accessToken: ownerToken, organisationId } = await registerTestUser(app);
    const { propertyId, spaceId, maintenanceRequestId } =
      await setupPropertySpaceAndRequest(ownerToken);
    const created = await request(app)
      .post('/api/v1/work-orders')
      .set(authHeader(ownerToken))
      .send({ maintenanceRequestId, title: 'Repair AC', description: 'Fix it.', priority: 'HIGH' });

    const resident = await createPlainUser();
    await request(app)
      .post(`/api/v1/properties/${propertyId}/memberships`)
      .set(authHeader(ownerToken))
      .send({
        email: resident.email,
        firstName: 'Resi',
        lastName: 'Dent',
        role: 'TENANT',
        spaceId,
      });
    const contact = await testPrisma.propertyContact.findFirst({
      where: { email: resident.email },
    });
    const residentToken = residentAccessToken(resident.userId, organisationId, contact!.id);

    const list = await request(app).get('/api/v1/work-orders').set(authHeader(residentToken));
    expect(list.status).toBe(403);

    const detail = await request(app)
      .get(`/api/v1/work-orders/${created.body.id}`)
      .set(authHeader(residentToken));
    expect(detail.status).toBe(403);
  });

  it('gives the resident a safe, plain-language progress label with no cost/contractor data', async () => {
    const { accessToken: ownerToken, organisationId } = await registerTestUser(app);
    const propertyRes = await request(app)
      .post('/api/v1/properties')
      .set(authHeader(ownerToken))
      .send(validProperty);
    const spaceRes = await request(app)
      .post(`/api/v1/properties/${propertyRes.body.id}/spaces`)
      .set(authHeader(ownerToken))
      .send(validSpace);

    const resident = await createPlainUser();
    await request(app)
      .post(`/api/v1/properties/${propertyRes.body.id}/memberships`)
      .set(authHeader(ownerToken))
      .send({
        email: resident.email,
        firstName: 'Resi',
        lastName: 'Dent',
        role: 'TENANT',
        spaceId: spaceRes.body.id,
      });
    const contact = await testPrisma.propertyContact.findFirst({
      where: { email: resident.email },
    });
    const residentToken = residentAccessToken(resident.userId, organisationId, contact!.id);

    const reportRes = await request(app)
      .post('/api/v1/maintenance-requests')
      .set(authHeader(residentToken))
      .send({ ...validRequestPayload, propertyId: propertyRes.body.id, spaceId: spaceRes.body.id });
    const maintenanceRequestId = reportRes.body.id as string;

    await request(app)
      .post('/api/v1/work-orders')
      .set(authHeader(ownerToken))
      .send({ maintenanceRequestId, title: 'Repair AC', description: 'Fix it.', priority: 'HIGH' });

    const res = await request(app)
      .get(`/api/v1/maintenance-requests/${maintenanceRequestId}`)
      .set(authHeader(residentToken));
    expect(res.status).toBe(200);
    expect(res.body.residentWorkOrderStatus).toBe('Being reviewed');
    expect(res.body.contractorId).toBeUndefined();
    expect(res.body.estimatedCost).toBeUndefined();
  });
});

describe('M3: Direct Work no longer bypasses approval once it has both a cost and a contractor', () => {
  beforeEach(async () => {
    await resetDb();
  });

  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  async function createDirectWorkOrder(accessToken: string) {
    const { maintenanceRequestId } = await setupPropertySpaceAndRequest(accessToken);
    const created = await request(app)
      .post('/api/v1/work-orders')
      .set(authHeader(accessToken))
      .send({ maintenanceRequestId, title: 'Repair AC', description: 'Fix it.', priority: 'HIGH' });
    return created.body.id as string;
  }

  async function createContractor(accessToken: string) {
    const res = await request(app)
      .post('/api/v1/contractors')
      .set(authHeader(accessToken))
      .send({
        name: 'Acme HVAC',
        email: `ops+${Date.now()}-${Math.random().toString(36).slice(2)}@acmehvac.com`,
        tradeTypes: ['HVAC'],
      });
    return res.body.id as string;
  }

  it('a zero-cost, zero-quote Direct Work order still reaches READY immediately (no regression)', async () => {
    const { accessToken } = await registerTestUser(app);
    const workOrderId = await createDirectWorkOrder(accessToken);

    const toReady = await request(app)
      .patch(`/api/v1/work-orders/${workOrderId}/status`)
      .set(authHeader(accessToken))
      .send({ status: 'READY' });
    expect(toReady.status).toBe(200);

    const quotes = await testPrisma.contractorQuote.count({ where: { workOrderId } });
    expect(quotes).toBe(0);
  });

  it('setting cost alone (no contractor yet) blocks READY — priced but unassigned is not "nothing to wait for"', async () => {
    const { accessToken } = await registerTestUser(app);
    const workOrderId = await createDirectWorkOrder(accessToken);

    const costRes = await request(app)
      .patch(`/api/v1/work-orders/${workOrderId}/cost`)
      .set(authHeader(accessToken))
      .send({ estimatedCost: 450 });
    expect(costRes.status).toBe(200);

    const quotesAfterCost = await testPrisma.contractorQuote.count({ where: { workOrderId } });
    expect(quotesAfterCost).toBe(0);

    const toReady = await request(app)
      .patch(`/api/v1/work-orders/${workOrderId}/status`)
      .set(authHeader(accessToken))
      .send({ status: 'READY' });
    expect(toReady.status).toBe(409);
  });

  it('assigning a contractor after cost is set creates a synthetic DIRECT_WORK quote and governs release', async () => {
    const { accessToken, organisationId } = await registerTestUser(app);
    await request(app)
      .put('/api/v1/organisations/me/approval-policy')
      .set(authHeader(accessToken))
      .send({
        currencyCode: 'AUD',
        enabled: true,
        rules: [{ maxAmount: null, workflowMode: 'APPROVAL_ONLY' }],
      });

    const workOrderId = await createDirectWorkOrder(accessToken);
    await request(app)
      .patch(`/api/v1/work-orders/${workOrderId}/cost`)
      .set(authHeader(accessToken))
      .send({ estimatedCost: 500 });

    const contractorId = await createContractor(accessToken);
    const assignRes = await request(app)
      .patch(`/api/v1/work-orders/${workOrderId}/contractor`)
      .set(authHeader(accessToken))
      .send({ contractorId });
    expect(assignRes.status).toBe(200);

    const quote = await testPrisma.contractorQuote.findFirst({ where: { workOrderId } });
    expect(quote).toBeTruthy();
    expect(quote!.source).toBe('DIRECT_WORK');
    expect(quote!.contractorId).toBe(contractorId);
    expect(Number(quote!.amount)).toBe(500);
    expect(quote!.workflowMode).toBe('APPROVAL_ONLY');
    expect(quote!.organisationId).toBe(organisationId);

    // Not yet approved — the policy-required workflow is outstanding, so
    // release is blocked exactly like any other APPROVAL_ONLY quote.
    const blockedReady = await request(app)
      .patch(`/api/v1/work-orders/${workOrderId}/status`)
      .set(authHeader(accessToken))
      .send({ status: 'READY' });
    expect(blockedReady.status).toBe(409);

    // workflowMode on the synthetic quote is a pre-selected suggestion
    // only, same as any other Direct Work quote — a manager must still
    // explicitly confirm it via setWorkflowMode before approve() does
    // anything (see QuotesService.create()'s own comment this synthetic
    // creation deliberately mirrors).
    const confirmRes = await request(app)
      .patch(`/api/v1/quotes/${quote!.id}/workflow-mode`)
      .set(authHeader(accessToken))
      .send({ workflowMode: 'APPROVAL_ONLY' });
    expect(confirmRes.status).toBe(200);

    const approveRes = await request(app)
      .post(`/api/v1/quotes/${quote!.id}/approve`)
      .set(authHeader(accessToken));
    expect(approveRes.status).toBe(200);

    // approve() auto-advances DRAFT -> READY itself once the required
    // workflow completes (QuotesService.approve's own maybeReleaseWorkOrder
    // call) — the same behaviour an RFQ-awarded quote already has.
    const released = await request(app)
      .get(`/api/v1/work-orders/${workOrderId}`)
      .set(authHeader(accessToken));
    expect(released.body.status).toBe('READY');
  });

  it('assigning a contractor first, then setting cost, still creates the synthetic quote (order-independent)', async () => {
    const { accessToken } = await registerTestUser(app);
    const workOrderId = await createDirectWorkOrder(accessToken);
    const contractorId = await createContractor(accessToken);

    await request(app)
      .patch(`/api/v1/work-orders/${workOrderId}/contractor`)
      .set(authHeader(accessToken))
      .send({ contractorId });

    const quotesBeforeCost = await testPrisma.contractorQuote.count({ where: { workOrderId } });
    expect(quotesBeforeCost).toBe(0);

    const costRes = await request(app)
      .patch(`/api/v1/work-orders/${workOrderId}/cost`)
      .set(authHeader(accessToken))
      .send({ estimatedCost: 300 });
    expect(costRes.status).toBe(200);

    const quote = await testPrisma.contractorQuote.findFirst({ where: { workOrderId } });
    expect(quote).toBeTruthy();
    expect(quote!.source).toBe('DIRECT_WORK');
    expect(Number(quote!.amount)).toBe(300);
  });

  it('never creates a second synthetic quote once one already exists (e.g. a later cost revision)', async () => {
    const { accessToken } = await registerTestUser(app);
    const workOrderId = await createDirectWorkOrder(accessToken);
    const contractorId = await createContractor(accessToken);

    await request(app)
      .patch(`/api/v1/work-orders/${workOrderId}/cost`)
      .set(authHeader(accessToken))
      .send({ estimatedCost: 200 });
    await request(app)
      .patch(`/api/v1/work-orders/${workOrderId}/contractor`)
      .set(authHeader(accessToken))
      .send({ contractorId });

    const firstQuote = await testPrisma.contractorQuote.findFirst({ where: { workOrderId } });
    expect(firstQuote).toBeTruthy();

    // A later cost revision must never spawn a second quote behind the
    // existing one's back.
    await request(app)
      .patch(`/api/v1/work-orders/${workOrderId}/cost`)
      .set(authHeader(accessToken))
      .send({ estimatedCost: 275 });

    const quotes = await testPrisma.contractorQuote.findMany({ where: { workOrderId } });
    expect(quotes).toHaveLength(1);
    expect(quotes[0]!.id).toBe(firstQuote!.id);
    // The quote's own amount is the frozen commercial commitment — a cost
    // revision alone doesn't rewrite an already-recorded quote.
    expect(Number(quotes[0]!.amount)).toBe(200);
  });

  it('a Work Order awarded via the RFQ path is unaffected — its own quote already governs release, no synthetic quote is created', async () => {
    const { accessToken } = await registerTestUser(app);
    const { maintenanceRequestId } = await setupPropertySpaceAndRequest(accessToken);
    const contractorId = await createContractor(accessToken);

    const roundRes = await request(app)
      .post('/api/v1/quote-rounds')
      .set(authHeader(accessToken))
      .send({
        maintenanceRequestId,
        title: 'AC repair RFQ',
        scopeDescription: 'Diagnose and repair the leaking AC unit.',
        contractorIds: [contractorId],
      });
    expect(roundRes.status).toBe(201);
    const invitation = roundRes.body.invitations[0] as { quoteId: string };

    await request(app)
      .patch(`/api/v1/quotes/${invitation.quoteId}/submit`)
      .set(authHeader(accessToken))
      .send({ amount: 600 });

    const awardRes = await request(app)
      .post(`/api/v1/quote-rounds/${roundRes.body.id}/award`)
      .set(authHeader(accessToken))
      .send({ quoteId: invitation.quoteId });
    expect(awardRes.status).toBe(200);
    const workOrderId = awardRes.body.workOrder.id as string;

    await request(app)
      .patch(`/api/v1/work-orders/${workOrderId}/cost`)
      .set(authHeader(accessToken))
      .send({ estimatedCost: 600 });

    const quotes = await testPrisma.contractorQuote.findMany({ where: { workOrderId } });
    expect(quotes).toHaveLength(1);
    expect(quotes[0]!.source).not.toBe('DIRECT_WORK');
  });
});
