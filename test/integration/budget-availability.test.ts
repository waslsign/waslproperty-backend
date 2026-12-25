import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import { authHeader, registerTestUser } from '../helpers/auth.js';

/**
 * M2 (maintenance-financial integration) — BudgetAvailabilityService, via
 * the maintenance request's own GET /:id/budget-availability endpoint
 * (black-box) and direct instantiation for granular GL-math edge cases.
 * Mirrors financial-accounts-payable.test.ts's setup shape (ADR-031) for
 * the invoice/GST/payment scenarios.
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

async function upsertPostingProfile(accessToken: string, propertyId: string, body: Record<string, unknown>) {
  const res = await request(app)
    .put(`/api/v1/properties/${propertyId}/financials/posting-profile`)
    .set(authHeader(accessToken))
    .send(body);
  expect(res.status).toBe(201);
  return res.body;
}

function ap(propertyId: string) {
  return `/api/v1/properties/${propertyId}/financials/accounts-payable`;
}

async function createSupplier(accessToken: string, propertyId: string, body: Record<string, unknown> = {}) {
  return request(app)
    .post(`${ap(propertyId)}/suppliers`)
    .set(authHeader(accessToken))
    .send({ name: 'Sokos Handyman', ...body });
}

async function createInvoice(accessToken: string, propertyId: string, body: Record<string, unknown>) {
  return request(app).post(`${ap(propertyId)}/invoices`).set(authHeader(accessToken)).send(body);
}

async function approveInvoice(accessToken: string, propertyId: string, invoiceId: string) {
  return request(app).post(`${ap(propertyId)}/invoices/${invoiceId}/approve`).set(authHeader(accessToken));
}

async function recordPayment(accessToken: string, propertyId: string, body: Record<string, unknown>) {
  return request(app).post(`${ap(propertyId)}/payments`).set(authHeader(accessToken)).send(body);
}

async function postJournal(accessToken: string, propertyId: string, body: Record<string, unknown>) {
  return request(app)
    .post(`/api/v1/properties/${propertyId}/financials/journals`)
    .set(authHeader(accessToken))
    .send(body);
}

async function reverseJournal(accessToken: string, propertyId: string, journalId: string, body: Record<string, unknown>) {
  return request(app)
    .post(`/api/v1/properties/${propertyId}/financials/journals/${journalId}/reverse`)
    .set(authHeader(accessToken))
    .send(body);
}

/** A single-lot scheme set up through financial activation, with an
 * EXPENSE account, a GST_RECEIVABLE/ACCOUNTS_PAYABLE/OPENING_BALANCE_EQUITY
 * posting-profile-resolved trio (for the native-invoice scenarios), and a
 * FUND_CASH account — mirrors financial-accounts-payable.test.ts's own
 * createSchemeReadyForAccountsPayable, extended with a bare asset account
 * for manual journals. */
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
  const otherExpense = await createAccount(accessToken, property.id, { code: '500100', name: 'Other Expense', classification: 'EXPENSE' });
  const gstReceivable = await createAccount(accessToken, property.id, { code: '140000', name: 'GST Receivable', classification: 'ASSET' });
  const accountsPayable = await createAccount(accessToken, property.id, { code: '200000', name: 'Accounts Payable', classification: 'LIABILITY' });
  const openingEquity = await createAccount(accessToken, property.id, { code: '390000', name: 'Opening Balance Equity', classification: 'EQUITY' });
  const cash = await createAccount(accessToken, property.id, { code: '110000', name: 'Admin Bank Account', classification: 'ASSET' });

  await upsertPostingProfile(accessToken, property.id, { role: 'GST_RECEIVABLE', accountId: gstReceivable.id });
  await upsertPostingProfile(accessToken, property.id, { role: 'ACCOUNTS_PAYABLE', accountId: accountsPayable.id });
  await upsertPostingProfile(accessToken, property.id, { role: 'OPENING_BALANCE_EQUITY', accountId: openingEquity.id });
  await upsertPostingProfile(accessToken, property.id, { role: 'FUND_CASH', financialFundId: administrationFundId, accountId: cash.id });

  await createPeriod(accessToken, property.id, '2026-07-01', '2026-12-31');

  const activation = await activateFinancialSetup(accessToken, property.id);
  expect(activation.status).toBe(200);

  return { property, administrationFundId, expense, otherExpense, gstReceivable, accountsPayable, openingEquity, cash };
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

  // addFinancialBudgetLine returns the whole (parent) budget, not the
  // line itself — pull the just-created line out of its `lines` array.
  const lineRes = await request(app)
    .post(`/api/v1/properties/${propertyId}/financials/budgets/${budgetId}/lines`)
    .set(authHeader(accessToken))
    .send({ financialFundId, accountId, category: 'Repairs', plannedAmount });
  expect(lineRes.status).toBe(201);
  const lines = lineRes.body.lines as Array<{ id: string; accountId: string | null }>;
  const lineId = lines.find((l) => l.accountId === accountId)!.id;

  const approveRes = await request(app)
    .post(`/api/v1/properties/${propertyId}/financials/budgets/${budgetId}/approve`)
    .set(authHeader(accessToken));
  expect(approveRes.status).toBe(200);

  const activateRes = await request(app)
    .post(`/api/v1/properties/${propertyId}/financials/budgets/${budgetId}/activate`)
    .set(authHeader(accessToken));
  expect(activateRes.status).toBe(200);

  return { budgetId, lineId };
}

async function createRequestAllocatedTo(
  accessToken: string,
  propertyId: string,
  financialFundId: string | null,
  expenseAccountId: string | null,
  financialBudgetLineId: string | null,
) {
  const createRes = await request(app)
    .post('/api/v1/maintenance-requests')
    .set(authHeader(accessToken))
    .send({ propertyId, title: 'Fix the lift', description: 'Lift is stuck on level 3', category: 'STRUCTURAL', priority: 'HIGH' });
  expect(createRes.status).toBe(201);
  const requestId = createRes.body.id as string;

  const allocRes = await request(app)
    .patch(`/api/v1/maintenance-requests/${requestId}/financial-allocation`)
    .set(authHeader(accessToken))
    .send({ financialFundId, expenseAccountId, financialBudgetLineId, estimatedExpenditure: '500.00' });
  expect(allocRes.status).toBe(200);

  return requestId;
}

async function getAvailability(accessToken: string, requestId: string) {
  return request(app)
    .get(`/api/v1/maintenance-requests/${requestId}/budget-availability`)
    .set(authHeader(accessToken));
}

describe('BudgetAvailabilityService (M2)', () => {
  beforeEach(async () => {
    await resetDb();
  });

  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('returns noAllocation explicitly when the request has no budget line set at all — never a misleading $0', async () => {
    const { accessToken } = await registerAuOrg();
    const scheme = await createActiveScheme(accessToken);

    const requestId = await createRequestAllocatedTo(accessToken, scheme.property.id, scheme.administrationFundId, scheme.expense.id, null);
    const res = await getAvailability(accessToken, requestId);

    expect(res.status).toBe(200);
    expect(res.body.noAllocation).toBe(true);
    expect(res.body.available).toBeUndefined();
  });

  it('returns noApprovedBudget when the budget line exists but its budget is still DRAFT', async () => {
    const { accessToken } = await registerAuOrg();
    const scheme = await createActiveScheme(accessToken);

    const budgetRes = await request(app)
      .post(`/api/v1/properties/${scheme.property.id}/financials/budgets`)
      .set(authHeader(accessToken))
      .send({ financialYearStartDate: '2026-07-01', financialYearEndDate: '2027-06-30' });
    const lineRes = await request(app)
      .post(`/api/v1/properties/${scheme.property.id}/financials/budgets/${budgetRes.body.id}/lines`)
      .set(authHeader(accessToken))
      .send({ financialFundId: scheme.administrationFundId, accountId: scheme.expense.id, category: 'Repairs', plannedAmount: 1000 });
    const draftLineId = (lineRes.body.lines as Array<{ id: string; accountId: string | null }>).find(
      (l) => l.accountId === scheme.expense.id,
    )!.id;

    const requestId = await createRequestAllocatedTo(
      accessToken,
      scheme.property.id,
      scheme.administrationFundId,
      scheme.expense.id,
      draftLineId,
    );
    const res = await getAvailability(accessToken, requestId);

    expect(res.status).toBe(200);
    expect(res.body.noApprovedBudget).toBe(true);
  });

  it('computes available = planned - actual, from a manually posted journal on the line’s own account', async () => {
    const { accessToken } = await registerAuOrg();
    const scheme = await createActiveScheme(accessToken);
    const { lineId } = await createBudgetWithLine(accessToken, scheme.property.id, scheme.administrationFundId, scheme.expense.id, 1000);

    const posted = await postJournal(accessToken, scheme.property.id, {
      effectiveDate: '2026-10-05',
      narration: 'Plumber callout',
      lines: [
        { accountId: scheme.expense.id, financialFundId: scheme.administrationFundId, debit: 300 },
        { accountId: scheme.cash.id, financialFundId: scheme.administrationFundId, credit: 300 },
      ],
    });
    expect(posted.status).toBe(201);

    const requestId = await createRequestAllocatedTo(accessToken, scheme.property.id, scheme.administrationFundId, scheme.expense.id, lineId);
    const res = await getAvailability(accessToken, requestId);

    expect(res.status).toBe(200);
    expect(res.body.plannedAmount).toBe('1000.00');
    expect(res.body.actual).toBe('300.00');
    expect(res.body.outstandingCommitments).toBe('0.00');
    expect(res.body.available).toBe('700.00');
  });

  it('never reduces actual for GST posted to a separate account, even though both post in the same journal', async () => {
    const { accessToken } = await registerAuOrg();
    const scheme = await createActiveScheme(accessToken);
    const { lineId } = await createBudgetWithLine(accessToken, scheme.property.id, scheme.administrationFundId, scheme.expense.id, 1000);
    const supplier = await createSupplier(accessToken, scheme.property.id);

    const invoice = await createInvoice(accessToken, scheme.property.id, {
      supplierId: supplier.body.id,
      financialFundId: scheme.administrationFundId,
      expenseAccountId: scheme.expense.id,
      invoiceNumber: 'INV-2001',
      invoiceDate: '2026-11-01',
      dueDate: '2026-11-30',
      amount: 100,
      gstAmount: 10,
    });
    expect(invoice.status).toBe(201);
    const approved = await approveInvoice(accessToken, scheme.property.id, invoice.body.id);
    expect(approved.status).toBe(201);

    const requestId = await createRequestAllocatedTo(accessToken, scheme.property.id, scheme.administrationFundId, scheme.expense.id, lineId);
    const res = await getAvailability(accessToken, requestId);

    // Ex-GST amount only (100), never the 110 total — GST landed on
    // GST_RECEIVABLE, a different account entirely.
    expect(res.body.actual).toBe('100.00');
    expect(res.body.available).toBe('900.00');
  });

  it('counts an APPROVED-but-unpaid invoice as actual, and a subsequent payment never double-counts it', async () => {
    const { accessToken } = await registerAuOrg();
    const scheme = await createActiveScheme(accessToken);
    const { lineId } = await createBudgetWithLine(accessToken, scheme.property.id, scheme.administrationFundId, scheme.expense.id, 1000);
    const supplier = await createSupplier(accessToken, scheme.property.id);

    const invoice = await createInvoice(accessToken, scheme.property.id, {
      supplierId: supplier.body.id,
      financialFundId: scheme.administrationFundId,
      expenseAccountId: scheme.expense.id,
      invoiceNumber: 'INV-2002',
      invoiceDate: '2026-11-01',
      dueDate: '2026-11-30',
      amount: 200,
      gstAmount: 0,
    });
    await approveInvoice(accessToken, scheme.property.id, invoice.body.id);

    const requestId = await createRequestAllocatedTo(accessToken, scheme.property.id, scheme.administrationFundId, scheme.expense.id, lineId);
    const beforePayment = await getAvailability(accessToken, requestId);
    expect(beforePayment.body.actual).toBe('200.00');

    const payment = await recordPayment(accessToken, scheme.property.id, {
      supplierId: supplier.body.id,
      financialFundId: scheme.administrationFundId,
      amount: 200,
      paymentDate: '2026-11-15',
      paymentMethod: 'BANK_TRANSFER',
      allocations: [{ supplierInvoiceId: invoice.body.id, amount: 200 }],
    });
    expect(payment.status).toBe(201);

    const afterPayment = await getAvailability(accessToken, requestId);
    expect(afterPayment.body.actual).toBe('200.00');
    expect(afterPayment.body.available).toBe('800.00');
  });

  it('reflects a reversed journal entry — actual returns to its pre-posting figure', async () => {
    const { accessToken } = await registerAuOrg();
    const scheme = await createActiveScheme(accessToken);
    const { lineId } = await createBudgetWithLine(accessToken, scheme.property.id, scheme.administrationFundId, scheme.expense.id, 1000);

    const posted = await postJournal(accessToken, scheme.property.id, {
      effectiveDate: '2026-10-05',
      narration: 'Plumber callout',
      lines: [
        { accountId: scheme.expense.id, financialFundId: scheme.administrationFundId, debit: 300 },
        { accountId: scheme.cash.id, financialFundId: scheme.administrationFundId, credit: 300 },
      ],
    });

    const requestId = await createRequestAllocatedTo(accessToken, scheme.property.id, scheme.administrationFundId, scheme.expense.id, lineId);
    const midway = await getAvailability(accessToken, requestId);
    expect(midway.body.actual).toBe('300.00');

    const reversed = await reverseJournal(accessToken, scheme.property.id, posted.body.id, { reason: 'Posted to the wrong account' });
    expect(reversed.status).toBe(201);

    const after = await getAvailability(accessToken, requestId);
    expect(after.body.actual).toBe('0.00');
    expect(after.body.available).toBe('1000.00');
  });

  it('keeps two different EXPENSE accounts on the same fund fully isolated from each other', async () => {
    const { accessToken } = await registerAuOrg();
    const scheme = await createActiveScheme(accessToken);
    const { lineId } = await createBudgetWithLine(accessToken, scheme.property.id, scheme.administrationFundId, scheme.expense.id, 1000);

    // Posts against a DIFFERENT expense account on the same fund — must
    // never bleed into this line's own `actual`.
    await postJournal(accessToken, scheme.property.id, {
      effectiveDate: '2026-10-05',
      narration: 'Unrelated spend',
      lines: [
        { accountId: scheme.otherExpense.id, financialFundId: scheme.administrationFundId, debit: 999 },
        { accountId: scheme.cash.id, financialFundId: scheme.administrationFundId, credit: 999 },
      ],
    });

    const requestId = await createRequestAllocatedTo(accessToken, scheme.property.id, scheme.administrationFundId, scheme.expense.id, lineId);
    const res = await getAvailability(accessToken, requestId);
    expect(res.body.actual).toBe('0.00');
    expect(res.body.available).toBe('1000.00');
  });

  it('isolates availability per organisation/property — an identically-shaped budget line elsewhere never bleeds in', async () => {
    const { accessToken } = await registerAuOrg();
    const schemeA = await createActiveScheme(accessToken);
    const schemeB = await createActiveScheme(accessToken);
    const { lineId: lineAId } = await createBudgetWithLine(accessToken, schemeA.property.id, schemeA.administrationFundId, schemeA.expense.id, 1000);
    await createBudgetWithLine(accessToken, schemeB.property.id, schemeB.administrationFundId, schemeB.expense.id, 1000);

    // Spend posted on property B must never affect property A's figures.
    await postJournal(accessToken, schemeB.property.id, {
      effectiveDate: '2026-10-05',
      narration: 'Property B spend',
      lines: [
        { accountId: schemeB.expense.id, financialFundId: schemeB.administrationFundId, debit: 400 },
        { accountId: schemeB.cash.id, financialFundId: schemeB.administrationFundId, credit: 400 },
      ],
    });

    const requestIdA = await createRequestAllocatedTo(accessToken, schemeA.property.id, schemeA.administrationFundId, schemeA.expense.id, lineAId);
    const resA = await getAvailability(accessToken, requestIdA);
    expect(resA.body.actual).toBe('0.00');
    expect(resA.body.available).toBe('1000.00');
  });
});
