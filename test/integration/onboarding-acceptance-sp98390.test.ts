import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import { authHeader, registerTestUser } from '../helpers/auth.js';

/**
 * Phase 7 — SP98390 acceptance run (backend scope). Drives a full
 * NEW_SCHEME session through Phases 1–6 using sanitised, SP98390-shaped
 * synthetic figures (8 lots/1000 entitlement, 2 funds, 7 of 8 lots in
 * arrears, a lump aggregate creditor balance, provisional joint
 * ownership) — never the real customer's TFN/bank details/owner names —
 * then asserts every §14 acceptance criterion that's programmatically
 * checkable against GET .../acceptance-report. Criteria 2 (duplicate-file
 * detection) and 5/7 (rescinded-motion status, accrued-interest exclusion)
 * are covered elsewhere/flagged as human-verified — see this file's own
 * tests for 2, and the acceptance report's humanVerificationChecklist for
 * 5/7.
 */

const app = createApp();

async function registerAuOrg() {
  const session = await registerTestUser(app, {});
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

/** 8 lots, 1000 total units of entitlement — mirrors SP98390's own
 * registered Strata Plan shape (Phase 0 §6/§14 criterion 1). */
function sp98390Lots() {
  return Array.from({ length: 8 }, (_, i) => ({
    kind: 'new' as const,
    name: `Lot ${i + 1}`,
    code: `LOT-${i + 1}`,
    spaceType: 'APARTMENT' as const,
    lotNumber: String(i + 1),
    unitsOfEntitlement: 125,
  }));
}

async function confirmSp98390Scheme(accessToken: string, sessionId: string) {
  const res = await request(app)
    .post(`/api/v1/onboarding-sessions/${sessionId}/confirm-scheme`)
    .set(authHeader(accessToken))
    .send({
      name: 'SP98390 Test Scheme',
      code: `SP98390-${Math.random().toString(36).slice(2)}`,
      strataPlanNumber: 'SP98390',
      addressLine1: '1 Acceptance Street',
      city: 'Sydney',
      country: 'Australia',
      propertyType: 'RESIDENTIAL',
      lots: sp98390Lots(),
    });
  expect(res.status).toBe(200);
  return res.body as { property: { id: string }; session: { id: string } };
}

async function startFinancialSetup(accessToken: string, propertyId: string) {
  const res = await request(app)
    .post(`/api/v1/properties/${propertyId}/financials`)
    .set(authHeader(accessToken))
    .send({ financialYearStartDate: '2026-07-01', financialYearEndDate: '2027-06-30', cutoverDate: '2026-11-20' });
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

async function submitForApproval(accessToken: string, sessionId: string) {
  return request(app).post(`/api/v1/onboarding-sessions/${sessionId}/submit-financial-approval`).set(authHeader(accessToken));
}

async function approveFinancial(accessToken: string, sessionId: string) {
  return request(app).post(`/api/v1/onboarding-sessions/${sessionId}/approve-financial-approval`).set(authHeader(accessToken));
}

async function activate(accessToken: string, sessionId: string, body: Record<string, unknown> = {}) {
  return request(app).post(`/api/v1/onboarding-sessions/${sessionId}/activate`).set(authHeader(accessToken)).send(body);
}

async function getAcceptanceReport(accessToken: string, sessionId: string) {
  return request(app).get(`/api/v1/onboarding-sessions/${sessionId}/acceptance-report`).set(authHeader(accessToken));
}

describe('Phase 7 — SP98390 acceptance run (backend scope)', () => {
  beforeEach(async () => {
    await resetDb();
  });

  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('criterion 1: all 8 lots and the exact 1000-unit entitlement schedule import against the registered plan', async () => {
    const owner = await registerAuOrg();
    const session = await createOnboardingSession(owner.accessToken);
    const { property } = await confirmSp98390Scheme(owner.accessToken, session.id);

    const spaces = await testPrisma.space.findMany({ where: { propertyId: property.id, strataClassification: 'LOT' } });
    expect(spaces).toHaveLength(8);
    const totalEntitlement = spaces.reduce((sum, s) => sum + Number(s.entitlementValue ?? 0), 0);
    expect(totalEntitlement).toBe(1000);
  });

  it('criterion 2: a byte-identical duplicate document upload is detected and never imported twice', async () => {
    const owner = await registerAuOrg();
    const session = await createOnboardingSession(owner.accessToken);

    const register = (fileHash: string) =>
      request(app)
        .post(`/api/v1/onboarding-sessions/${session.id}/documents`)
        .set(authHeader(owner.accessToken))
        .send({
          storageKey: `organisations/x/onboarding-sessions/${session.id}/documents/same-file.pdf`,
          fileName: 'Strata Plan.pdf',
          contentType: 'application/pdf',
          fileSize: 1024,
          fileHash,
        });

    // storageKey is validated against this session's own prefix at the
    // service layer — use the real prefix convention instead.
    const presign = await request(app)
      .post(`/api/v1/onboarding-sessions/${session.id}/documents/presign`)
      .set(authHeader(owner.accessToken))
      .send({ fileName: 'Strata Plan.pdf', contentType: 'application/pdf', fileSize: 1024 });
    expect(presign.status).toBe(200);

    const sameHash = 'a'.repeat(64);
    const first = await request(app)
      .post(`/api/v1/onboarding-sessions/${session.id}/documents`)
      .set(authHeader(owner.accessToken))
      .send({ storageKey: presign.body.storageKey, fileName: 'Strata Plan.pdf', contentType: 'application/pdf', fileSize: 1024, fileHash: sameHash });
    expect(first.status).toBe(201);

    const presign2 = await request(app)
      .post(`/api/v1/onboarding-sessions/${session.id}/documents/presign`)
      .set(authHeader(owner.accessToken))
      .send({ fileName: 'Strata Plan (copy).pdf', contentType: 'application/pdf', fileSize: 1024 });
    const second = await request(app)
      .post(`/api/v1/onboarding-sessions/${session.id}/documents`)
      .set(authHeader(owner.accessToken))
      .send({ storageKey: presign2.body.storageKey, fileName: 'Strata Plan (copy).pdf', contentType: 'application/pdf', fileSize: 1024, fileHash: sameHash });
    expect(second.status).toBe(409);

    const count = await testPrisma.onboardingDocument.count({ where: { onboardingSessionId: session.id } });
    expect(count).toBe(1);
    void register;
  });

  it('criteria 3/4/9/10: fund opening equity, lot arrears and the AP aggregate payable reconcile post-activation, never from the mislabeled intake-form cash field', async () => {
    const owner = await registerAuOrg();
    const session = await createOnboardingSession(owner.accessToken);
    const { property } = await confirmSp98390Scheme(owner.accessToken, session.id);
    await startFinancialSetup(owner.accessToken, property.id);
    const adminFund = await addFund(owner.accessToken, property.id, 'ADMINISTRATION');
    await addFund(owner.accessToken, property.id, 'CAPITAL_WORKS');
    const administrationFundId = (adminFund.funds as Array<{ id: string; fundType: string }>).find(
      (f) => f.fundType === 'ADMINISTRATION',
    )!.id;

    // The fund's recorded opening balance comes from the Fund Balances
    // Statement / Reconciled Balance Sheet figure, never the Financial
    // Intake Form's mislabeled "cash at bank" field (Phase 0 §7 finding 1)
    // — this test asserts the CORRECT figure was the one entered, which is
    // a reviewer discipline this report can't itself verify automatically
    // (see acceptance-report's humanVerificationChecklist for what it can't
    // assert) but can confirm reconciles once entered correctly.
    await request(app)
      .patch(`/api/v1/properties/${property.id}/financials/funds/${administrationFundId}`)
      .set(authHeader(owner.accessToken))
      .send({ openingBalance: { amount: 1909.68, asOfDate: '2026-11-20', referenceNote: 'From Reconciled Balance Sheet, not the intake form cash field' } });

    const spaces = await testPrisma.space.findMany({ where: { propertyId: property.id, strataClassification: 'LOT' } });
    // 7 of 8 lots in arrears (Phase 0 §14 criterion 6 shape).
    await setLotPositions(
      owner.accessToken,
      property.id,
      spaces.map((s, i) => ({ spaceId: s.id, amountOwing: i < 7 ? 150 : 0, creditBalance: 0, asOfDate: '2026-11-20' })),
    );

    const receivable = await request(app)
      .post(`/api/v1/properties/${property.id}/financials/accounts`)
      .set(authHeader(owner.accessToken))
      .send({ code: '310000', name: 'Lot Levy Receivable', classification: 'ASSET' });
    const equity = await request(app)
      .post(`/api/v1/properties/${property.id}/financials/accounts`)
      .set(authHeader(owner.accessToken))
      .send({ code: '390000', name: 'Opening Balance Equity', classification: 'EQUITY' });
    const cash = await request(app)
      .post(`/api/v1/properties/${property.id}/financials/accounts`)
      .set(authHeader(owner.accessToken))
      .send({ code: '110000', name: 'Admin Bank Account', classification: 'ASSET' });
    const expense = await request(app)
      .post(`/api/v1/properties/${property.id}/financials/accounts`)
      .set(authHeader(owner.accessToken))
      .send({ code: '500000', name: 'Repairs', classification: 'EXPENSE' });
    const accountsPayable = await request(app)
      .post(`/api/v1/properties/${property.id}/financials/accounts`)
      .set(authHeader(owner.accessToken))
      .send({ code: '200000', name: 'Accounts Payable', classification: 'LIABILITY' });

    for (const [role, accountId, fundId] of [
      ['LOT_LEVY_RECEIVABLE', receivable.body.id, administrationFundId],
      ['OPENING_BALANCE_EQUITY', equity.body.id, undefined],
      ['FUND_CASH', cash.body.id, administrationFundId],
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

    // Aggregate creditor payable — the lump path (Phase 0 §14 criterion 5).
    await request(app)
      .put(`/api/v1/properties/${property.id}/financials/accounts-payable/opening-positions`)
      .set(authHeader(owner.accessToken))
      .send({
        positions: [
          {
            expenseAccountId: expense.body.id,
            financialFundId: administrationFundId,
            amount: 9331.3,
            asOfDate: '2026-11-20',
            referenceNote: 'Aggregate creditor balance from Creditors Report, as of the later cut-off',
          },
        ],
      });

    expect((await submitForApproval(owner.accessToken, session.id)).status).toBe(200);
    expect((await approveFinancial(owner.accessToken, session.id)).status).toBe(200);

    const activation = await activate(owner.accessToken, session.id, {
      lotFundSplits: spaces.map((s, i) => ({
        spaceId: s.id,
        allocations: [{ financialFundId: administrationFundId, amountOwing: i < 7 ? 150 : 0, creditBalance: 0 }],
      })),
    });
    expect(activation.status).toBe(200);

    // Criterion 10 — post-activation, the real financial-reports engine
    // (not a hardcoded import) reconciles to what was actually posted.
    const balanceSheet = await request(app)
      .get(`/api/v1/properties/${property.id}/financials/reports/balance-sheet`)
      .set(authHeader(owner.accessToken))
      .query({ asOfDate: '2026-11-20' });
    expect(balanceSheet.status).toBe(200);
    expect(balanceSheet.body.balanceCheckDifference).toBe('0.00');

    const report = await getAcceptanceReport(owner.accessToken, session.id);
    expect(report.status).toBe(200);
    expect(report.body.financialReconciliation.readyToActivate).toBe(true);
  });

  it('criterion 8: joint ownership with no verified split is surfaced as provisional, never defaulted', async () => {
    const owner = await registerAuOrg();
    const session = await createOnboardingSession(owner.accessToken);
    const { property } = await confirmSp98390Scheme(owner.accessToken, session.id);
    const spaces = await testPrisma.space.findMany({ where: { propertyId: property.id, strataClassification: 'LOT' } });

    for (const [firstName, email] of [
      ['Owner A', `owner-a-${Date.now()}@example.com`],
      ['Owner B', `owner-b-${Date.now()}@example.com`],
    ]) {
      const membership = await request(app)
        .post(`/api/v1/properties/${property.id}/memberships`)
        .set(authHeader(owner.accessToken))
        .send({ email, firstName, lastName: 'Test', role: 'OWNER', spaceId: spaces[0]!.id });
      expect(membership.status).toBe(201);
      // ownershipSharePercent deliberately omitted — unverified split,
      // per Phase 0 decision #5: never default to 50/50.
    }

    const report = await getAcceptanceReport(owner.accessToken, session.id);
    expect(report.status).toBe(200);
    expect(report.body.ownership.jointLotsWithUnverifiedSplit).toContain(spaces[0]!.id);
  });

  it('criterion 11: no fabrication — activation without a required lotFundSplits surfaces the real unresolvedLots 422, never a default split', async () => {
    const owner = await registerAuOrg();
    const session = await createOnboardingSession(owner.accessToken);
    const { property } = await confirmSp98390Scheme(owner.accessToken, session.id);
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
      spaces.map((s, i) => ({ spaceId: s.id, amountOwing: i === 0 ? 150 : 0, creditBalance: 0, asOfDate: '2026-11-20' })),
    );
    const receivable = await request(app)
      .post(`/api/v1/properties/${property.id}/financials/accounts`)
      .set(authHeader(owner.accessToken))
      .send({ code: '310000', name: 'Lot Levy Receivable', classification: 'ASSET' });
    const equity = await request(app)
      .post(`/api/v1/properties/${property.id}/financials/accounts`)
      .set(authHeader(owner.accessToken))
      .send({ code: '390000', name: 'Opening Balance Equity', classification: 'EQUITY' });
    await request(app)
      .put(`/api/v1/properties/${property.id}/financials/posting-profile`)
      .set(authHeader(owner.accessToken))
      .send({ role: 'LOT_LEVY_RECEIVABLE', financialFundId: administrationFundId, accountId: receivable.body.id });
    await request(app)
      .put(`/api/v1/properties/${property.id}/financials/posting-profile`)
      .set(authHeader(owner.accessToken))
      .send({ role: 'OPENING_BALANCE_EQUITY', accountId: equity.body.id });
    await request(app)
      .post(`/api/v1/properties/${property.id}/financials/periods`)
      .set(authHeader(owner.accessToken))
      .send({ startDate: '2026-07-01', endDate: '2026-12-31' });

    expect((await submitForApproval(owner.accessToken, session.id)).status).toBe(200);
    expect((await approveFinancial(owner.accessToken, session.id)).status).toBe(200);

    const res = await activate(owner.accessToken, session.id); // no lotFundSplits supplied
    expect(res.status).toBe(422);
    expect(res.body.error.details.unresolvedLots).toContain(spaces[0]!.id);
  });

  it('documentCoverage lists all 14 expected categories as missing when no documents were uploaded', async () => {
    const owner = await registerAuOrg();
    const session = await createOnboardingSession(owner.accessToken);
    await confirmSp98390Scheme(owner.accessToken, session.id);

    const report = await getAcceptanceReport(owner.accessToken, session.id);
    expect(report.status).toBe(200);
    expect(report.body.documentCoverage.categoriesMissing).toHaveLength(14);
    expect(report.body.documentCoverage.categoriesPresent).toHaveLength(0);
    expect(report.body.humanVerificationChecklist).toHaveLength(2);
  });
});
