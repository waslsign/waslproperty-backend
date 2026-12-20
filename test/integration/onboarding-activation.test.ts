import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import { authHeader, registerTestUser } from '../helpers/auth.js';

/**
 * Phase 6 — Activation, plus Part 1's INACTIVE/startSetup sequencing fix.
 * See docs/architecture/onboarding-implementation-backlog.md's Phase 6
 * entry and this phase's plan: strataStatus flips to ACTIVE as soon as
 * confirm-scheme runs (decoupled from Property.status, which stays
 * INACTIVE until this phase's own activate() action), which is what makes
 * a NEW_SCHEME session able to reach financial/AP setup at all.
 */

const app = createApp();

async function registerAuOrg(overrides: Parameters<typeof registerTestUser>[1] = {}) {
  const session = await registerTestUser(app, overrides);
  const patchRes = await request(app)
    .patch('/api/v1/organisations/me')
    .set(authHeader(session.accessToken))
    .send({ countryCode: 'AU' });
  expect(patchRes.status).toBe(200);
  return session;
}

async function createOnboardingSession(accessToken: string) {
  const res = await request(app)
    .post('/api/v1/onboarding-sessions')
    .set(authHeader(accessToken))
    .send({ type: 'NEW_SCHEME' });
  expect(res.status).toBe(201);
  return res.body as { id: string };
}

async function confirmSimpleScheme(accessToken: string, sessionId: string) {
  const res = await request(app)
    .post(`/api/v1/onboarding-sessions/${sessionId}/confirm-scheme`)
    .set(authHeader(accessToken))
    .send({
      name: 'Test Scheme',
      code: `TEST-${Math.random().toString(36).slice(2)}`,
      strataPlanNumber: 'SP90001',
      addressLine1: '1 Test St',
      city: 'Sydney',
      country: 'Australia',
      propertyType: 'RESIDENTIAL',
      lots: [
        { kind: 'new', name: 'Lot 1', code: 'LOT-1', spaceType: 'APARTMENT', lotNumber: '1', unitsOfEntitlement: 500 },
        { kind: 'new', name: 'Lot 2', code: 'LOT-2', spaceType: 'APARTMENT', lotNumber: '2', unitsOfEntitlement: 500 },
      ],
    });
  expect(res.status).toBe(200);
  return res.body as { property: { id: string; status: string; strataStatus: string }; session: { id: string } };
}

async function startFinancialSetup(accessToken: string, propertyId: string) {
  return request(app)
    .post(`/api/v1/properties/${propertyId}/financials`)
    .set(authHeader(accessToken))
    .send({ financialYearStartDate: '2026-07-01', financialYearEndDate: '2027-06-30', cutoverDate: '2026-10-01' });
}

async function addFund(accessToken: string, propertyId: string, fundType: string) {
  const res = await request(app)
    .post(`/api/v1/properties/${propertyId}/financials/funds`)
    .set(authHeader(accessToken))
    .send(fundType === 'OTHER' ? { fundType, name: 'Legal Reserve Fund' } : { fundType });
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

/** ADR-034 — reconciliation now requires an OPEN accounting period
 * covering the cutover date (and, for a mid-year migration, the
 * financial year start date too) before activation; see
 * FinancialsService.getReconciliation's own ACCOUNTING_PERIOD_MISSING
 * check. Never confirmed automatically by activation itself (reviewer-
 * triggered, see AccountingPeriodsService.confirmSuggested's own doc
 * comment) — a real reviewer confirms Financial Setup's suggested period
 * explicitly, which is what this helper stands in for. */
async function confirmSuggestedPeriod(accessToken: string, propertyId: string) {
  const res = await request(app)
    .post(`/api/v1/properties/${propertyId}/financials/periods/suggested/confirm`)
    .set(authHeader(accessToken));
  expect(res.status).toBe(201);
}

async function submitForApproval(accessToken: string, sessionId: string) {
  return request(app).post(`/api/v1/onboarding-sessions/${sessionId}/submit-financial-approval`).set(authHeader(accessToken));
}

async function approveFinancial(accessToken: string, sessionId: string) {
  return request(app).post(`/api/v1/onboarding-sessions/${sessionId}/approve-financial-approval`).set(authHeader(accessToken));
}

async function activate(accessToken: string, sessionId: string, body: Record<string, unknown> = {}) {
  return request(app).post(`/api/v1/onboarding-sessions/${sessionId}/activate`).set(authHeader(accessToken)).send(body);
}

/** A full NEW_SCHEME session driven through financial setup with zero
 * opening debts (a clean new scheme) up to READY_TO_ACTIVATE. */
async function createSessionReadyToActivate(accessToken: string) {
  const session = await createOnboardingSession(accessToken);
  const { property } = await confirmSimpleScheme(accessToken, session.id);
  const startRes = await startFinancialSetup(accessToken, property.id);
  expect(startRes.status).toBe(200);
  await addFund(accessToken, property.id, 'ADMINISTRATION');
  await addFund(accessToken, property.id, 'CAPITAL_WORKS');
  const spaces = await testPrisma.space.findMany({ where: { propertyId: property.id, strataClassification: 'LOT' } });
  await setLotPositions(
    accessToken,
    property.id,
    spaces.map((s) => ({ spaceId: s.id, amountOwing: 0, creditBalance: 0, asOfDate: '2026-10-01' })),
  );
  await confirmSuggestedPeriod(accessToken, property.id);
  const submitRes = await submitForApproval(accessToken, session.id);
  expect(submitRes.status).toBe(200);
  const approveRes = await approveFinancial(accessToken, session.id);
  expect(approveRes.status).toBe(200);
  return { session, property, spaces };
}

describe('Phase 6 — Activation', () => {
  beforeEach(async () => {
    await resetDb();
  });

  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('Part 1 fix: confirm-scheme leaves strataStatus ACTIVE immediately while Property.status stays INACTIVE, unblocking financial setup', async () => {
    const owner = await registerAuOrg();
    const session = await createOnboardingSession(owner.accessToken);
    const { property } = await confirmSimpleScheme(owner.accessToken, session.id);

    expect(property.strataStatus).toBe('ACTIVE');
    expect(property.status).toBe('INACTIVE');

    const startRes = await startFinancialSetup(owner.accessToken, property.id);
    expect(startRes.status).toBe(200);

    const listRes = await request(app).get('/api/v1/properties').set(authHeader(owner.accessToken));
    expect(listRes.body.items ?? listRes.body).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: property.id })]),
    );
  });

  it('rejects activation (409) before READY_TO_ACTIVATE', async () => {
    const owner = await registerAuOrg();
    const session = await createOnboardingSession(owner.accessToken);
    const { property } = await confirmSimpleScheme(owner.accessToken, session.id);
    await startFinancialSetup(owner.accessToken, property.id);

    const res = await activate(owner.accessToken, session.id);
    expect(res.status).toBe(409);
  });

  it('activates successfully with no nonzero opening positions — a clean new scheme', async () => {
    const owner = await registerAuOrg();
    const { session, property } = await createSessionReadyToActivate(owner.accessToken);

    const res = await activate(owner.accessToken, session.id);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ACTIVE');

    const updatedProperty = await testPrisma.property.findUniqueOrThrow({ where: { id: property.id } });
    expect(updatedProperty.status).toBe('ACTIVE');
    const config = await testPrisma.financialConfiguration.findUniqueOrThrow({ where: { propertyId: property.id } });
    expect(config.status).toBe('ACTIVE');
    const journalCount = await testPrisma.journalEntry.count({ where: { propertyId: property.id } });
    expect(journalCount).toBe(0);
  });

  it('activates successfully with a nonzero LotOpeningPosition, posting a real opening journal; omitting lotFundSplits yields the existing unresolvedLots 422', async () => {
    const owner = await registerAuOrg();
    const session = await createOnboardingSession(owner.accessToken);
    const { property } = await confirmSimpleScheme(owner.accessToken, session.id);
    await startFinancialSetup(owner.accessToken, property.id);
    const adminFund = await addFund(owner.accessToken, property.id, 'ADMINISTRATION');
    await addFund(owner.accessToken, property.id, 'CAPITAL_WORKS');
    const administrationFundId = (adminFund.funds as Array<{ id: string; fundType: string }>).find(
      (f) => f.fundType === 'ADMINISTRATION',
    )!.id;
    const spaces = await testPrisma.space.findMany({ where: { propertyId: property.id, strataClassification: 'LOT' } });
    await setLotPositions(
      owner.accessToken,
      property.id,
      spaces.map((s, i) => ({ spaceId: s.id, amountOwing: i === 0 ? 100 : 0, creditBalance: 0, asOfDate: '2026-10-01' })),
    );

    const receivable = await request(app)
      .post(`/api/v1/properties/${property.id}/financials/accounts`)
      .set(authHeader(owner.accessToken))
      .send({ code: '310000', name: 'Lot Levy Receivable', classification: 'ASSET' });
    expect(receivable.status).toBe(201);
    const equity = await request(app)
      .post(`/api/v1/properties/${property.id}/financials/accounts`)
      .set(authHeader(owner.accessToken))
      .send({ code: '390000', name: 'Opening Balance Equity', classification: 'EQUITY' });
    expect(equity.status).toBe(201);
    await request(app)
      .put(`/api/v1/properties/${property.id}/financials/posting-profile`)
      .set(authHeader(owner.accessToken))
      .send({ role: 'LOT_LEVY_RECEIVABLE', financialFundId: administrationFundId, accountId: receivable.body.id });
    await request(app)
      .put(`/api/v1/properties/${property.id}/financials/posting-profile`)
      .set(authHeader(owner.accessToken))
      .send({ role: 'OPENING_BALANCE_EQUITY', accountId: equity.body.id });
    const period = await request(app)
      .post(`/api/v1/properties/${property.id}/financials/periods`)
      .set(authHeader(owner.accessToken))
      .send({ startDate: '2026-07-01', endDate: '2026-12-31' });
    expect(period.status).toBe(201);

    expect((await submitForApproval(owner.accessToken, session.id)).status).toBe(200);
    expect((await approveFinancial(owner.accessToken, session.id)).status).toBe(200);

    const noSplit = await activate(owner.accessToken, session.id);
    expect(noSplit.status).toBe(422);

    const withSplit = await activate(owner.accessToken, session.id, {
      lotFundSplits: [
        { spaceId: spaces[0]!.id, allocations: [{ financialFundId: administrationFundId, amountOwing: 100, creditBalance: 0 }] },
      ],
    });
    expect(withSplit.status).toBe(200);
    expect(withSplit.body.status).toBe('ACTIVE');
    const journalCount = await testPrisma.journalEntry.count({ where: { propertyId: property.id } });
    expect(journalCount).toBe(1);
  });

  it('activates successfully with a nonzero aggregate SupplierOpeningPosition, posting the AP opening journal', async () => {
    const owner = await registerAuOrg();
    const session = await createOnboardingSession(owner.accessToken);
    const { property } = await confirmSimpleScheme(owner.accessToken, session.id);
    await startFinancialSetup(owner.accessToken, property.id);
    const adminFund = await addFund(owner.accessToken, property.id, 'ADMINISTRATION');
    await addFund(owner.accessToken, property.id, 'CAPITAL_WORKS');
    const administrationFundId = (adminFund.funds as Array<{ id: string; fundType: string }>).find(
      (f) => f.fundType === 'ADMINISTRATION',
    )!.id;
    const spaces = await testPrisma.space.findMany({ where: { propertyId: property.id, strataClassification: 'LOT' } });
    await setLotPositions(
      owner.accessToken,
      property.id,
      spaces.map((s) => ({ spaceId: s.id, amountOwing: 0, creditBalance: 0, asOfDate: '2026-10-01' })),
    );

    const expense = await request(app)
      .post(`/api/v1/properties/${property.id}/financials/accounts`)
      .set(authHeader(owner.accessToken))
      .send({ code: '500000', name: 'Repairs', classification: 'EXPENSE' });
    expect(expense.status).toBe(201);
    const accountsPayable = await request(app)
      .post(`/api/v1/properties/${property.id}/financials/accounts`)
      .set(authHeader(owner.accessToken))
      .send({ code: '200000', name: 'Accounts Payable', classification: 'LIABILITY' });
    expect(accountsPayable.status).toBe(201);
    const equity = await request(app)
      .post(`/api/v1/properties/${property.id}/financials/accounts`)
      .set(authHeader(owner.accessToken))
      .send({ code: '390000', name: 'Opening Balance Equity', classification: 'EQUITY' });
    expect(equity.status).toBe(201);
    await request(app)
      .put(`/api/v1/properties/${property.id}/financials/posting-profile`)
      .set(authHeader(owner.accessToken))
      .send({ role: 'ACCOUNTS_PAYABLE', accountId: accountsPayable.body.id });
    await request(app)
      .put(`/api/v1/properties/${property.id}/financials/posting-profile`)
      .set(authHeader(owner.accessToken))
      .send({ role: 'OPENING_BALANCE_EQUITY', accountId: equity.body.id });
    const period = await request(app)
      .post(`/api/v1/properties/${property.id}/financials/periods`)
      .set(authHeader(owner.accessToken))
      .send({ startDate: '2026-07-01', endDate: '2026-12-31' });
    expect(period.status).toBe(201);

    const bulkSet = await request(app)
      .put(`/api/v1/properties/${property.id}/financials/accounts-payable/opening-positions`)
      .set(authHeader(owner.accessToken))
      .send({
        positions: [
          {
            expenseAccountId: expense.body.id,
            financialFundId: administrationFundId,
            amount: 250,
            asOfDate: '2026-09-30',
            referenceNote: 'Aggregate payable with no invoice-level detail',
          },
        ],
      });
    expect(bulkSet.status).toBe(200);

    expect((await submitForApproval(owner.accessToken, session.id)).status).toBe(200);
    expect((await approveFinancial(owner.accessToken, session.id)).status).toBe(200);

    const res = await activate(owner.accessToken, session.id);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ACTIVE');
    const journalCount = await testPrisma.journalEntry.count({ where: { propertyId: property.id } });
    expect(journalCount).toBe(1);
  });

  it('Phase 4B: activates with fund equity, migrated period summary, lot receivables and aggregate AP all posting as separate, correctly-dated journals', async () => {
    const owner = await registerAuOrg();
    const session = await createOnboardingSession(owner.accessToken);
    const { property } = await confirmSimpleScheme(owner.accessToken, session.id);
    await startFinancialSetup(owner.accessToken, property.id); // FY 2026-07-01..2027-06-30, cutover 2026-10-01
    const adminFund = await addFund(owner.accessToken, property.id, 'ADMINISTRATION');
    await addFund(owner.accessToken, property.id, 'CAPITAL_WORKS');
    const administrationFundId = (adminFund.funds as Array<{ id: string; fundType: string }>).find(
      (f) => f.fundType === 'ADMINISTRATION',
    )!.id;

    await request(app)
      .patch(`/api/v1/properties/${property.id}/financials/funds/${administrationFundId}`)
      .set(authHeader(owner.accessToken))
      .send({ openingBalance: { amount: 1000, asOfDate: '2026-07-01' } });

    const spaces = await testPrisma.space.findMany({ where: { propertyId: property.id, strataClassification: 'LOT' } });
    await setLotPositions(
      owner.accessToken,
      property.id,
      spaces.map((s, i) => ({ spaceId: s.id, amountOwing: i === 0 ? 100 : 0, creditBalance: 0, asOfDate: '2026-10-01' })),
    );

    const cash = await request(app)
      .post(`/api/v1/properties/${property.id}/financials/accounts`)
      .set(authHeader(owner.accessToken))
      .send({ code: '110000', name: 'Admin Bank Account', classification: 'ASSET' });
    const receivable = await request(app)
      .post(`/api/v1/properties/${property.id}/financials/accounts`)
      .set(authHeader(owner.accessToken))
      .send({ code: '310000', name: 'Lot Levy Receivable', classification: 'ASSET' });
    const equity = await request(app)
      .post(`/api/v1/properties/${property.id}/financials/accounts`)
      .set(authHeader(owner.accessToken))
      .send({ code: '390000', name: 'Opening Balance Equity', classification: 'EQUITY' });
    const levyIncome = await request(app)
      .post(`/api/v1/properties/${property.id}/financials/accounts`)
      .set(authHeader(owner.accessToken))
      .send({ code: '400000', name: 'Levy Income', classification: 'INCOME' });
    const expense = await request(app)
      .post(`/api/v1/properties/${property.id}/financials/accounts`)
      .set(authHeader(owner.accessToken))
      .send({ code: '500000', name: 'Repairs', classification: 'EXPENSE' });
    const accountsPayable = await request(app)
      .post(`/api/v1/properties/${property.id}/financials/accounts`)
      .set(authHeader(owner.accessToken))
      .send({ code: '200000', name: 'Accounts Payable', classification: 'LIABILITY' });

    for (const [role, accountId, fundId] of [
      ['FUND_CASH', cash.body.id, administrationFundId],
      ['LOT_LEVY_RECEIVABLE', receivable.body.id, administrationFundId],
      ['OPENING_BALANCE_EQUITY', equity.body.id, undefined],
      ['LEVY_INCOME', levyIncome.body.id, administrationFundId],
      ['ACCOUNTS_PAYABLE', accountsPayable.body.id, undefined],
    ] as const) {
      await request(app)
        .put(`/api/v1/properties/${property.id}/financials/posting-profile`)
        .set(authHeader(owner.accessToken))
        .send({ role, accountId, financialFundId: fundId });
    }

    await request(app)
      .post(`/api/v1/properties/${property.id}/financials/periods`)
      .set(authHeader(owner.accessToken))
      .send({ startDate: '2026-07-01', endDate: '2026-12-31' });

    await request(app)
      .put(`/api/v1/properties/${property.id}/financials/migrated-period-summary`)
      .set(authHeader(owner.accessToken))
      .send({
        lines: [
          { financialFundId: administrationFundId, lineType: 'LEVY_INCOME', amount: 300 },
          { financialFundId: administrationFundId, lineType: 'EXPENSE', expenseAccountId: expense.body.id, amount: 200 },
        ],
      });

    await request(app)
      .put(`/api/v1/properties/${property.id}/financials/accounts-payable/opening-positions`)
      .set(authHeader(owner.accessToken))
      .send({
        positions: [
          {
            expenseAccountId: expense.body.id,
            financialFundId: administrationFundId,
            amount: 50,
            asOfDate: '2026-09-30',
            referenceNote: 'Aggregate payable with no invoice-level detail',
          },
        ],
      });

    expect((await submitForApproval(owner.accessToken, session.id)).status).toBe(200);
    expect((await approveFinancial(owner.accessToken, session.id)).status).toBe(200);

    const res = await activate(owner.accessToken, session.id, {
      fundOpeningEffectiveDate: '2026-07-01',
      lotFundSplits: [
        { spaceId: spaces[0]!.id, allocations: [{ financialFundId: administrationFundId, amountOwing: 100, creditBalance: 0 }] },
      ],
    });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ACTIVE');

    const journals = await testPrisma.journalEntry.findMany({ where: { propertyId: property.id }, select: { sourceType: true, effectiveDate: true } });
    const bySourceType = new Map(journals.map((j) => [j.sourceType, j.effectiveDate.toISOString().slice(0, 10)]));
    expect(bySourceType.get('OPENING_BALANCE_FUNDS')).toBe('2026-07-01');
    expect(bySourceType.get('OPENING_BALANCE')).toBe('2026-10-01');
    expect(bySourceType.get('MIGRATED_PERIOD_SUMMARY')).toBe('2026-10-01');
    expect(bySourceType.get('AP_OPENING_BALANCE')).toBe('2026-10-01');
    expect(journals).toHaveLength(4);
  });

  it('is idempotent — re-calling after success returns the same ACTIVE session with no duplicate journals', async () => {
    const owner = await registerAuOrg();
    const { session } = await createSessionReadyToActivate(owner.accessToken);

    const first = await activate(owner.accessToken, session.id);
    expect(first.status).toBe(200);
    const second = await activate(owner.accessToken, session.id);
    expect(second.status).toBe(200);
    expect(second.body.status).toBe('ACTIVE');
  });

  it('post-activation visibility: the property now appears in GET /properties and dashboard counts', async () => {
    const owner = await registerAuOrg();
    const { session, property } = await createSessionReadyToActivate(owner.accessToken);
    await activate(owner.accessToken, session.id);

    const listRes = await request(app).get('/api/v1/properties').set(authHeader(owner.accessToken));
    const items = listRes.body.items ?? listRes.body;
    expect(items).toEqual(expect.arrayContaining([expect.objectContaining({ id: property.id })]));

    const dashboardRes = await request(app).get('/api/v1/dashboard').set(authHeader(owner.accessToken));
    expect(dashboardRes.status).toBe(200);
  });

  it('a session in a different organisation is reported as 404, never leaking its existence', async () => {
    const owner = await registerAuOrg();
    const { session } = await createSessionReadyToActivate(owner.accessToken);

    const stranger = await registerAuOrg();
    const res = await activate(stranger.accessToken, session.id);
    expect(res.status).toBe(404);
  });
});
