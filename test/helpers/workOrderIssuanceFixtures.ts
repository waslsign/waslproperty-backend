import request from 'supertest';
import type { Express } from 'express';
import { expect } from 'vitest';
import { authHeader, createPlainUser, registerTestUser, residentAccessToken } from './auth.js';
import { testPrisma } from './db.js';
import { signAccessToken } from '../../src/lib/tokens.js';

/**
 * M6 final remediation (phase B) — the scheme/budget/READY-work-order setup
 * shared by the document-reliability and permission-matrix test files (same
 * shape as work-order-issuance-governance.test.ts's own fixtures).
 */
export function issuanceFixtures(app: Express) {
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
    const t = authHeader(accessToken);
    expect((await request(app).post(`/api/v1/properties/${property.id}/strata/enable`).set(t).send({ strataPlanNumber: 'SP90001' })).status).toBe(200);
    const setLotsRes = await request(app)
      .put(`/api/v1/properties/${property.id}/strata/lots`)
      .set(t)
      .send({ lots: [{ kind: 'new', name: 'Lot 1', code: 'L1', unitsOfEntitlement: 100 }] });
    expect(setLotsRes.status).toBe(200);
    expect((await request(app).post(`/api/v1/properties/${property.id}/strata/complete`).set(t)).status).toBe(200);
    expect(
      (
        await request(app)
          .post(`/api/v1/properties/${property.id}/financials`)
          .set(t)
          .send({ financialYearStartDate: '2026-07-01', financialYearEndDate: '2027-06-30', cutoverDate: '2026-10-01' })
      ).status,
    ).toBe(200);
    await request(app).post(`/api/v1/properties/${property.id}/financials/funds`).set(t).send({ fundType: 'ADMINISTRATION' });
    const fundRes = await request(app).post(`/api/v1/properties/${property.id}/financials/funds`).set(t).send({ fundType: 'CAPITAL_WORKS' });
    expect(fundRes.status).toBe(200);
    const administrationFundId = (fundRes.body.funds as Array<{ id: string; fundType: string }>).find((f) => f.fundType === 'ADMINISTRATION')!.id;
    const lots = setLotsRes.body.lots as Array<{ spaceId: string }>;
    expect(
      (
        await request(app)
          .put(`/api/v1/properties/${property.id}/financials/lot-positions`)
          .set(t)
          .send({ positions: [{ spaceId: lots[0]!.spaceId, amountOwing: 0, creditBalance: 0, asOfDate: '2026-10-01' }] })
      ).status,
    ).toBe(200);
    const expenseRes = await request(app)
      .post(`/api/v1/properties/${property.id}/financials/accounts`)
      .set(t)
      .send({ code: '500000', name: 'Repairs & Maintenance', classification: 'EXPENSE' });
    expect(expenseRes.status).toBe(201);
    expect(
      (await request(app).post(`/api/v1/properties/${property.id}/financials/periods`).set(t).send({ startDate: '2026-07-01', endDate: '2027-06-30' })).status,
    ).toBe(201);
    expect((await request(app).post(`/api/v1/properties/${property.id}/financials/activate`).set(t)).status).toBe(200);
    return { property, administrationFundId, expenseId: (expenseRes.body as { id: string }).id };
  }

  async function createBudgetWithLine(accessToken: string, propertyId: string, financialFundId: string, accountId: string, plannedAmount: number) {
    const t = authHeader(accessToken);
    const budgetRes = await request(app)
      .post(`/api/v1/properties/${propertyId}/financials/budgets`)
      .set(t)
      .send({ financialYearStartDate: '2026-07-01', financialYearEndDate: '2027-06-30' });
    expect(budgetRes.status).toBe(201);
    const budgetId = budgetRes.body.id as string;
    const lineRes = await request(app)
      .post(`/api/v1/properties/${propertyId}/financials/budgets/${budgetId}/lines`)
      .set(t)
      .send({ financialFundId, accountId, category: 'Repairs', plannedAmount });
    expect(lineRes.status).toBe(201);
    const lineId = (lineRes.body.lines as Array<{ id: string; accountId: string | null }>).find((l) => l.accountId === accountId)!.id;
    expect((await request(app).post(`/api/v1/properties/${propertyId}/financials/budgets/${budgetId}/approve`).set(t)).status).toBe(200);
    expect((await request(app).post(`/api/v1/properties/${propertyId}/financials/budgets/${budgetId}/activate`).set(t)).status).toBe(200);
    return { budgetId, lineId };
  }

  /** NONE for every amount; over-budget committee requirement off so the
   * plain RESTRICT override rule is reachable. */
  async function configurePolicy(accessToken: string) {
    const res = await request(app)
      .put('/api/v1/organisations/me/approval-policy')
      .set(authHeader(accessToken))
      .send({ currencyCode: 'AUD', enabled: true, rules: [{ maxAmount: null, workflowMode: 'NONE', overBudgetRequiresCommittee: false }] });
    expect(res.status).toBe(200);
  }

  async function buildReadyWorkOrder(accessToken: string, propertyId: string, amount: number, allocation?: Record<string, unknown>) {
    const t = authHeader(accessToken);
    const requestRes = await request(app)
      .post('/api/v1/maintenance-requests')
      .set(t)
      .send({ propertyId, title: 'Fix the lift', description: 'Lift is stuck on level 3', category: 'STRUCTURAL', priority: 'HIGH' });
    expect(requestRes.status).toBe(201);
    if (allocation) {
      const allocationRes = await request(app).patch(`/api/v1/maintenance-requests/${requestRes.body.id}/financial-allocation`).set(t).send(allocation);
      expect(allocationRes.status).toBe(200);
    }
    const contractorRes = await request(app)
      .post('/api/v1/contractors')
      .set(t)
      .send({ name: 'Acme Lift Co', email: `ops-${Math.random().toString(36).slice(2, 10)}@acmelift.example`, tradeTypes: ['STRUCTURAL'] });
    expect(contractorRes.status).toBe(201);
    const woRes = await request(app)
      .post('/api/v1/work-orders')
      .set(t)
      .send({ maintenanceRequestId: requestRes.body.id, title: 'Lift repair', description: 'Engage a lift technician', priority: 'HIGH' });
    expect(woRes.status).toBe(201);
    const workOrderId = woRes.body.id as string;
    expect((await request(app).patch(`/api/v1/work-orders/${workOrderId}/contractor`).set(t).send({ contractorId: contractorRes.body.id })).status).toBe(200);
    const costRes = await request(app).patch(`/api/v1/work-orders/${workOrderId}/cost`).set(t).send({ estimatedCost: amount });
    expect(costRes.status).toBe(200);
    const quoteId = costRes.body.quotes[0].id as string;
    expect((await request(app).patch(`/api/v1/quotes/${quoteId}/submit`).set(t).send({})).status).toBe(200);
    const modeRes = await request(app).patch(`/api/v1/quotes/${quoteId}/workflow-mode`).set(t).send({ workflowMode: 'NONE' });
    expect(modeRes.status, JSON.stringify(modeRes.body)).toBe(200);
    const readyRes = await request(app).patch(`/api/v1/work-orders/${workOrderId}/status`).set(t).send({ status: 'READY' });
    expect(readyRes.status, JSON.stringify(readyRes.body)).toBe(200);
    return { workOrderId, quoteId, maintenanceRequestId: requestRes.body.id as string, contractorId: contractorRes.body.id as string };
  }

  /** Scheme + budget line + NONE policy + one READY work order with a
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

  /** A property-role persona (PropertyRole — PROPERTY_MANAGER, FACILITY_MANAGER,
   * COMMITTEE_MEMBER, OWNER = lot owner, RESIDENT, …) on one property. */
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

  /** An organisation ADMIN (OrgRole.ADMIN) — a real OrganisationMembership row. */
  async function orgAdminToken(organisationId: string) {
    const user = await createPlainUser();
    await testPrisma.organisationMembership.create({ data: { organisationId, userId: user.userId, role: 'ADMIN' } });
    return signAccessToken({ sub: user.userId, sessionType: 'CUSTOMER', organisationId, orgRole: 'ADMIN' });
  }

  async function issue(token: string, workOrderId: string, body: Record<string, unknown> = { siteDetailsConfirmed: true }) {
    return request(app).post(`/api/v1/work-orders/${workOrderId}/issuance`).set(authHeader(token)).send(body);
  }

  async function createVariation(token: string, workOrderId: string, amountDelta: number) {
    const created = await request(app)
      .post(`/api/v1/work-order-variations/work-order/${workOrderId}`)
      .set(authHeader(token))
      .send({ description: `Additional scope ${amountDelta}`, amountDelta });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    return created.body.id as string;
  }

  return {
    registerAuOrg,
    createProperty,
    createActiveScheme,
    createBudgetWithLine,
    configurePolicy,
    buildReadyWorkOrder,
    standardSetup,
    roleToken,
    orgAdminToken,
    issue,
    createVariation,
  };
}

export { extractPdfText } from './pdfText.js';
