import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import { authHeader, registerTestUser } from '../helpers/auth.js';

/**
 * Post-activation "confirm budget & levy from onboarding draft" — see
 * OnboardingPromotionService.confirmFinancialBudget's own doc comment for
 * why this can only run after the property itself is ACTIVE (a Budget
 * requires FinancialConfiguration.status === 'ACTIVE', which only happens
 * at OnboardingSessionService.activate) and why the human reviewer must
 * supply the fund/lineType/accountId mapping the extracted budgetLines
 * draft has no notion of.
 */

const app = createApp();

async function registerAuOrg() {
  const session = await registerTestUser(app);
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
  const funds = res.body.funds as Array<{ id: string; fundType: string }>;
  const fund = funds.find((f) => f.fundType === fundType);
  if (!fund) throw new Error(`Fund ${fundType} not found in response`);
  return fund;
}

async function setLotPositions(accessToken: string, propertyId: string, positions: unknown[]) {
  const res = await request(app)
    .put(`/api/v1/properties/${propertyId}/financials/lot-positions`)
    .set(authHeader(accessToken))
    .send({ positions });
  expect(res.status).toBe(200);
}

async function createPeriod(accessToken: string, propertyId: string, startDate: string, endDate: string) {
  const res = await request(app)
    .post(`/api/v1/properties/${propertyId}/financials/periods`)
    .set(authHeader(accessToken))
    .send({ startDate, endDate });
  expect(res.status).toBe(201);
  return res.body as { id: string; status: string };
}

async function submitForApproval(accessToken: string, sessionId: string) {
  const res = await request(app)
    .post(`/api/v1/onboarding-sessions/${sessionId}/submit-financial-approval`)
    .set(authHeader(accessToken));
  expect(res.status).toBe(200);
}

async function approveFinancial(accessToken: string, sessionId: string) {
  const res = await request(app)
    .post(`/api/v1/onboarding-sessions/${sessionId}/approve-financial-approval`)
    .set(authHeader(accessToken));
  expect(res.status).toBe(200);
}

async function activateOnboarding(accessToken: string, sessionId: string) {
  const res = await request(app)
    .post(`/api/v1/onboarding-sessions/${sessionId}/activate`)
    .set(authHeader(accessToken))
    .send({});
  expect(res.status).toBe(200);
}

async function createAccount(accessToken: string, propertyId: string, body: Record<string, unknown>) {
  const res = await request(app)
    .post(`/api/v1/properties/${propertyId}/financials/accounts`)
    .set(authHeader(accessToken))
    .send(body);
  expect(res.status).toBe(201);
  return res.body as { id: string; code: string };
}

async function upsertPostingProfile(accessToken: string, propertyId: string, body: Record<string, unknown>) {
  const res = await request(app)
    .put(`/api/v1/properties/${propertyId}/financials/posting-profile`)
    .set(authHeader(accessToken))
    .send(body);
  expect(res.status).toBe(201);
}

async function confirmFinancialBudget(accessToken: string, sessionId: string, body: Record<string, unknown>) {
  return request(app)
    .post(`/api/v1/onboarding-sessions/${sessionId}/confirm-financial-budget`)
    .set(authHeader(accessToken))
    .send(body);
}

/** A NEW_SCHEME session driven all the way to ACTIVE (zero opening debts),
 * with a LEVY_INCOME posting-profile rule already configured — exactly the
 * state a reviewer finds themselves in once onboarding's own Activate step
 * is done and they open the new budget/levy confirmation screen. */
async function createActivatedSessionWithLevyIncomeAccount(accessToken: string) {
  const session = await createOnboardingSession(accessToken);
  const { property } = await confirmSimpleScheme(accessToken, session.id);
  await startFinancialSetup(accessToken, property.id);
  const administrationFund = await addFund(accessToken, property.id, 'ADMINISTRATION');
  await addFund(accessToken, property.id, 'CAPITAL_WORKS');
  const spaces = await testPrisma.space.findMany({ where: { propertyId: property.id, strataClassification: 'LOT' } });
  await setLotPositions(
    accessToken,
    property.id,
    spaces.map((s) => ({ spaceId: s.id, amountOwing: 0, creditBalance: 0, asOfDate: '2026-10-01' })),
  );
  // ADR-034 — reconciliation requires an OPEN accounting period covering
  // both the cutover date and the financial year start date before
  // activation.
  await createPeriod(accessToken, property.id, '2026-07-01', '2026-12-31');
  await submitForApproval(accessToken, session.id);
  await approveFinancial(accessToken, session.id);
  await activateOnboarding(accessToken, session.id);

  const income = await createAccount(accessToken, property.id, {
    code: '100000',
    name: 'Levy Contributions',
    classification: 'INCOME',
  });
  await upsertPostingProfile(accessToken, property.id, {
    role: 'LEVY_INCOME',
    financialFundId: administrationFund.id,
    accountId: income.id,
  });

  return { session, property, administrationFundId: administrationFund.id, incomeAccountId: income.id };
}

describe('Post-activation — confirm budget & levy from onboarding draft', () => {
  beforeEach(async () => {
    await resetDb();
  });

  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('rejects confirmation before the onboarding session is ACTIVE', async () => {
    const owner = await registerAuOrg();
    const session = await createOnboardingSession(owner.accessToken);
    const { property } = await confirmSimpleScheme(owner.accessToken, session.id);
    await startFinancialSetup(owner.accessToken, property.id);
    const administrationFund = await addFund(owner.accessToken, property.id, 'ADMINISTRATION');

    const res = await confirmFinancialBudget(owner.accessToken, session.id, {
      financialYearStartDate: '2026-07-01',
      financialYearEndDate: '2027-06-30',
      externalApprovalDate: '2026-06-15',
      budgetLines: [
        {
          financialFundId: administrationFund.id,
          lineType: 'REVENUE',
          category: 'Admin Levy Contributions',
          plannedAmount: 10000,
        },
      ],
    });
    expect(res.status).toBe(409);
  });

  it('creates a real IMPORTED budget (DRAFT -> APPROVED -> ACTIVE) and a regular levy schedule from reviewer-confirmed lines', async () => {
    const owner = await registerAuOrg();
    const { session, property, administrationFundId, incomeAccountId } =
      await createActivatedSessionWithLevyIncomeAccount(owner.accessToken);

    const res = await confirmFinancialBudget(owner.accessToken, session.id, {
      financialYearStartDate: '2026-07-01',
      financialYearEndDate: '2027-06-30',
      externalApprovalDate: '2026-06-15',
      externalApprovalReference: 'AGM Minutes 2026-06-15',
      budgetLines: [
        {
          financialFundId: administrationFundId,
          lineType: 'REVENUE',
          category: 'Admin Levy Contributions',
          plannedAmount: 10000,
          accountId: incomeAccountId,
        },
      ],
      levySchedule: {
        financialFundId: administrationFundId,
        name: 'FY27 Admin Levy',
        installments: [
          { dueDate: '2026-07-01', amount: 5000 },
          { dueDate: '2027-01-01', amount: 5000 },
        ],
      },
    });

    expect(res.status).toBe(200);
    expect(res.body.budget.status).toBe('ACTIVE');
    expect(res.body.budget.source).toBe('IMPORTED');
    expect(res.body.levySchedule.totalAmount).toBe('10000.00');
    expect(res.body.levySchedule.financialFundId).toBe(administrationFundId);

    const budgetRow = await testPrisma.financialBudget.findUniqueOrThrow({ where: { id: res.body.budget.id } });
    expect(budgetRow.status).toBe('ACTIVE');
    expect(budgetRow.externalApprovalReference).toBe('AGM Minutes 2026-06-15');

    const scheduleRow = await testPrisma.levySchedule.findUniqueOrThrow({
      where: { id: res.body.levySchedule.id },
      include: { installments: true },
    });
    expect(scheduleRow.propertyId).toBe(property.id);
    expect(scheduleRow.financialBudgetId).toBe(res.body.budget.id);
    expect(scheduleRow.installments).toHaveLength(2);
  });

  it('creates the budget alone when no levySchedule is supplied — a reviewer may raise the levy separately later', async () => {
    const owner = await registerAuOrg();
    const { session, administrationFundId, incomeAccountId } =
      await createActivatedSessionWithLevyIncomeAccount(owner.accessToken);

    const res = await confirmFinancialBudget(owner.accessToken, session.id, {
      financialYearStartDate: '2026-07-01',
      financialYearEndDate: '2027-06-30',
      externalApprovalDate: '2026-06-15',
      budgetLines: [
        {
          financialFundId: administrationFundId,
          lineType: 'REVENUE',
          category: 'Admin Levy Contributions',
          plannedAmount: 10000,
          accountId: incomeAccountId,
        },
      ],
    });

    expect(res.status).toBe(200);
    expect(res.body.budget.status).toBe('ACTIVE');
    expect(res.body.levySchedule).toBeNull();

    const scheduleCount = await testPrisma.levySchedule.count({ where: { propertyId: res.body.budget.propertyId } });
    expect(scheduleCount).toBe(0);
  });

  it('rejects a levy schedule whose installments do not sum to the REVENUE line linked to the Levy Income account (422)', async () => {
    const owner = await registerAuOrg();
    const { session, administrationFundId, incomeAccountId } =
      await createActivatedSessionWithLevyIncomeAccount(owner.accessToken);

    const res = await confirmFinancialBudget(owner.accessToken, session.id, {
      financialYearStartDate: '2026-07-01',
      financialYearEndDate: '2027-06-30',
      externalApprovalDate: '2026-06-15',
      budgetLines: [
        {
          financialFundId: administrationFundId,
          lineType: 'REVENUE',
          category: 'Admin Levy Contributions',
          plannedAmount: 10000,
          accountId: incomeAccountId,
        },
      ],
      levySchedule: {
        financialFundId: administrationFundId,
        name: 'FY27 Admin Levy',
        installments: [{ dueDate: '2026-07-01', amount: 4000 }],
      },
    });

    expect(res.status).toBe(422);

    // The budget created before the levy-schedule step failed is left in
    // whatever state it reached (ACTIVE) — editable via the normal Budgets
    // feature, never silently rolled back (see the service's own doc
    // comment on why this orchestration isn't wrapped in one transaction).
    const budgets = await testPrisma.financialBudget.findMany({ where: { source: 'IMPORTED' } });
    expect(budgets).toHaveLength(1);
    expect(budgets[0]?.status).toBe('ACTIVE');
  });
});
