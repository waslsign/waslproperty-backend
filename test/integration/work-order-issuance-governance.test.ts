import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * M6 final remediation — governance (design doc §20.1, §20.2, §20.5, §20.6,
 * §20.7). Same scheme/budget/quote setup as work-order-issuance.test.ts
 * (duplicated per this codebase's per-file self-containment convention),
 * parameterised so each test can vary the allocation, the budget and the
 * approval policy. Storage and email are mocked; nothing leaves the process.
 */

const { putObjectBytesMock } = vi.hoisted(() => ({
  putObjectBytesMock: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/lib/s3.js', () => ({
  putObjectBytes: putObjectBytesMock,
  deleteObjectBestEffort: vi.fn().mockResolvedValue(true),
  presignGet: vi.fn(async (key: string) => `https://s3.example.com/${key}?download=1`),
  presignPut: vi.fn(async (key: string) => `https://s3.example.com/${key}?upload=1`),
}));

import { createApp } from '../../src/app.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import { authHeader, createPlainUser, registerTestUser, residentAccessToken } from '../helpers/auth.js';
import { PurchaseCommitmentService } from '../../src/modules/financials/purchase-commitment.service.js';

const app = createApp();

const CONFIRMED = { siteDetailsConfirmed: true };
const ZERO_ASSESSMENT = {
  workPerformedAmount: '0',
  cancellationChargesAmount: '0',
  materialsAmount: '0',
  otherObligationsAmount: '0',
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
    .send({
      name: 'Darling Harbour Towers',
      code: `DARLING-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      addressLine1: '88 Harbour Street',
      city: 'Sydney',
      state: 'NSW',
      country: 'Australia',
      propertyType: 'RESIDENTIAL',
    });
  expect(res.status).toBe(201);
  return res.body as { id: string };
}

async function createActiveScheme(accessToken: string) {
  const property = await createProperty(accessToken);
  expect((await request(app).post(`/api/v1/properties/${property.id}/strata/enable`).set(authHeader(accessToken)).send({ strataPlanNumber: 'SP90001' })).status).toBe(200);
  const setLotsRes = await request(app)
    .put(`/api/v1/properties/${property.id}/strata/lots`)
    .set(authHeader(accessToken))
    .send({ lots: [{ kind: 'new', name: 'Lot 1', code: 'L1', unitsOfEntitlement: 100 }] });
  expect(setLotsRes.status).toBe(200);
  expect((await request(app).post(`/api/v1/properties/${property.id}/strata/complete`).set(authHeader(accessToken))).status).toBe(200);
  expect(
    (
      await request(app)
        .post(`/api/v1/properties/${property.id}/financials`)
        .set(authHeader(accessToken))
        .send({ financialYearStartDate: '2026-07-01', financialYearEndDate: '2027-06-30', cutoverDate: '2026-10-01' })
    ).status,
  ).toBe(200);
  await request(app).post(`/api/v1/properties/${property.id}/financials/funds`).set(authHeader(accessToken)).send({ fundType: 'ADMINISTRATION' });
  const fundRes = await request(app)
    .post(`/api/v1/properties/${property.id}/financials/funds`)
    .set(authHeader(accessToken))
    .send({ fundType: 'CAPITAL_WORKS' });
  expect(fundRes.status).toBe(200);
  const administrationFundId = (fundRes.body.funds as Array<{ id: string; fundType: string }>).find(
    (f) => f.fundType === 'ADMINISTRATION',
  )!.id;
  const lots = setLotsRes.body.lots as Array<{ spaceId: string }>;
  expect(
    (
      await request(app)
        .put(`/api/v1/properties/${property.id}/financials/lot-positions`)
        .set(authHeader(accessToken))
        .send({ positions: [{ spaceId: lots[0]!.spaceId, amountOwing: 0, creditBalance: 0, asOfDate: '2026-10-01' }] })
    ).status,
  ).toBe(200);
  const expenseRes = await request(app)
    .post(`/api/v1/properties/${property.id}/financials/accounts`)
    .set(authHeader(accessToken))
    .send({ code: '500000', name: 'Repairs & Maintenance', classification: 'EXPENSE' });
  expect(expenseRes.status).toBe(201);
  expect(
    (
      await request(app)
        .post(`/api/v1/properties/${property.id}/financials/periods`)
        .set(authHeader(accessToken))
        .send({ startDate: '2026-07-01', endDate: '2027-06-30' })
    ).status,
  ).toBe(201);
  expect((await request(app).post(`/api/v1/properties/${property.id}/financials/activate`).set(authHeader(accessToken))).status).toBe(200);
  return { property, administrationFundId, expenseId: (expenseRes.body as { id: string }).id };
}

async function createBudgetWithLine(accessToken: string, propertyId: string, financialFundId: string, accountId: string, plannedAmount: number) {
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
  const lineId = (lineRes.body.lines as Array<{ id: string; accountId: string | null }>).find((l) => l.accountId === accountId)!.id;
  expect((await request(app).post(`/api/v1/properties/${propertyId}/financials/budgets/${budgetId}/approve`).set(authHeader(accessToken))).status).toBe(200);
  expect((await request(app).post(`/api/v1/properties/${propertyId}/financials/budgets/${budgetId}/activate`).set(authHeader(accessToken))).status).toBe(200);
  return { budgetId, lineId };
}

/** overBudgetRequiresCommittee defaults to TRUE in the policy schema; the
 * default here turns it off so a test can reach the plain override rule —
 * the scheme-policy test turns it back on explicitly. */
async function configurePolicy(
  accessToken: string,
  rules: Array<Record<string, unknown>> = [{ maxAmount: null, workflowMode: 'NONE', overBudgetRequiresCommittee: false }],
) {
  const res = await request(app)
    .put('/api/v1/organisations/me/approval-policy')
    .set(authHeader(accessToken))
    .send({ currencyCode: 'AUD', enabled: true, rules });
  expect(res.status).toBe(200);
}

/** A READY work order with an approved (NONE) governing quote. `allocation`
 * is sent to the M2 allocation endpoint as-is (omit to leave unallocated). */
async function buildReadyWorkOrder(
  accessToken: string,
  propertyId: string,
  amount: number,
  allocation?: Record<string, unknown>,
) {
  const requestRes = await request(app)
    .post('/api/v1/maintenance-requests')
    .set(authHeader(accessToken))
    .send({ propertyId, title: 'Fix the lift', description: 'Lift is stuck on level 3', category: 'STRUCTURAL', priority: 'HIGH' });
  expect(requestRes.status).toBe(201);
  if (allocation) {
    const allocationRes = await request(app)
      .patch(`/api/v1/maintenance-requests/${requestRes.body.id}/financial-allocation`)
      .set(authHeader(accessToken))
      .send(allocation);
    expect(allocationRes.status).toBe(200);
  }
  const contractorRes = await request(app)
    .post('/api/v1/contractors')
    .set(authHeader(accessToken))
    .send({ name: 'Acme Lift Co', email: `ops-${Math.random().toString(36).slice(2, 10)}@acmelift.example`, tradeTypes: ['STRUCTURAL'] });
  expect(contractorRes.status).toBe(201);
  const woRes = await request(app)
    .post('/api/v1/work-orders')
    .set(authHeader(accessToken))
    .send({ maintenanceRequestId: requestRes.body.id, title: 'Lift repair', description: 'Engage a lift technician', priority: 'HIGH' });
  expect(woRes.status).toBe(201);
  const workOrderId = woRes.body.id as string;
  expect((await request(app).patch(`/api/v1/work-orders/${workOrderId}/contractor`).set(authHeader(accessToken)).send({ contractorId: contractorRes.body.id })).status).toBe(200);
  const costRes = await request(app).patch(`/api/v1/work-orders/${workOrderId}/cost`).set(authHeader(accessToken)).send({ estimatedCost: amount });
  expect(costRes.status).toBe(200);
  const quoteId = costRes.body.quotes[0].id as string;
  expect((await request(app).patch(`/api/v1/quotes/${quoteId}/submit`).set(authHeader(accessToken)).send({})).status).toBe(200);
  const modeRes = await request(app).patch(`/api/v1/quotes/${quoteId}/workflow-mode`).set(authHeader(accessToken)).send({ workflowMode: 'NONE' });
  expect(modeRes.status, JSON.stringify(modeRes.body)).toBe(200);
  const readyRes = await request(app).patch(`/api/v1/work-orders/${workOrderId}/status`).set(authHeader(accessToken)).send({ status: 'READY' });
  expect(readyRes.status, JSON.stringify(readyRes.body)).toBe(200);
  return { workOrderId, quoteId, maintenanceRequestId: requestRes.body.id as string };
}

/** Scheme + 50,000 budget line + policy + a READY 8,000 work order with a
 * complete allocation. */
async function standardSetup(plannedAmount = 50000, amount = 8000) {
  const session = await registerAuOrg();
  const scheme = await createActiveScheme(session.accessToken);
  const { lineId, budgetId } = await createBudgetWithLine(session.accessToken, scheme.property.id, scheme.administrationFundId, scheme.expenseId, plannedAmount);
  await configurePolicy(session.accessToken);
  const allocation = { financialFundId: scheme.administrationFundId, financialBudgetLineId: lineId, expenseAccountId: scheme.expenseId };
  const wo = await buildReadyWorkOrder(session.accessToken, scheme.property.id, amount, allocation);
  return { ...session, ...scheme, lineId, budgetId, allocation, ...wo };
}

async function roleToken(ownerToken: string, organisationId: string, propertyId: string, role: string) {
  const user = await createPlainUser();
  const res = await request(app)
    .post(`/api/v1/properties/${propertyId}/memberships`)
    .set(authHeader(ownerToken))
    .send({ email: user.email, firstName: 'Test', lastName: role, role });
  expect(res.status).toBeLessThan(300);
  const contact = await testPrisma.propertyContact.findFirstOrThrow({ where: { organisationId, email: user.email } });
  return residentAccessToken(user.userId, organisationId, contact.id);
}

async function issue(token: string, workOrderId: string, body: Record<string, unknown> = CONFIRMED) {
  return request(app).post(`/api/v1/work-orders/${workOrderId}/issuance`).set(authHeader(token)).send(body);
}

async function cancel(token: string, workOrderId: string, body: Record<string, unknown>) {
  return request(app).post(`/api/v1/work-orders/${workOrderId}/cancel`).set(authHeader(token)).send(body);
}

async function commitmentFor(workOrderId: string) {
  return testPrisma.purchaseCommitment.findUnique({ where: { workOrderId }, include: { events: { orderBy: { createdAt: 'asc' } } } });
}

/** Nothing about the issuance was written: still READY, no document, no commitment. */
async function expectNotIssued(workOrderId: string) {
  const wo = await testPrisma.workOrder.findUniqueOrThrow({ where: { id: workOrderId } });
  expect(wo.status).toBe('READY');
  expect(wo.issuedAt).toBeNull();
  expect(await testPrisma.workOrderIssuanceDocument.count({ where: { workOrderId } })).toBe(0);
  expect(await testPrisma.purchaseCommitment.count({ where: { workOrderId } })).toBe(0);
}

describe('M6 final remediation — issuance governance', () => {
  beforeEach(async () => {
    await resetDb();
    vi.clearAllMocks();
  });

  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  describe('§20.1 issuance authority (organisation OWNER vs lot owner / committee / resident / facility manager)', () => {
    it('denies committee members, lot owners, residents and facility managers every issuance action on the real routes, while a property manager is allowed', async () => {
      const ctx = await standardSetup();
      const committee = await roleToken(ctx.accessToken, ctx.organisationId, ctx.property.id, 'COMMITTEE_MEMBER');
      const lotOwner = await roleToken(ctx.accessToken, ctx.organisationId, ctx.property.id, 'OWNER');
      const resident = await roleToken(ctx.accessToken, ctx.organisationId, ctx.property.id, 'RESIDENT');
      const facilityManager = await roleToken(ctx.accessToken, ctx.organisationId, ctx.property.id, 'FACILITY_MANAGER');
      const propertyManager = await roleToken(ctx.accessToken, ctx.organisationId, ctx.property.id, 'PROPERTY_MANAGER');

      for (const token of [committee, lotOwner, resident, facilityManager]) {
        expect((await request(app).get(`/api/v1/work-orders/${ctx.workOrderId}/issuance/preview`).set(authHeader(token))).status).toBe(403);
        expect((await issue(token, ctx.workOrderId)).status).toBe(403);
      }
      await expectNotIssued(ctx.workOrderId);

      expect((await request(app).get(`/api/v1/work-orders/${ctx.workOrderId}/issuance/preview`).set(authHeader(propertyManager))).status).toBe(200);
      // The organisation OWNER (OrgRole) issues.
      expect((await issue(ctx.accessToken, ctx.workOrderId)).status).toBe(200);

      for (const token of [committee, lotOwner, resident, facilityManager]) {
        expect((await request(app).post(`/api/v1/work-orders/${ctx.workOrderId}/issuance/resend`).set(authHeader(token))).status).toBe(403);
        expect(
          (await request(app).post(`/api/v1/work-orders/${ctx.workOrderId}/issuance/acknowledgement`).set(authHeader(token)).send({ method: 'Phone call' })).status,
        ).toBe(403);
        // Cancel (and therefore any commitment release) of an ISSUED work
        // order: committee/lot owner/resident fail the route's
        // work_orders.manage; the facility manager holds work_orders.manage
        // but not work_orders.issue, which cancelling an issued work order
        // now also requires.
        expect((await cancel(token, ctx.workOrderId, { reason: 'Not needed', obligationAssessment: ZERO_ASSESSMENT })).status).toBe(403);
      }
      const after = await testPrisma.workOrder.findUniqueOrThrow({ where: { id: ctx.workOrderId } });
      expect(after.status).toBe('ISSUED');
      expect(after.acknowledgedAt).toBeNull();
      expect((await commitmentFor(ctx.workOrderId))!.releasedAmount.toFixed(2)).toBe('0.00');
    });

    it('still lets a facility manager cancel a work order that is neither issued nor committed (work_orders.manage only)', async () => {
      const session = await registerAuOrg();
      const property = await createProperty(session.accessToken);
      const mr = await request(app)
        .post('/api/v1/maintenance-requests')
        .set(authHeader(session.accessToken))
        .send({ propertyId: property.id, title: 'Leak', description: 'Leak', category: 'PLUMBING', priority: 'LOW' });
      const wo = await request(app)
        .post('/api/v1/work-orders')
        .set(authHeader(session.accessToken))
        .send({ maintenanceRequestId: mr.body.id, title: 'Leak', description: 'Leak', priority: 'LOW' });
      const facilityManager = await roleToken(session.accessToken, session.organisationId, property.id, 'FACILITY_MANAGER');
      const res = await cancel(facilityManager, wo.body.id, { reason: 'Raised in error' });
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('CANCELLED');
    });
  });

  describe('§20.1 site details prefill and confirmation', () => {
    it('suggests per-field sources (maintenance request, then property default, else none), never the reporter’s personal contact, and prints exactly the confirmed values', async () => {
      const ctx = await standardSetup();
      // The reporter's own contact details exist on the request but must never be suggested.
      await testPrisma.maintenanceRequest.update({
        where: { id: ctx.maintenanceRequestId },
        data: { reportedOnBehalfOfName: 'Resident Rita', reportedOnBehalfOfContact: '0400 000 000' },
      });

      const none = await request(app).get(`/api/v1/work-orders/${ctx.workOrderId}/issuance/preview`).set(authHeader(ctx.accessToken));
      expect(none.status).toBe(200);
      expect(none.body.siteDetails).toEqual({
        siteContactName: { value: null, source: 'NONE' },
        siteAccessInstructions: { value: null, source: 'NONE' },
        confirmationRequired: true,
      });

      const defaults = await request(app)
        .put(`/api/v1/properties/${ctx.property.id}/work-order-site-defaults`)
        .set(authHeader(ctx.accessToken))
        .send({ defaultSiteContactName: 'Building manager (Sam)', defaultSiteAccessInstructions: 'Sign in at reception.' });
      expect(defaults.status).toBe(200);
      const mrUpdate = await request(app)
        .patch(`/api/v1/maintenance-requests/${ctx.maintenanceRequestId}`)
        .set(authHeader(ctx.accessToken))
        .send({ siteAccessInstructions: 'Use the loading dock; lift motor room on level 12.' });
      expect(mrUpdate.status).toBe(200);

      const preview = await request(app).get(`/api/v1/work-orders/${ctx.workOrderId}/issuance/preview`).set(authHeader(ctx.accessToken));
      expect(preview.body.siteDetails.siteContactName).toEqual({ value: 'Building manager (Sam)', source: 'PROPERTY_DEFAULT' });
      expect(preview.body.siteDetails.siteAccessInstructions).toEqual({
        value: 'Use the loading dock; lift motor room on level 12.',
        source: 'MAINTENANCE_REQUEST',
      });
      expect(preview.body.document.siteContactName).toBe('Building manager (Sam)');
      expect(JSON.stringify(preview.body)).not.toContain('0400 000 000');
      expect(JSON.stringify(preview.body)).not.toContain('Resident Rita');

      // Confirmation is mandatory.
      expect((await issue(ctx.accessToken, ctx.workOrderId, {})).status).toBe(422);
      expect((await issue(ctx.accessToken, ctx.workOrderId, { siteDetailsConfirmed: false })).status).toBe(422);
      await expectNotIssued(ctx.workOrderId);

      // The document prints exactly what was confirmed — a value the
      // manager cleared (no siteAccessInstructions sent) is not re-filled.
      const issued = await issue(ctx.accessToken, ctx.workOrderId, { siteDetailsConfirmed: true, siteContactName: 'Sam on 02 9000 0000' });
      expect(issued.status).toBe(200);
      const doc = await testPrisma.workOrderIssuanceDocument.findFirstOrThrow({ where: { workOrderId: ctx.workOrderId } });
      const snapshot = doc.snapshot as { siteContactName: string | null; siteAccessInstructions: string | null };
      expect(snapshot.siteContactName).toBe('Sam on 02 9000 0000');
      expect(snapshot.siteAccessInstructions).toBeNull();
    });

    it('hides the site defaults and request site fields from lot owners and committee members', async () => {
      const ctx = await standardSetup();
      await request(app)
        .put(`/api/v1/properties/${ctx.property.id}/work-order-site-defaults`)
        .set(authHeader(ctx.accessToken))
        .send({ defaultSiteContactName: 'Caretaker', defaultSiteAccessInstructions: 'Gate on Smith St' });
      await request(app)
        .patch(`/api/v1/maintenance-requests/${ctx.maintenanceRequestId}`)
        .set(authHeader(ctx.accessToken))
        .send({ siteContactName: 'Caretaker Bob', siteAccessInstructions: 'Back gate' });
      const lotOwner = await roleToken(ctx.accessToken, ctx.organisationId, ctx.property.id, 'OWNER');
      const committee = await roleToken(ctx.accessToken, ctx.organisationId, ctx.property.id, 'COMMITTEE_MEMBER');

      expect((await request(app).get(`/api/v1/properties/${ctx.property.id}/work-order-site-defaults`).set(authHeader(lotOwner))).status).toBe(403);
      expect((await request(app).get(`/api/v1/properties/${ctx.property.id}/work-order-site-defaults`).set(authHeader(committee))).status).toBe(403);
      for (const token of [lotOwner, committee, ctx.accessToken]) {
        const property = await request(app).get(`/api/v1/properties/${ctx.property.id}`).set(authHeader(token));
        expect(property.status).toBe(200);
        expect(property.body).not.toHaveProperty('defaultSiteAccessInstructions');
        expect(property.body).not.toHaveProperty('defaultSiteContactName');
      }

      const asLotOwner = await request(app).get(`/api/v1/maintenance-requests/${ctx.maintenanceRequestId}`).set(authHeader(lotOwner));
      expect(asLotOwner.status).toBe(200);
      expect(asLotOwner.body.siteAccessInstructions).toBeNull();
      expect(asLotOwner.body.siteContactName).toBeNull();
      // Committee members hold work_orders.view (they see the work order itself).
      const asCommittee = await request(app).get(`/api/v1/maintenance-requests/${ctx.maintenanceRequestId}`).set(authHeader(committee));
      expect(asCommittee.body.siteAccessInstructions).toBe('Back gate');
      const asOwner = await request(app).get(`/api/v1/maintenance-requests/${ctx.maintenanceRequestId}`).set(authHeader(ctx.accessToken));
      expect(asOwner.body.siteContactName).toBe('Caretaker Bob');
    });
  });

  describe('§20.5 financial allocation enforcement', () => {
    it('lists every missing allocation item in the preview (200) and refuses issuance with 422 — nothing written, no PDF uploaded', async () => {
      const session = await registerAuOrg();
      const scheme = await createActiveScheme(session.accessToken);
      await createBudgetWithLine(session.accessToken, scheme.property.id, scheme.administrationFundId, scheme.expenseId, 50000);
      await configurePolicy(session.accessToken);
      // Fund only: no expense account, no budget line although an approved budget covers today.
      const { workOrderId } = await buildReadyWorkOrder(session.accessToken, scheme.property.id, 8000, {
        financialFundId: scheme.administrationFundId,
      });
      // Currency mismatch and a closed accounting period.
      await testPrisma.workOrder.update({ where: { id: workOrderId }, data: { currencyCode: 'NZD' } });
      await testPrisma.accountingPeriod.updateMany({ where: { propertyId: scheme.property.id }, data: { status: 'CLOSED' } });

      const preview = await request(app).get(`/api/v1/work-orders/${workOrderId}/issuance/preview`).set(authHeader(session.accessToken));
      expect(preview.status).toBe(200);
      expect(preview.body.financialAllocation.financiallyManaged).toBe(true);
      expect(preview.body.financialAllocation.applicable).toBe(true);
      expect(preview.body.financialAllocation.complete).toBe(false);
      expect(preview.body.financialAllocation.budgetLineRequired).toBe(true);
      const codes = (preview.body.financialAllocation.missing as Array<{ code: string }>).map((m) => m.code);
      expect(codes).toEqual(['EXPENSE_ACCOUNT', 'BUDGET_LINE', 'CURRENCY', 'ACCOUNTING_PERIOD']);

      const res = await issue(session.accessToken, workOrderId, { ...CONFIRMED, overrideReason: 'Trying to force it' });
      expect(res.status).toBe(422);
      expect((res.body.error.details.missing as Array<{ code: string }>).map((m) => m.code)).toEqual(codes);
      expect(putObjectBytesMock).not.toHaveBeenCalled();
      await expectNotIssued(workOrderId);
    });

    it('refuses a financially managed work order with no allocation at all, listing the fund too', async () => {
      const session = await registerAuOrg();
      const scheme = await createActiveScheme(session.accessToken);
      await configurePolicy(session.accessToken);
      const { workOrderId } = await buildReadyWorkOrder(session.accessToken, scheme.property.id, 8000);
      const res = await issue(session.accessToken, workOrderId);
      expect(res.status).toBe(422);
      // No approved budget exists, so a budget line is not required.
      expect((res.body.error.details.missing as Array<{ code: string }>).map((m) => m.code)).toEqual(['FUND', 'EXPENSE_ACCOUNT']);
      await expectNotIssued(workOrderId);
    });

    it('keeps M2’s no-approved-budget allocation (fund + account + period, no line): the commitment is created through the override rule', async () => {
      const session = await registerAuOrg();
      const scheme = await createActiveScheme(session.accessToken);
      await configurePolicy(session.accessToken);
      const { workOrderId } = await buildReadyWorkOrder(session.accessToken, scheme.property.id, 8000, {
        financialFundId: scheme.administrationFundId,
        expenseAccountId: scheme.expenseId,
      });
      const preview = await request(app).get(`/api/v1/work-orders/${workOrderId}/issuance/preview`).set(authHeader(session.accessToken));
      expect(preview.body.financialAllocation).toMatchObject({ applicable: true, complete: true, budgetLineRequired: false, commitmentAction: 'CREATE' });

      // RESTRICT: no approved budget is treated like over-budget.
      expect((await issue(session.accessToken, workOrderId)).status).toBe(409);
      await expectNotIssued(workOrderId);
      const ok = await issue(session.accessToken, workOrderId, { ...CONFIRMED, overrideReason: 'Budget not yet adopted — committee instruction' });
      expect(ok.status).toBe(200);
      const commitment = await commitmentFor(workOrderId);
      expect(commitment!.financialBudgetLineId).toBeNull();
      expect(commitment!.committedAmount.toFixed(2)).toBe('8000.00');
    });

    it('creates exactly one issuance-origin commitment for a financially managed positive-cost job', async () => {
      const ctx = await standardSetup();
      const preview = await request(app).get(`/api/v1/work-orders/${ctx.workOrderId}/issuance/preview`).set(authHeader(ctx.accessToken));
      expect(preview.body.financialAllocation).toMatchObject({ applicable: true, complete: true, missing: [], commitmentAction: 'CREATE' });
      expect((await issue(ctx.accessToken, ctx.workOrderId)).status).toBe(200);
      const commitment = await commitmentFor(ctx.workOrderId);
      expect(commitment!.origin).toBe('WORK_ORDER_ISSUANCE');
      expect(commitment!.committedAmount.toFixed(2)).toBe('8000.00');
      expect(commitment!.events.map((e) => [e.eventType, e.sourceType, e.sourceId])).toEqual([
        ['CREATED', 'WORK_ORDER_ISSUANCE', ctx.workOrderId],
      ]);
    });

    it('issues a work order on a property without active financial management with no commitment (legitimate non-financial workflow)', async () => {
      const session = await registerAuOrg();
      const property = await createProperty(session.accessToken);
      await configurePolicy(session.accessToken);
      const { workOrderId } = await buildReadyWorkOrder(session.accessToken, property.id, 8000);
      const preview = await request(app).get(`/api/v1/work-orders/${workOrderId}/issuance/preview`).set(authHeader(session.accessToken));
      expect(preview.body.financialAllocation).toMatchObject({ financiallyManaged: false, applicable: false, complete: true, commitmentAction: 'NONE' });
      expect((await issue(session.accessToken, workOrderId)).status).toBe(200);
      expect(await testPrisma.purchaseCommitment.count({ where: { workOrderId } })).toBe(0);
    });
  });

  describe('§20.2 legacy reconciliation at issuance', () => {
    it('records a zero-delta legacy reconciliation explicitly, and refuses to issue against a legacy commitment that is no longer open', async () => {
      const ctx = await standardSetup();
      const service = new PurchaseCommitmentService(testPrisma);
      const auth = { userId: ctx.userId, organisationId: ctx.organisationId, orgRole: 'OWNER' as const };
      const legacy = await testPrisma.$transaction((tx) =>
        service.createCommitmentWithinTransaction(tx, ctx.organisationId, auth, { workOrderId: ctx.workOrderId, financialBudgetLineId: ctx.lineId, amount: '8000.00' }),
      );
      const preview = await request(app).get(`/api/v1/work-orders/${ctx.workOrderId}/issuance/preview`).set(authHeader(ctx.accessToken));
      expect(preview.body.financialAllocation.commitmentAction).toBe('RECONCILE_LEGACY');
      expect((await issue(ctx.accessToken, ctx.workOrderId)).status).toBe(200);
      const commitment = await commitmentFor(ctx.workOrderId);
      expect(commitment!.id).toBe(legacy.commitmentId);
      expect(commitment!.origin).toBe('MANUAL');
      expect(commitment!.events.map((e) => [e.eventType, e.sourceType, e.amount.toFixed(2)])).toEqual([
        ['CREATED', 'MANUAL', '8000.00'],
        ['ADJUSTED', 'LEGACY_RECONCILIATION', '0.00'],
      ]);

      // A second READY work order whose legacy commitment was cancelled.
      const second = await buildReadyWorkOrder(ctx.accessToken, ctx.property.id, 4000, ctx.allocation);
      const legacy2 = await testPrisma.$transaction((tx) =>
        service.createCommitmentWithinTransaction(tx, ctx.organisationId, auth, { workOrderId: second.workOrderId, financialBudgetLineId: ctx.lineId, amount: '4000.00' }),
      );
      await testPrisma.purchaseCommitment.update({ where: { id: legacy2.commitmentId }, data: { status: 'CANCELLED' } });
      const refused = await issue(ctx.accessToken, second.workOrderId);
      expect(refused.status).toBe(409);
      expect(refused.body.error.message).toMatch(/CANCELLED and cannot back the issuance/);
      const wo = await testPrisma.workOrder.findUniqueOrThrow({ where: { id: second.workOrderId } });
      expect(wo.status).toBe('READY');
    });
  });

  describe('§20.6 budget override authority', () => {
    it('refuses a property manager’s over-budget issuance even with a reason (403, nothing written); a financials.approve holder may override', async () => {
      const ctx = await standardSetup(50000, 8000);
      // Approved within budget; the budget then shrinks below the job.
      await testPrisma.financialBudgetLine.update({ where: { id: ctx.lineId }, data: { plannedAmount: 5000 } });
      const propertyManager = await roleToken(ctx.accessToken, ctx.organisationId, ctx.property.id, 'PROPERTY_MANAGER');

      const withoutReason = await issue(propertyManager, ctx.workOrderId);
      expect(withoutReason.status).toBe(409);
      const withReason = await issue(propertyManager, ctx.workOrderId, { ...CONFIRMED, overrideReason: 'Urgent safety repair' });
      expect(withReason.status).toBe(403);
      expect(withReason.body.error.message).toMatch(/financials\.approve/);
      await expectNotIssued(ctx.workOrderId);

      const byOwner = await issue(ctx.accessToken, ctx.workOrderId, { ...CONFIRMED, overrideReason: 'Urgent safety repair' });
      expect(byOwner.status).toBe(200);
      const commitment = await commitmentFor(ctx.workOrderId);
      expect(commitment!.events.map((e) => e.eventType)).toEqual(['CREATED', 'OVERRIDE_APPLIED']);
    });

    it('serialises two concurrent issuances on one budget line: each fits alone, together they exceed it — exactly one succeeds despite both previews passing', async () => {
      const ctx = await standardSetup(10000, 6000);
      const second = await buildReadyWorkOrder(ctx.accessToken, ctx.property.id, 6000, ctx.allocation);

      for (const id of [ctx.workOrderId, second.workOrderId]) {
        const preview = await request(app).get(`/api/v1/work-orders/${id}/issuance/preview`).set(authHeader(ctx.accessToken));
        expect(preview.status).toBe(200);
        expect(preview.body.financialAllocation.complete).toBe(true);
      }

      const [a, b] = await Promise.all([issue(ctx.accessToken, ctx.workOrderId), issue(ctx.accessToken, second.workOrderId)]);
      expect([a.status, b.status].sort()).toEqual([200, 409]);
      const loser = a.status === 409 ? a : b;
      expect(loser.body.error.message).toMatch(/exceed the available budget/);
      expect(await testPrisma.purchaseCommitment.count({ where: { financialBudgetLineId: ctx.lineId } })).toBe(1);
      expect(await testPrisma.workOrder.count({ where: { id: { in: [ctx.workOrderId, second.workOrderId] }, status: 'ISSUED' } })).toBe(1);
    });

    it('applies the scheme policy’s over-budget committee requirement at issuance: no override reason or capability bypasses it', async () => {
      const ctx = await standardSetup(50000, 8000);
      // The policy requires committee approval for over-budget spend. The
      // quote was approved while within budget; the budget then shrinks.
      await configurePolicy(ctx.accessToken, [{ maxAmount: null, workflowMode: 'NONE', overBudgetRequiresCommittee: true }]);
      await testPrisma.financialBudgetLine.update({ where: { id: ctx.lineId }, data: { plannedAmount: 5000 } });

      const res = await issue(ctx.accessToken, ctx.workOrderId, { ...CONFIRMED, overrideReason: 'Owner override' });
      expect(res.status).toBe(409);
      expect(res.body.error.message).toMatch(/requires committee approval for over-budget expenditure/);
      await expectNotIssued(ctx.workOrderId);
    });
  });

  describe('§20.7 cancellation obligation assessment', () => {
    it('releases the full unused commitment on an explicit all-zero ("no obligations") assessment and records it', async () => {
      const ctx = await standardSetup();
      expect((await issue(ctx.accessToken, ctx.workOrderId)).status).toBe(200);

      const res = await cancel(ctx.accessToken, ctx.workOrderId, {
        reason: 'Owner withdrew the job',
        obligationAssessment: { ...ZERO_ASSESSMENT, assessmentNotes: 'Contractor confirmed no work started', expectedReleaseAmount: '8000.00' },
      });
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('CANCELLED');

      const commitment = await commitmentFor(ctx.workOrderId);
      expect(commitment!.status).toBe('CLOSED');
      expect(commitment!.releasedAmount.toFixed(2)).toBe('8000.00');
      const assessment = await request(app).get(`/api/v1/work-orders/${ctx.workOrderId}/cancellation-assessment`).set(authHeader(ctx.accessToken));
      expect(assessment.status).toBe(200);
      expect(assessment.body).toMatchObject({
        outstandingBeforeAmount: '8000.00',
        retainedAmount: '0.00',
        releasedAmount: '8000.00',
        retainedForInvoiceMatching: false,
        assessmentNotes: 'Contractor confirmed no work started',
      });
      const released = commitment!.events.find((e) => e.eventType === 'RELEASED')!;
      expect(released.sourceType).toBe('WORK_ORDER_CANCELLATION');
      expect(released.sourceId).toBe(assessment.body.id);
      expect(released.amount.toFixed(2)).toBe('-8000.00');
    });

    it('retains assessed obligations on the still-open commitment (flagged for M7) and releases only the remainder', async () => {
      const ctx = await standardSetup();
      expect((await issue(ctx.accessToken, ctx.workOrderId)).status).toBe(200);

      const res = await cancel(ctx.accessToken, ctx.workOrderId, {
        reason: 'Scope abandoned after inspection',
        obligationAssessment: {
          workPerformedAmount: '1000.00',
          workPerformedNotes: 'Inspection and isolation completed',
          cancellationChargesAmount: '500',
          materialsAmount: '700.00',
          materialsNotes: 'Replacement relay ordered',
          otherObligationsAmount: '300.00',
          otherObligationsDescription: 'Crane booking fee',
        },
      });
      expect(res.status).toBe(200);
      const commitment = await commitmentFor(ctx.workOrderId);
      expect(commitment!.status).toBe('OPEN');
      expect(commitment!.releasedAmount.toFixed(2)).toBe('5500.00');
      expect(commitment!.committedAmount.minus(commitment!.consumedAmount).minus(commitment!.releasedAmount).toFixed(2)).toBe('2500.00');
      const row = await testPrisma.workOrderCancellationAssessment.findUniqueOrThrow({ where: { workOrderId: ctx.workOrderId } });
      expect(row.retainedAmount.toFixed(2)).toBe('2500.00');
      expect(row.releasedAmount.toFixed(2)).toBe('5500.00');
      expect(row.retainedForInvoiceMatching).toBe(true);
      expect(row.otherObligationsDescription).toBe('Crane booking fee');

      // The retained 2,500 keeps encumbering the budget line.
      const availability = await request(app)
        .get(`/api/v1/maintenance-requests/${ctx.maintenanceRequestId}/budget-availability`)
        .set(authHeader(ctx.accessToken));
      expect(availability.body.outstandingCommitments).toBe('2500.00');
      expect(availability.body.available).toBe('47500.00');
    });

    it('rejects a missing, over-sized, undescribed, stale or legacy-shaped assessment — nothing written', async () => {
      const ctx = await standardSetup();
      expect((await issue(ctx.accessToken, ctx.workOrderId)).status).toBe(200);

      const missing = await cancel(ctx.accessToken, ctx.workOrderId, { reason: 'x' });
      expect(missing.status).toBe(422);
      expect(missing.body.error.details).toEqual({ outstandingAmount: '8000.00', currencyCode: 'AUD' });

      const tooBig = await cancel(ctx.accessToken, ctx.workOrderId, {
        reason: 'x',
        obligationAssessment: { ...ZERO_ASSESSMENT, workPerformedAmount: '8000.01' },
      });
      expect(tooBig.status).toBe(422);

      const undescribed = await cancel(ctx.accessToken, ctx.workOrderId, {
        reason: 'x',
        obligationAssessment: { ...ZERO_ASSESSMENT, otherObligationsAmount: '10.00' },
      });
      expect(undescribed.status).toBe(422);

      const negative = await cancel(ctx.accessToken, ctx.workOrderId, {
        reason: 'x',
        obligationAssessment: { ...ZERO_ASSESSMENT, materialsAmount: '-5' },
      });
      expect(negative.status).toBe(422);

      const stale = await cancel(ctx.accessToken, ctx.workOrderId, {
        reason: 'x',
        obligationAssessment: { ...ZERO_ASSESSMENT, expectedReleaseAmount: '7000.00' },
      });
      expect(stale.status).toBe(409);

      const legacyField = await cancel(ctx.accessToken, ctx.workOrderId, { reason: 'x', releaseCommitmentAmount: 8000 });
      expect(legacyField.status).toBe(422);

      const wo = await testPrisma.workOrder.findUniqueOrThrow({ where: { id: ctx.workOrderId } });
      expect(wo.status).toBe('ISSUED');
      expect(await testPrisma.workOrderCancellationAssessment.count()).toBe(0);
      expect((await commitmentFor(ctx.workOrderId))!.releasedAmount.toFixed(2)).toBe('0.00');
    });

    it('requires only a reason without an outstanding commitment, and rejects an assessment there', async () => {
      const ctx = await standardSetup();
      const withAssessment = await cancel(ctx.accessToken, ctx.workOrderId, { reason: 'x', obligationAssessment: ZERO_ASSESSMENT });
      expect(withAssessment.status).toBe(422);
      const ok = await cancel(ctx.accessToken, ctx.workOrderId, { reason: 'Raised in error' });
      expect(ok.status).toBe(200);
      const assessment = await request(app).get(`/api/v1/work-orders/${ctx.workOrderId}/cancellation-assessment`).set(authHeader(ctx.accessToken));
      expect(assessment.status).toBe(200);
      expect(assessment.body).toBeNull();
    });

    it('routes a legacy manual commitment on a not-yet-issued work order through the assessment, and keeps the figures behind financials.view', async () => {
      const ctx = await standardSetup();
      const auth = { userId: ctx.userId, organisationId: ctx.organisationId, orgRole: 'OWNER' as const };
      await testPrisma.$transaction((tx) =>
        new PurchaseCommitmentService(testPrisma).createCommitmentWithinTransaction(tx, ctx.organisationId, auth, {
          workOrderId: ctx.workOrderId,
          financialBudgetLineId: ctx.lineId,
          amount: '3000.00',
        }),
      );
      const facilityManager = await roleToken(ctx.accessToken, ctx.organisationId, ctx.property.id, 'FACILITY_MANAGER');
      expect((await cancel(facilityManager, ctx.workOrderId, { reason: 'x', obligationAssessment: ZERO_ASSESSMENT })).status).toBe(403);
      expect((await cancel(ctx.accessToken, ctx.workOrderId, { reason: 'x' })).status).toBe(422);

      const res = await cancel(ctx.accessToken, ctx.workOrderId, {
        reason: 'Job no longer required',
        obligationAssessment: { ...ZERO_ASSESSMENT, cancellationChargesAmount: '250.00' },
      });
      expect(res.status).toBe(200);
      const commitment = await commitmentFor(ctx.workOrderId);
      expect(commitment!.releasedAmount.toFixed(2)).toBe('2750.00');
      expect(commitment!.status).toBe('OPEN');

      const committee = await roleToken(ctx.accessToken, ctx.organisationId, ctx.property.id, 'COMMITTEE_MEMBER');
      expect((await request(app).get(`/api/v1/work-orders/${ctx.workOrderId}/cancellation-assessment`).set(authHeader(committee))).status).toBe(403);
      expect((await request(app).get(`/api/v1/work-orders/${ctx.workOrderId}/cancellation-assessment`).set(authHeader(facilityManager))).status).toBe(403);
    });
  });
});
