import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import { authHeader, createPlainUser, registerTestUser, residentAccessToken } from '../helpers/auth.js';
import { PurchaseCommitmentService } from '../../src/modules/financials/purchase-commitment.service.js';

/**
 * M2 (maintenance-financial integration) — PurchaseCommitmentService, via
 * its own /api/v1/purchase-commitments routes. Setup mirrors
 * budget-availability.test.ts exactly (same scheme shape) plus a Work
 * Order to commit against.
 *
 * M6 final remediation (design doc §20.2) — manual commitment governance.
 * The manual /purchase-commitments write endpoints now refuse (409) any
 * maintenance-linked work order (create) and any lifecycle-managed
 * commitment (adjust/consume/release/cancel). Every work order the API can
 * create today is maintenance-linked (POST /work-orders requires
 * maintenanceRequestId; RFQ award copies it), so the generic M2 mechanics
 * tests below now run against a NON-maintenance work order
 * (createGenericWorkOrder — WorkOrder.maintenanceRequestId is nullable in
 * the schema, e.g. legacy/imported rows), which is exactly the
 * "legitimate unrelated functionality" the manual endpoints still serve.
 * Their assertions are unchanged. The refusals themselves are covered by
 * the new "manual commitment governance (M6 final remediation)" block.
 */

const app = createApp();

const validProperty = {
  name: 'Darling Harbour Towers',
  code: 'DARLING-01',
  addressLine1: '88 Harbour Street',
  city: 'Sydney',
  state: 'NSW',
  country: 'Australia',
  propertyType: 'RESIDENTIAL',
};

async function registerAuOrg() {
  const session = await registerTestUser(app, {});
  const patchRes = await request(app)
    .patch('/api/v1/organisations/me')
    .set(authHeader(session.accessToken))
    .send({ countryCode: 'AU' });
  expect(patchRes.status).toBe(200);
  return session;
}

async function createProperty(accessToken: string) {
  const res = await request(app)
    .post('/api/v1/properties')
    .set(authHeader(accessToken))
    .send({ ...validProperty, code: `DARLING-${Date.now()}-${Math.random().toString(36).slice(2)}` });
  expect(res.status).toBe(201);
  return res.body as { id: string };
}

async function enableStrata(accessToken: string, propertyId: string) {
  return request(app)
    .post(`/api/v1/properties/${propertyId}/strata/enable`)
    .set(authHeader(accessToken))
    .send({ strataPlanNumber: 'SP90001' });
}

async function setLots(accessToken: string, propertyId: string, lots: unknown[]) {
  const res = await request(app)
    .put(`/api/v1/properties/${propertyId}/strata/lots`)
    .set(authHeader(accessToken))
    .send({ lots });
  expect(res.status).toBe(200);
  return res.body;
}

async function completeStrataSetup(accessToken: string, propertyId: string) {
  const res = await request(app)
    .post(`/api/v1/properties/${propertyId}/strata/complete`)
    .set(authHeader(accessToken));
  expect(res.status).toBe(200);
}

async function startFinancialSetup(accessToken: string, propertyId: string) {
  const res = await request(app)
    .post(`/api/v1/properties/${propertyId}/financials`)
    .set(authHeader(accessToken))
    .send({ financialYearStartDate: '2026-07-01', financialYearEndDate: '2027-06-30', cutoverDate: '2026-10-01' });
  expect(res.status).toBe(200);
}

async function addFund(accessToken: string, propertyId: string, fundType: string) {
  const res = await request(app)
    .post(`/api/v1/properties/${propertyId}/financials/funds`)
    .set(authHeader(accessToken))
    .send({ fundType });
  expect(res.status).toBe(200);
  return res.body;
}

async function setLotPositions(accessToken: string, propertyId: string, positions: unknown[]) {
  const res = await request(app)
    .put(`/api/v1/properties/${propertyId}/financials/lot-positions`)
    .set(authHeader(accessToken))
    .send({ positions });
  expect(res.status).toBe(200);
}

async function activateFinancialSetup(accessToken: string, propertyId: string) {
  return request(app).post(`/api/v1/properties/${propertyId}/financials/activate`).set(authHeader(accessToken));
}

async function createAccount(accessToken: string, propertyId: string, body: Record<string, unknown>) {
  const res = await request(app)
    .post(`/api/v1/properties/${propertyId}/financials/accounts`)
    .set(authHeader(accessToken))
    .send(body);
  expect(res.status).toBe(201);
  return res.body as { id: string; code: string };
}

async function createPeriod(accessToken: string, propertyId: string, startDate: string, endDate: string) {
  const res = await request(app)
    .post(`/api/v1/properties/${propertyId}/financials/periods`)
    .set(authHeader(accessToken))
    .send({ startDate, endDate });
  expect(res.status).toBe(201);
  return res.body;
}

async function createActiveScheme(accessToken: string) {
  const property = await createProperty(accessToken);
  await enableStrata(accessToken, property.id);
  const summary = await setLots(accessToken, property.id, [{ kind: 'new', name: 'Lot 1', code: 'L1', unitsOfEntitlement: 100 }]);
  await completeStrataSetup(accessToken, property.id);
  await startFinancialSetup(accessToken, property.id);
  await addFund(accessToken, property.id, 'ADMINISTRATION');
  const afterCapitalWorks = await addFund(accessToken, property.id, 'CAPITAL_WORKS');
  const administrationFundId = (afterCapitalWorks.funds as Array<{ id: string; fundType: string }>).find(
    (f) => f.fundType === 'ADMINISTRATION',
  )!.id;
  const lots = summary.lots as Array<{ spaceId: string }>;
  await setLotPositions(accessToken, property.id, [
    { spaceId: lots[0]!.spaceId, amountOwing: 0, creditBalance: 0, asOfDate: '2026-10-01' },
  ]);

  const expense = await createAccount(accessToken, property.id, { code: '500000', name: 'Repairs & Maintenance', classification: 'EXPENSE' });
  await createPeriod(accessToken, property.id, '2026-07-01', '2026-12-31');

  const activation = await activateFinancialSetup(accessToken, property.id);
  expect(activation.status).toBe(200);

  return { property, administrationFundId, expense };
}

async function createBudgetWithLine(
  accessToken: string,
  propertyId: string,
  financialFundId: string,
  accountId: string,
  plannedAmount: number,
) {
  const budgetRes = await request(app)
    .post(`/api/v1/properties/${propertyId}/financials/budgets`)
    .set(authHeader(accessToken))
    .send({ financialYearStartDate: '2026-07-01', financialYearEndDate: '2027-06-30' });
  expect(budgetRes.status).toBe(201);
  const budgetId = budgetRes.body.id as string;

  const lineRes = await request(app)
    .post(`/api/v1/properties/${propertyId}/financials/budgets/${budgetId}/lines`)
    .set(authHeader(accessToken))
    .send({ financialFundId, accountId, category: 'Repairs', plannedAmount });
  expect(lineRes.status).toBe(201);
  const lineId = (lineRes.body.lines as Array<{ id: string; accountId: string | null }>).find(
    (l) => l.accountId === accountId,
  )!.id;

  expect((await request(app).post(`/api/v1/properties/${propertyId}/financials/budgets/${budgetId}/approve`).set(authHeader(accessToken))).status).toBe(200);
  expect((await request(app).post(`/api/v1/properties/${propertyId}/financials/budgets/${budgetId}/activate`).set(authHeader(accessToken))).status).toBe(200);

  return { budgetId, lineId };
}

async function createWorkOrder(accessToken: string, propertyId: string, overrides: Record<string, unknown> = {}) {
  const requestRes = await request(app)
    .post('/api/v1/maintenance-requests')
    .set(authHeader(accessToken))
    .send({ propertyId, title: 'Fix the lift', description: 'Lift is stuck on level 3', category: 'STRUCTURAL', priority: 'HIGH' });
  expect(requestRes.status).toBe(201);

  const woRes = await request(app)
    .post('/api/v1/work-orders')
    .set(authHeader(accessToken))
    .send({
      maintenanceRequestId: requestRes.body.id,
      title: 'Lift repair',
      description: 'Engage a lift technician',
      priority: 'HIGH',
      ...overrides,
    });
  expect(woRes.status).toBe(201);

  // M3 (design doc §10#8) — PurchaseCommitmentService.createCommitment now
  // requires WorkOrder.status >= READY. A freshly-created work order has
  // no cost/contractor yet, so it releases immediately under the
  // pre-existing "nothing to wait for" rule (unchanged by M3) — advance it
  // here so every test in this file can go straight to exercising
  // commitment behaviour, which is what they actually test.
  const readyRes = await request(app)
    .patch(`/api/v1/work-orders/${woRes.body.id}/status`)
    .set(authHeader(accessToken))
    .send({ status: 'READY' });
  expect(readyRes.status).toBe(200);

  return woRes.body as { id: string; currencyCode: string };
}

/** A READY work order with NO maintenance request (M6 final remediation —
 * see this file's doc comment). Inserted directly: no API path creates
 * one today. */
async function createGenericWorkOrder(propertyId: string) {
  const property = await testPrisma.property.findUniqueOrThrow({ where: { id: propertyId } });
  const owner = await testPrisma.organisationMembership.findFirstOrThrow({
    where: { organisationId: property.organisationId, role: 'OWNER' },
  });
  return testPrisma.workOrder.create({
    data: {
      publicReference: `WO-GEN${Date.now()}${Math.random().toString(36).slice(2, 8)}`.toUpperCase(),
      organisationId: property.organisationId,
      propertyId,
      title: 'General building works',
      description: 'Not linked to a maintenance request',
      priority: 'MEDIUM',
      status: 'READY',
      createdByUserId: owner.userId,
      currencyCode: 'AUD',
    },
  });
}

async function createCommitment(accessToken: string, body: Record<string, unknown>) {
  return request(app).post('/api/v1/purchase-commitments').set(authHeader(accessToken)).send(body);
}

async function getCommitment(accessToken: string, id: string) {
  return request(app).get(`/api/v1/purchase-commitments/${id}`).set(authHeader(accessToken));
}

async function adjustCommitment(accessToken: string, id: string, body: Record<string, unknown>) {
  return request(app).patch(`/api/v1/purchase-commitments/${id}/adjust`).set(authHeader(accessToken)).send(body);
}

async function consumeCommitment(accessToken: string, id: string, body: Record<string, unknown>) {
  return request(app).post(`/api/v1/purchase-commitments/${id}/consume`).set(authHeader(accessToken)).send(body);
}

async function releaseCommitment(accessToken: string, id: string, body: Record<string, unknown>) {
  return request(app).post(`/api/v1/purchase-commitments/${id}/release`).set(authHeader(accessToken)).send(body);
}

async function cancelCommitment(accessToken: string, id: string, body: Record<string, unknown>) {
  return request(app).post(`/api/v1/purchase-commitments/${id}/cancel`).set(authHeader(accessToken)).send(body);
}

async function createPropertyRoleToken(ownerAccessToken: string, organisationId: string, propertyId: string, role: string) {
  const user = await createPlainUser();
  await request(app)
    .post(`/api/v1/properties/${propertyId}/memberships`)
    .set(authHeader(ownerAccessToken))
    .send({ email: user.email, firstName: 'P', lastName: 'M', role });
  const contact = await testPrisma.propertyContact.findFirstOrThrow({ where: { organisationId, email: user.email } });
  return residentAccessToken(user.userId, organisationId, contact.id);
}

describe('PurchaseCommitmentService (M2)', () => {
  beforeEach(async () => {
    await resetDb();
  });

  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  describe('createCommitment', () => {
    it('creates a commitment within budget and never posts a JournalEntry', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createActiveScheme(accessToken);
      const { lineId } = await createBudgetWithLine(accessToken, scheme.property.id, scheme.administrationFundId, scheme.expense.id, 1000);
      const workOrder = await createGenericWorkOrder(scheme.property.id);

      const before = await testPrisma.journalEntry.count({ where: { propertyId: scheme.property.id } });
      const res = await createCommitment(accessToken, { workOrderId: workOrder.id, financialBudgetLineId: lineId, amount: '400.00' });
      const after = await testPrisma.journalEntry.count({ where: { propertyId: scheme.property.id } });

      expect(res.status).toBe(201);
      expect(res.body.committedAmount).toBe('400.00');
      expect(res.body.outstandingAmount).toBe('400.00');
      expect(res.body.status).toBe('OPEN');
      expect(res.body.overBudgetWarning).toBe(false);
      expect(after).toBe(before);

      const events = res.body.events as Array<{ eventType: string }>;
      expect(events.map((e) => e.eventType)).toEqual(['CREATED']);
    });

    it('requires a positive amount', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createActiveScheme(accessToken);
      const { lineId } = await createBudgetWithLine(accessToken, scheme.property.id, scheme.administrationFundId, scheme.expense.id, 1000);
      const workOrder = await createGenericWorkOrder(scheme.property.id);

      const res = await createCommitment(accessToken, { workOrderId: workOrder.id, financialBudgetLineId: lineId, amount: '0.00' });
      expect(res.status).toBe(422);
    });

    it('rejects a duplicate commitment for the same work order', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createActiveScheme(accessToken);
      const { lineId } = await createBudgetWithLine(accessToken, scheme.property.id, scheme.administrationFundId, scheme.expense.id, 1000);
      const workOrder = await createGenericWorkOrder(scheme.property.id);

      const first = await createCommitment(accessToken, { workOrderId: workOrder.id, financialBudgetLineId: lineId, amount: '100.00' });
      expect(first.status).toBe(201);

      const second = await createCommitment(accessToken, { workOrderId: workOrder.id, financialBudgetLineId: lineId, amount: '50.00' });
      expect(second.status).toBe(409);
    });

    it('rejects a budget line from a different property (cross-property isolation)', async () => {
      const { accessToken } = await registerAuOrg();
      const schemeA = await createActiveScheme(accessToken);
      const schemeB = await createActiveScheme(accessToken);
      const { lineId: lineBId } = await createBudgetWithLine(accessToken, schemeB.property.id, schemeB.administrationFundId, schemeB.expense.id, 1000);
      const workOrderA = await createGenericWorkOrder(schemeA.property.id);

      const res = await createCommitment(accessToken, { workOrderId: workOrderA.id, financialBudgetLineId: lineBId, amount: '100.00' });
      expect(res.status).toBe(404);
    });

    it('rejects exceeding available budget under the default RESTRICT mode without an override, then accepts with financials.approve + a reason', async () => {
      const { accessToken, organisationId } = await registerAuOrg();
      const scheme = await createActiveScheme(accessToken);
      const { lineId } = await createBudgetWithLine(accessToken, scheme.property.id, scheme.administrationFundId, scheme.expense.id, 500);
      const workOrder = await createGenericWorkOrder(scheme.property.id);

      const config = await testPrisma.financialConfiguration.findUniqueOrThrow({ where: { propertyId: scheme.property.id } });
      expect(config.budgetControlMode).toBe('RESTRICT');

      const withoutOverride = await createCommitment(accessToken, { workOrderId: workOrder.id, financialBudgetLineId: lineId, amount: '600.00' });
      expect(withoutOverride.status).toBe(409);

      // financials.manage-only caller (no financials.approve) can't supply
      // a valid override either — FACILITY_MANAGER has maintenance.manage
      // but no financials.* by default, so it's blocked at the route
      // before ever reaching the override logic; confirmed separately in
      // the security describe block below.

      const withOverride = await createCommitment(accessToken, {
        workOrderId: workOrder.id,
        financialBudgetLineId: lineId,
        amount: '600.00',
        overrideReason: 'Urgent lift repair — committee verbally approved exceeding budget',
      });
      expect(withOverride.status).toBe(201);
      expect(withOverride.body.overBudgetWarning).toBe(true);
      const eventTypes = (withOverride.body.events as Array<{ eventType: string }>).map((e) => e.eventType);
      expect(eventTypes).toEqual(['CREATED', 'OVERRIDE_APPLIED']);
      void organisationId;
    });

    it('lets an over-budget commitment through with just a warning when budgetControlMode = WARN', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createActiveScheme(accessToken);
      const { lineId } = await createBudgetWithLine(accessToken, scheme.property.id, scheme.administrationFundId, scheme.expense.id, 500);
      const workOrder = await createGenericWorkOrder(scheme.property.id);

      await testPrisma.financialConfiguration.update({
        where: { propertyId: scheme.property.id },
        data: { budgetControlMode: 'WARN' },
      });

      const res = await createCommitment(accessToken, { workOrderId: workOrder.id, financialBudgetLineId: lineId, amount: '600.00' });
      expect(res.status).toBe(201);
      expect(res.body.overBudgetWarning).toBe(true);
    });

    it('treats a bare fund allocation with no approved budget the same as over-budget — requires an override under RESTRICT', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createActiveScheme(accessToken);
      const workOrder = await createGenericWorkOrder(scheme.property.id);

      const res = await createCommitment(accessToken, { workOrderId: workOrder.id, financialFundId: scheme.administrationFundId, amount: '100.00' });
      expect(res.status).toBe(409);

      const withOverride = await createCommitment(accessToken, {
        workOrderId: workOrder.id,
        financialFundId: scheme.administrationFundId,
        amount: '100.00',
        overrideReason: 'No approved budget yet — proceeding on committee instruction',
      });
      expect(withOverride.status).toBe(201);
    });
  });

  describe('adjustCommitment', () => {
    it('requires a reason and financials.approve, and rejects making outstanding negative', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createActiveScheme(accessToken);
      const { lineId } = await createBudgetWithLine(accessToken, scheme.property.id, scheme.administrationFundId, scheme.expense.id, 1000);
      const workOrder = await createGenericWorkOrder(scheme.property.id);
      const commitment = await createCommitment(accessToken, { workOrderId: workOrder.id, financialBudgetLineId: lineId, amount: '400.00' });

      const noReason = await adjustCommitment(accessToken, commitment.body.id, { deltaAmount: '100.00', reason: '' });
      expect(noReason.status).toBe(422);

      const tooNegative = await adjustCommitment(accessToken, commitment.body.id, { deltaAmount: '-500.00', reason: 'Scope reduced' });
      expect(tooNegative.status).toBe(422);

      const ok = await adjustCommitment(accessToken, commitment.body.id, { deltaAmount: '-100.00', reason: 'Scope reduced' });
      expect(ok.status).toBe(200);
      expect(ok.body.committedAmount).toBe('300.00');
      expect(ok.body.outstandingAmount).toBe('300.00');
    });

    it('applies the same RESTRICT/override rule to an upward adjustment that would exceed budget', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createActiveScheme(accessToken);
      const { lineId } = await createBudgetWithLine(accessToken, scheme.property.id, scheme.administrationFundId, scheme.expense.id, 500);
      const workOrder = await createGenericWorkOrder(scheme.property.id);
      const commitment = await createCommitment(accessToken, { workOrderId: workOrder.id, financialBudgetLineId: lineId, amount: '400.00' });

      const rejected = await adjustCommitment(accessToken, commitment.body.id, { deltaAmount: '200.00', reason: 'Scope increased' });
      expect(rejected.status).toBe(409);

      const approved = await adjustCommitment(accessToken, commitment.body.id, {
        deltaAmount: '200.00',
        reason: 'Scope increased',
        overrideReason: 'Committee approved additional spend',
      });
      expect(approved.status).toBe(200);
      expect(approved.body.committedAmount).toBe('600.00');
    });
  });

  describe('consumeCommitment', () => {
    it('rejects consuming more than outstanding, closes the commitment once fully consumed, and is idempotent on a repeated sourceId', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createActiveScheme(accessToken);
      const { lineId } = await createBudgetWithLine(accessToken, scheme.property.id, scheme.administrationFundId, scheme.expense.id, 1000);
      const workOrder = await createGenericWorkOrder(scheme.property.id);
      const commitment = await createCommitment(accessToken, { workOrderId: workOrder.id, financialBudgetLineId: lineId, amount: '400.00' });

      const tooMuch = await consumeCommitment(accessToken, commitment.body.id, { amount: '500.00' });
      expect(tooMuch.status).toBe(422);

      const sourceKey = { sourceType: 'SUPPLIER_INVOICE', sourceId: 'inv-fixture-1', sourceEventVersion: 1 };
      const first = await consumeCommitment(accessToken, commitment.body.id, { amount: '400.00', ...sourceKey });
      expect(first.status).toBe(200);
      expect(first.body.consumedAmount).toBe('400.00');
      expect(first.body.outstandingAmount).toBe('0.00');
      expect(first.body.status).toBe('CLOSED');

      const retry = await consumeCommitment(accessToken, commitment.body.id, { amount: '400.00', ...sourceKey });
      expect(retry.status).toBe(200);
      expect(retry.body.consumedAmount).toBe('400.00');

      const eventCount = await testPrisma.purchaseCommitmentEvent.count({
        where: { purchaseCommitmentId: commitment.body.id, eventType: 'CONSUMED' },
      });
      expect(eventCount).toBe(1);
    });
  });

  describe('releaseCommitment / cancelCommitment', () => {
    it('releases part of the outstanding amount, closing once it reaches zero', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createActiveScheme(accessToken);
      const { lineId } = await createBudgetWithLine(accessToken, scheme.property.id, scheme.administrationFundId, scheme.expense.id, 1000);
      const workOrder = await createGenericWorkOrder(scheme.property.id);
      const commitment = await createCommitment(accessToken, { workOrderId: workOrder.id, financialBudgetLineId: lineId, amount: '400.00' });

      const tooMuch = await releaseCommitment(accessToken, commitment.body.id, { amount: '500.00', reason: 'Quote came in lower' });
      expect(tooMuch.status).toBe(422);

      const noReason = await request(app)
        .post(`/api/v1/purchase-commitments/${commitment.body.id}/release`)
        .set(authHeader(accessToken))
        .send({ amount: '100.00', reason: '' });
      expect(noReason.status).toBe(422);

      const partial = await releaseCommitment(accessToken, commitment.body.id, { amount: '100.00', reason: 'Quote came in lower' });
      expect(partial.status).toBe(200);
      expect(partial.body.releasedAmount).toBe('100.00');
      expect(partial.body.outstandingAmount).toBe('300.00');
      expect(partial.body.status).toBe('OPEN');

      const rest = await releaseCommitment(accessToken, commitment.body.id, { amount: '300.00', reason: 'Work order cancelled' });
      expect(rest.status).toBe(200);
      expect(rest.body.outstandingAmount).toBe('0.00');
      expect(rest.body.status).toBe('CLOSED');
    });

    it('cancelling releases the entire remaining outstanding amount and sets status CANCELLED', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createActiveScheme(accessToken);
      const { lineId } = await createBudgetWithLine(accessToken, scheme.property.id, scheme.administrationFundId, scheme.expense.id, 1000);
      const workOrder = await createGenericWorkOrder(scheme.property.id);
      const commitment = await createCommitment(accessToken, { workOrderId: workOrder.id, financialBudgetLineId: lineId, amount: '400.00' });
      await consumeCommitment(accessToken, commitment.body.id, { amount: '100.00' });

      const cancelled = await cancelCommitment(accessToken, commitment.body.id, { reason: 'Job abandoned' });
      expect(cancelled.status).toBe(200);
      expect(cancelled.body.status).toBe('CANCELLED');
      expect(cancelled.body.outstandingAmount).toBe('0.00');
      expect(cancelled.body.releasedAmount).toBe('300.00');
      expect(cancelled.body.consumedAmount).toBe('100.00');

      const again = await cancelCommitment(accessToken, commitment.body.id, { reason: 'retry' });
      expect(again.status).toBe(409);
    });
  });

  describe('concurrency', () => {
    it('serializes two concurrent createCommitment calls against the same budget line so only one fits within available budget', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createActiveScheme(accessToken);
      const { lineId } = await createBudgetWithLine(accessToken, scheme.property.id, scheme.administrationFundId, scheme.expense.id, 1000);
      const workOrderA = await createGenericWorkOrder(scheme.property.id);
      const workOrderB = await createGenericWorkOrder(scheme.property.id);

      const [resA, resB] = await Promise.all([
        createCommitment(accessToken, { workOrderId: workOrderA.id, financialBudgetLineId: lineId, amount: '700.00' }),
        createCommitment(accessToken, { workOrderId: workOrderB.id, financialBudgetLineId: lineId, amount: '700.00' }),
      ]);

      const statuses = [resA.status, resB.status].sort();
      // Exactly one must succeed (RESTRICT mode, no override given) — the
      // FOR UPDATE lock must serialize these, never letting both read the
      // same $1000 headroom as available simultaneously.
      expect(statuses).toEqual([201, 409]);

      const openCommitments = await testPrisma.purchaseCommitment.count({
        where: { financialBudgetLineId: lineId, status: 'OPEN' },
      });
      expect(openCommitments).toBe(1);
    });
  });

  describe('security', () => {
    it('rejects every mutating action for a caller with maintenance.manage but no financials.* capability', async () => {
      const { accessToken: ownerToken, organisationId } = await registerAuOrg();
      const scheme = await createActiveScheme(ownerToken);
      const { lineId } = await createBudgetWithLine(ownerToken, scheme.property.id, scheme.administrationFundId, scheme.expense.id, 1000);
      const workOrder = await createGenericWorkOrder(scheme.property.id);
      const commitment = await createCommitment(ownerToken, { workOrderId: workOrder.id, financialBudgetLineId: lineId, amount: '400.00' });

      const facilityManagerToken = await createPropertyRoleToken(ownerToken, organisationId, scheme.property.id, 'FACILITY_MANAGER');

      const createAttempt = await createCommitment(facilityManagerToken, { workOrderId: workOrder.id, financialBudgetLineId: lineId, amount: '10.00' });
      expect(createAttempt.status).toBe(403);

      const adjustAttempt = await adjustCommitment(facilityManagerToken, commitment.body.id, { deltaAmount: '10.00', reason: 'x' });
      expect(adjustAttempt.status).toBe(403);

      const releaseAttempt = await releaseCommitment(facilityManagerToken, commitment.body.id, { amount: '10.00', reason: 'x' });
      expect(releaseAttempt.status).toBe(403);

      const cancelAttempt = await cancelCommitment(facilityManagerToken, commitment.body.id, { reason: 'x' });
      expect(cancelAttempt.status).toBe(403);

      const getAttempt = await getCommitment(facilityManagerToken, commitment.body.id);
      expect(getAttempt.status).toBe(403);
    });

    it('M3: a committee member holds no financials.view by default, so cannot read or mutate a commitment via the financial module', async () => {
      const { accessToken: ownerToken, organisationId } = await registerAuOrg();
      const scheme = await createActiveScheme(ownerToken);
      const { lineId } = await createBudgetWithLine(ownerToken, scheme.property.id, scheme.administrationFundId, scheme.expense.id, 1000);
      const workOrder = await createGenericWorkOrder(scheme.property.id);
      const commitment = await createCommitment(ownerToken, { workOrderId: workOrder.id, financialBudgetLineId: lineId, amount: '400.00' });

      const committeeToken = await createPropertyRoleToken(ownerToken, organisationId, scheme.property.id, 'COMMITTEE_MEMBER');

      // Before M3, COMMITTEE_MEMBER held financials.view by default; this
      // let a committee member read (but not mutate) the financial
      // module's own commitment screens. M3 removed that default — the
      // financial context a committee member needs for a specific
      // decision now travels with that decision's submission pack
      // (committee.view), not through a blanket grant of the financial
      // module. See capabilities.ts's own doc comment and the M3
      // architecture design doc §6.6.
      const getAttempt = await getCommitment(committeeToken, commitment.body.id);
      expect(getAttempt.status).toBe(403);

      const adjustAttempt = await adjustCommitment(committeeToken, commitment.body.id, { deltaAmount: '10.00', reason: 'x' });
      expect(adjustAttempt.status).toBe(403);
    });
  });
  describe('manual commitment governance (M6 final remediation)', () => {
    it('refuses manual creation on a maintenance-linked work order (409) — its commitment is created only at formal issuance', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createActiveScheme(accessToken);
      const { lineId } = await createBudgetWithLine(accessToken, scheme.property.id, scheme.administrationFundId, scheme.expense.id, 1000);
      const workOrder = await createWorkOrder(accessToken, scheme.property.id);

      const res = await createCommitment(accessToken, { workOrderId: workOrder.id, financialBudgetLineId: lineId, amount: '400.00' });
      expect(res.status).toBe(409);
      expect(res.body.error.message).toMatch(/created automatically when the work order is formally issued/);
      expect(await testPrisma.purchaseCommitment.count({ where: { workOrderId: workOrder.id } })).toBe(0);
    });

    it('refuses manual adjust/consume/release/cancel on a lifecycle-managed commitment (maintenance-linked, legacy MANUAL origin), naming the legitimate path, and changes nothing', async () => {
      const { accessToken, organisationId, userId } = await registerAuOrg();
      const scheme = await createActiveScheme(accessToken);
      const { lineId } = await createBudgetWithLine(accessToken, scheme.property.id, scheme.administrationFundId, scheme.expense.id, 1000);
      const workOrder = await createWorkOrder(accessToken, scheme.property.id);
      // A legacy commitment as the pre-remediation M2 manual endpoint would
      // have created it (origin MANUAL), on a maintenance-linked work order.
      const { commitmentId } = await testPrisma.$transaction((tx) =>
        new PurchaseCommitmentService(testPrisma).createCommitmentWithinTransaction(
          tx,
          organisationId,
          { userId, organisationId, orgRole: 'OWNER' },
          { workOrderId: workOrder.id, financialBudgetLineId: lineId, amount: '400.00' },
        ),
      );

      const view = await getCommitment(accessToken, commitmentId);
      expect(view.body.origin).toBe('MANUAL');
      expect(view.body.lifecycleManaged).toBe(true);

      const adjust = await adjustCommitment(accessToken, commitmentId, { deltaAmount: '50.00', reason: 'More scope' });
      expect(adjust.status).toBe(409);
      expect(adjust.body.error.message).toMatch(/authorised work order variation/);

      const consume = await consumeCommitment(accessToken, commitmentId, { amount: '50.00' });
      expect(consume.status).toBe(409);
      expect(consume.body.error.message).toMatch(/supplier invoice matching \(M7\)/);

      const release = await releaseCommitment(accessToken, commitmentId, { amount: '50.00', reason: 'Unused' });
      expect(release.status).toBe(409);
      expect(release.body.error.message).toMatch(/cancellation obligation assessment/);

      const cancel = await cancelCommitment(accessToken, commitmentId, { reason: 'Abandoned' });
      expect(cancel.status).toBe(409);
      expect(cancel.body.error.message).toMatch(/cancellation obligation assessment/);

      const after = await getCommitment(accessToken, commitmentId);
      expect(after.body.status).toBe('OPEN');
      expect(after.body.committedAmount).toBe('400.00');
      expect(after.body.consumedAmount).toBe('0.00');
      expect(after.body.releasedAmount).toBe('0.00');
      expect((after.body.events as unknown[]).length).toBe(1);
    });

    it('treats origin = WORK_ORDER_ISSUANCE as lifecycle-managed even without a maintenance link', async () => {
      const { accessToken, organisationId, userId } = await registerAuOrg();
      const scheme = await createActiveScheme(accessToken);
      const { lineId } = await createBudgetWithLine(accessToken, scheme.property.id, scheme.administrationFundId, scheme.expense.id, 1000);
      const workOrder = await createGenericWorkOrder(scheme.property.id);
      const { commitmentId } = await testPrisma.$transaction((tx) =>
        new PurchaseCommitmentService(testPrisma).createCommitmentWithinTransaction(
          tx,
          organisationId,
          { userId, organisationId, orgRole: 'OWNER' },
          { workOrderId: workOrder.id, financialBudgetLineId: lineId, amount: '400.00' },
          { origin: 'WORK_ORDER_ISSUANCE', source: { sourceType: 'WORK_ORDER_ISSUANCE', sourceId: workOrder.id } },
        ),
      );
      const view = await getCommitment(accessToken, commitmentId);
      expect(view.body.origin).toBe('WORK_ORDER_ISSUANCE');
      expect(view.body.lifecycleManaged).toBe(true);
      expect(view.body.events[0].sourceType).toBe('WORK_ORDER_ISSUANCE');

      const release = await releaseCommitment(accessToken, commitmentId, { amount: '50.00', reason: 'Unused' });
      expect(release.status).toBe(409);
    });

    it('keeps the manual endpoints for a non-maintenance work order (MANUAL origin, not lifecycle-managed)', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createActiveScheme(accessToken);
      const { lineId } = await createBudgetWithLine(accessToken, scheme.property.id, scheme.administrationFundId, scheme.expense.id, 1000);
      const workOrder = await createGenericWorkOrder(scheme.property.id);
      const res = await createCommitment(accessToken, { workOrderId: workOrder.id, financialBudgetLineId: lineId, amount: '400.00' });
      expect(res.status).toBe(201);
      expect(res.body.origin).toBe('MANUAL');
      expect(res.body.lifecycleManaged).toBe(false);
      expect(res.body.events[0].sourceType).toBe('MANUAL');
    });

    it('lists legacy MANUAL commitments on maintenance-linked work orders read-only, excluding non-maintenance and issuance-origin ones', async () => {
      const { accessToken, organisationId, userId } = await registerAuOrg();
      const scheme = await createActiveScheme(accessToken);
      const { lineId } = await createBudgetWithLine(accessToken, scheme.property.id, scheme.administrationFundId, scheme.expense.id, 5000);
      const service = new PurchaseCommitmentService(testPrisma);
      const auth = { userId, organisationId, orgRole: 'OWNER' as const };
      const legacyWorkOrder = await createWorkOrder(accessToken, scheme.property.id);
      const issuedWorkOrder = await createWorkOrder(accessToken, scheme.property.id);
      const genericWorkOrder = await createGenericWorkOrder(scheme.property.id);
      const legacy = await testPrisma.$transaction((tx) =>
        service.createCommitmentWithinTransaction(tx, organisationId, auth, { workOrderId: legacyWorkOrder.id, financialBudgetLineId: lineId, amount: '100.00' }),
      );
      await testPrisma.$transaction((tx) =>
        service.createCommitmentWithinTransaction(
          tx,
          organisationId,
          auth,
          { workOrderId: issuedWorkOrder.id, financialBudgetLineId: lineId, amount: '100.00' },
          { origin: 'WORK_ORDER_ISSUANCE', source: { sourceType: 'WORK_ORDER_ISSUANCE', sourceId: issuedWorkOrder.id } },
        ),
      );
      await createCommitment(accessToken, { workOrderId: genericWorkOrder.id, financialBudgetLineId: lineId, amount: '100.00' });

      const eventsBefore = await testPrisma.purchaseCommitmentEvent.count();
      const rows = await service.listLegacyManualCommitments(organisationId);
      expect(rows.map((r) => r.id)).toEqual([legacy.commitmentId]);
      expect(rows[0].reconciliationPath).toBe('RECONCILE_AT_ISSUANCE');
      expect(await testPrisma.purchaseCommitmentEvent.count()).toBe(eventsBefore);
    });
  });
});
