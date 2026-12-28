import request from 'supertest';
import type { Express } from 'express';
import { expect } from 'vitest';
import { testPrisma } from './db.js';
import { authHeader, createPlainUser, registerTestUser, residentAccessToken } from './auth.js';

/**
 * M7 shared fixtures (B1, reusable by B2/B3). The same scheme / budget /
 * READY work order shape as work-order-issuance-governance.test.ts, plus the
 * accounts-payable posting profile (GST receivable, accounts payable, fund
 * cash) so supplier invoices can be approved and paid on the same scheme.
 * Callers must mock storage (`../../src/lib/s3.js`) in their own test file
 * before importing the app. Nothing here sends email or touches S3.
 */

export const CONFIRMED = { siteDetailsConfirmed: true };
export const ZERO_ASSESSMENT = {
  workPerformedAmount: '0',
  cancellationChargesAmount: '0',
  materialsAmount: '0',
  otherObligationsAmount: '0',
};

export function ap(propertyId: string) {
  return `/api/v1/properties/${propertyId}/financials/accounts-payable`;
}

export async function registerAuOrg(app: Express) {
  const session = await registerTestUser(app, {});
  const res = await request(app).patch('/api/v1/organisations/me').set(authHeader(session.accessToken)).send({ countryCode: 'AU' });
  expect(res.status).toBe(200);
  return session;
}

async function ok(res: request.Response, status: number) {
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return res;
}

/** An ACTIVE single-lot strata scheme with ADMINISTRATION + CAPITAL_WORKS
 * funds, a FY 2026-07-01..2027-06-30 period, an EXPENSE account and the AP
 * posting profile. */
export async function createActiveScheme(app: Express, accessToken: string) {
  const auth = authHeader(accessToken);
  const property = (
    await ok(
      await request(app)
        .post('/api/v1/properties')
        .set(auth)
        .send({
          name: 'Darling Harbour Towers',
          code: `DARLING-${Date.now()}-${Math.random().toString(36).slice(2)}`,
          addressLine1: '88 Harbour Street',
          city: 'Sydney',
          state: 'NSW',
          country: 'Australia',
          propertyType: 'RESIDENTIAL',
        }),
      201,
    )
  ).body as { id: string };
  const base = `/api/v1/properties/${property.id}`;
  await ok(await request(app).post(`${base}/strata/enable`).set(auth).send({ strataPlanNumber: 'SP90001' }), 200);
  const lots = (
    await ok(
      await request(app).put(`${base}/strata/lots`).set(auth).send({ lots: [{ kind: 'new', name: 'Lot 1', code: 'L1', unitsOfEntitlement: 100 }] }),
      200,
    )
  ).body.lots as Array<{ spaceId: string }>;
  await ok(await request(app).post(`${base}/strata/complete`).set(auth), 200);
  await ok(
    await request(app)
      .post(`${base}/financials`)
      .set(auth)
      .send({ financialYearStartDate: '2026-07-01', financialYearEndDate: '2027-06-30', cutoverDate: '2026-10-01' }),
    200,
  );
  await request(app).post(`${base}/financials/funds`).set(auth).send({ fundType: 'ADMINISTRATION' });
  const funds = (await ok(await request(app).post(`${base}/financials/funds`).set(auth).send({ fundType: 'CAPITAL_WORKS' }), 200)).body
    .funds as Array<{ id: string; fundType: string }>;
  const administrationFundId = funds.find((f) => f.fundType === 'ADMINISTRATION')!.id;
  await ok(
    await request(app)
      .put(`${base}/financials/lot-positions`)
      .set(auth)
      .send({ positions: [{ spaceId: lots[0]!.spaceId, amountOwing: 0, creditBalance: 0, asOfDate: '2026-10-01' }] }),
    200,
  );
  const account = async (code: string, name: string, classification: string) =>
    (await ok(await request(app).post(`${base}/financials/accounts`).set(auth).send({ code, name, classification }), 201)).body.id as string;
  const expenseId = await account('500000', 'Repairs & Maintenance', 'EXPENSE');
  const gstReceivableId = await account('140000', 'GST Receivable', 'ASSET');
  const accountsPayableId = await account('200000', 'Accounts Payable', 'LIABILITY');
  const openingEquityId = await account('390000', 'Opening Balance Equity', 'EQUITY');
  const cashId = await account('110000', 'Admin Bank Account', 'ASSET');
  for (const body of [
    { role: 'GST_RECEIVABLE', accountId: gstReceivableId },
    { role: 'ACCOUNTS_PAYABLE', accountId: accountsPayableId },
    { role: 'OPENING_BALANCE_EQUITY', accountId: openingEquityId },
    { role: 'FUND_CASH', financialFundId: administrationFundId, accountId: cashId },
  ]) {
    await ok(await request(app).put(`${base}/financials/posting-profile`).set(auth).send(body), 201);
  }
  await ok(await request(app).post(`${base}/financials/periods`).set(auth).send({ startDate: '2026-07-01', endDate: '2027-06-30' }), 201);
  await ok(await request(app).post(`${base}/financials/activate`).set(auth), 200);
  return { property, administrationFundId, expenseId, gstReceivableId, accountsPayableId, cashId };
}

export async function createBudgetWithLine(
  app: Express,
  accessToken: string,
  propertyId: string,
  financialFundId: string,
  accountId: string,
  plannedAmount: number,
) {
  const auth = authHeader(accessToken);
  const base = `/api/v1/properties/${propertyId}/financials/budgets`;
  const budgetId = (
    await ok(await request(app).post(base).set(auth).send({ financialYearStartDate: '2026-07-01', financialYearEndDate: '2027-06-30' }), 201)
  ).body.id as string;
  const lines = (
    await ok(await request(app).post(`${base}/${budgetId}/lines`).set(auth).send({ financialFundId, accountId, category: 'Repairs', plannedAmount }), 201)
  ).body.lines as Array<{ id: string; accountId: string | null }>;
  const lineId = lines.find((l) => l.accountId === accountId)!.id;
  await ok(await request(app).post(`${base}/${budgetId}/approve`).set(auth), 200);
  await ok(await request(app).post(`${base}/${budgetId}/activate`).set(auth), 200);
  return { budgetId, lineId };
}

export async function configurePolicy(
  app: Express,
  accessToken: string,
  rules: Array<Record<string, unknown>> = [{ maxAmount: null, workflowMode: 'NONE', overBudgetRequiresCommittee: false }],
) {
  await ok(
    await request(app).put('/api/v1/organisations/me/approval-policy').set(authHeader(accessToken)).send({ currencyCode: 'AUD', enabled: true, rules }),
    200,
  );
}

/** A READY work order whose governing quote is the auto direct-work quote
 * created by PATCH /cost, approved with workflow NONE. `breakout` (ex-GST,
 * GST) is written onto that quote before it is submitted. */
export async function buildReadyWorkOrder(
  app: Express,
  accessToken: string,
  propertyId: string,
  amount: number,
  allocation?: Record<string, unknown>,
  breakout?: { amountExclGst: string; gstAmount: string },
) {
  const auth = authHeader(accessToken);
  const mr = (
    await ok(
      await request(app)
        .post('/api/v1/maintenance-requests')
        .set(auth)
        .send({ propertyId, title: 'Fix the lift', description: 'Lift is stuck on level 3', category: 'STRUCTURAL', priority: 'HIGH' }),
      201,
    )
  ).body.id as string;
  if (allocation) {
    await ok(await request(app).patch(`/api/v1/maintenance-requests/${mr}/financial-allocation`).set(auth).send(allocation), 200);
  }
  const contractorId = (
    await ok(
      await request(app)
        .post('/api/v1/contractors')
        .set(auth)
        .send({ name: 'Acme Lift Co', email: `ops-${Math.random().toString(36).slice(2, 10)}@acmelift.example`, tradeTypes: ['STRUCTURAL'] }),
      201,
    )
  ).body.id as string;
  const workOrderId = (
    await ok(
      await request(app)
        .post('/api/v1/work-orders')
        .set(auth)
        .send({ maintenanceRequestId: mr, title: 'Lift repair', description: 'Engage a lift technician', priority: 'HIGH' }),
      201,
    )
  ).body.id as string;
  await ok(await request(app).patch(`/api/v1/work-orders/${workOrderId}/contractor`).set(auth).send({ contractorId }), 200);
  const quoteId = (await ok(await request(app).patch(`/api/v1/work-orders/${workOrderId}/cost`).set(auth).send({ estimatedCost: amount }), 200)).body
    .quotes[0].id as string;
  if (breakout) await testPrisma.contractorQuote.update({ where: { id: quoteId }, data: breakout });
  await ok(await request(app).patch(`/api/v1/quotes/${quoteId}/submit`).set(auth).send({}), 200);
  await ok(await request(app).patch(`/api/v1/quotes/${quoteId}/workflow-mode`).set(auth).send({ workflowMode: 'NONE' }), 200);
  await ok(await request(app).patch(`/api/v1/work-orders/${workOrderId}/status`).set(auth).send({ status: 'READY' }), 200);
  return { workOrderId, quoteId, contractorId, maintenanceRequestId: mr };
}

/** Scheme + budget line + NONE policy + a READY work order with a complete
 * allocation. */
export async function standardSetup(
  app: Express,
  options: { plannedAmount?: number; amount?: number; breakout?: { amountExclGst: string; gstAmount: string }; beforeWorkOrder?: (ctx: { accessToken: string; propertyId: string }) => Promise<void> } = {},
) {
  const session = await registerAuOrg(app);
  const scheme = await createActiveScheme(app, session.accessToken);
  const { lineId, budgetId } = await createBudgetWithLine(
    app,
    session.accessToken,
    scheme.property.id,
    scheme.administrationFundId,
    scheme.expenseId,
    options.plannedAmount ?? 50000,
  );
  await configurePolicy(app, session.accessToken);
  if (options.beforeWorkOrder) await options.beforeWorkOrder({ accessToken: session.accessToken, propertyId: scheme.property.id });
  const allocation = { financialFundId: scheme.administrationFundId, financialBudgetLineId: lineId, expenseAccountId: scheme.expenseId };
  const wo = await buildReadyWorkOrder(app, session.accessToken, scheme.property.id, options.amount ?? 8000, allocation, options.breakout);
  return { ...session, ...scheme, lineId, budgetId, allocation, ...wo };
}

export async function roleToken(app: Express, ownerToken: string, organisationId: string, propertyId: string, role: string) {
  const user = await createPlainUser();
  const res = await request(app)
    .post(`/api/v1/properties/${propertyId}/memberships`)
    .set(authHeader(ownerToken))
    .send({ email: user.email, firstName: 'Test', lastName: role, role });
  expect(res.status).toBeLessThan(300);
  const contact = await testPrisma.propertyContact.findFirstOrThrow({ where: { organisationId, email: user.email } });
  return residentAccessToken(user.userId, organisationId, contact.id);
}

export function issue(app: Express, token: string, workOrderId: string, body: Record<string, unknown> = CONFIRMED) {
  return request(app).post(`/api/v1/work-orders/${workOrderId}/issuance`).set(authHeader(token)).send(body);
}

export function cancel(app: Express, token: string, workOrderId: string, body: Record<string, unknown>) {
  return request(app).post(`/api/v1/work-orders/${workOrderId}/cancel`).set(authHeader(token)).send(body);
}

export function commitmentFor(workOrderId: string) {
  return testPrisma.purchaseCommitment.findUnique({ where: { workOrderId }, include: { events: { orderBy: { createdAt: 'asc' } } } });
}

export async function createSupplier(app: Express, accessToken: string, propertyId: string, name = 'Sokos Handyman') {
  return (await ok(await request(app).post(`${ap(propertyId)}/suppliers`).set(authHeader(accessToken)).send({ name }), 201)).body as { id: string };
}

export async function createApprovedInvoice(
  app: Express,
  accessToken: string,
  propertyId: string,
  body: { supplierId: string; financialFundId: string; expenseAccountId: string; invoiceNumber: string; invoiceDate: string; amount: number; gstAmount: number },
) {
  const invoice = (
    await ok(await request(app).post(`${ap(propertyId)}/invoices`).set(authHeader(accessToken)).send({ dueDate: '2027-01-31', ...body }), 201)
  ).body as { id: string };
  await ok(await request(app).post(`${ap(propertyId)}/invoices/${invoice.id}/approve`).set(authHeader(accessToken)), 201);
  return invoice;
}
