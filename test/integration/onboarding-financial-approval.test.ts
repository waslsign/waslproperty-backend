import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import { authHeader, createPlainUser, registerTestUser, residentAccessToken } from '../helpers/auth.js';

/**
 * Phase 5 — Reconciliation & Financial Approval Checkpoint. See
 * docs/architecture/onboarding-implementation-backlog.md's Phase 5 entry
 * (as amended) and this phase's plan for the confirmed design: the same
 * onboarding operator may submit AND approve (no different-person
 * requirement); the real gate is FinancialsService.getReconciliation at
 * submit/approve time, and a correction to previously-approved financial
 * data (through Financials OR the Accounts Payable module) reopens the
 * session.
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

async function enableStrata(accessToken: string, propertyId: string) {
  const res = await request(app)
    .post(`/api/v1/properties/${propertyId}/strata/enable`)
    .set(authHeader(accessToken))
    .send({ strataPlanNumber: 'SP90001' });
  expect(res.status).toBe(200);
}

async function setLots(accessToken: string, propertyId: string) {
  const res = await request(app)
    .put(`/api/v1/properties/${propertyId}/strata/lots`)
    .set(authHeader(accessToken))
    .send({
      lots: [
        { kind: 'new', name: 'Lot 1', code: 'L1', unitsOfEntitlement: 500 },
        { kind: 'new', name: 'Lot 2', code: 'L2', unitsOfEntitlement: 500 },
      ],
    });
  expect(res.status).toBe(200);
}

async function completeStrataSetup(accessToken: string, propertyId: string) {
  const res = await request(app).post(`/api/v1/properties/${propertyId}/strata/complete`).set(authHeader(accessToken));
  expect(res.status).toBe(200);
}

/** Links an onboarding session to an ALREADY-EXISTING, operationally
 * ACTIVE property via EXISTING_SCHEME_MIGRATION's "enrich an existing
 * property" pathway (OnboardingSessionService.create) — the only path
 * currently reachable for exercising this phase. A NEW_SCHEME session's
 * own confirm-scheme flow creates the property with `status: INACTIVE`
 * (Phase 3's deliberate operational isolation), and
 * FinancialsService.startSetup explicitly refuses to start on a
 * non-ACTIVE property — nothing in the codebase today flips that status
 * back to ACTIVE before this phase's own approval would need to exist, so
 * a NEW_SCHEME session can't reach financial setup at all yet. That's a
 * real cross-phase sequencing gap (flagged separately, not fixed here) —
 * this helper sidesteps it via the already-fully-supported
 * "migrate/enrich an existing property" case instead. */
async function createSessionForExistingProperty(accessToken: string) {
  const property = await createProperty(accessToken);
  await enableStrata(accessToken, property.id);
  await setLots(accessToken, property.id);
  await completeStrataSetup(accessToken, property.id);

  const res = await request(app)
    .post('/api/v1/onboarding-sessions')
    .set(authHeader(accessToken))
    .send({ type: 'EXISTING_SCHEME_MIGRATION', propertyId: property.id });
  expect(res.status).toBe(201);
  return { session: res.body as { id: string }, property };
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

async function createPropertyRoleToken(ownerAccessToken: string, organisationId: string, propertyId: string, role: string) {
  const user = await createPlainUser();
  await request(app)
    .post(`/api/v1/properties/${propertyId}/memberships`)
    .set(authHeader(ownerAccessToken))
    .send({ email: user.email, firstName: 'P', lastName: 'M', role });
  const contact = await testPrisma.propertyContact.findFirstOrThrow({ where: { organisationId, email: user.email } });
  return residentAccessToken(user.userId, organisationId, contact.id);
}

/** Drives a session through to a property with financial setup started —
 * up to (but not including) adding both funds + lot positions — so each
 * test controls exactly when `readyToActivate` flips true. */
async function createSessionReadyForFinancialSetup(accessToken: string) {
  const { session, property } = await createSessionForExistingProperty(accessToken);
  await startFinancialSetup(accessToken, property.id);
  return { session, property };
}

async function makeReconciliationPass(accessToken: string, propertyId: string) {
  await addFund(accessToken, propertyId, 'ADMINISTRATION');
  await addFund(accessToken, propertyId, 'CAPITAL_WORKS');
  const spaces = await testPrisma.space.findMany({ where: { propertyId, strataClassification: 'LOT' } });
  await setLotPositions(
    accessToken,
    propertyId,
    spaces.map((s) => ({ spaceId: s.id, amountOwing: 0, creditBalance: 0, asOfDate: '2026-10-01' })),
  );
  await confirmSuggestedPeriod(accessToken, propertyId);
}

describe('Phase 5 — Reconciliation & Financial Approval Checkpoint', () => {
  beforeEach(async () => {
    await resetDb();
  });

  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('rejects submission (422) with the reconciliation errors when the scheme is not yet reconciled', async () => {
    const owner = await registerAuOrg();
    const { session, property } = await createSessionReadyForFinancialSetup(owner.accessToken);
    // Neither fund nor lot positions added yet — reconciliation must fail.
    void property;

    const res = await submitForApproval(owner.accessToken, session.id);
    expect(res.status).toBe(422);
    expect(res.body.error.details.errors.length).toBeGreaterThan(0);
  });

  it('submits successfully once reconciliation passes, moving the session to AWAITING_FINANCIAL_APPROVAL', async () => {
    const owner = await registerAuOrg();
    const { session, property } = await createSessionReadyForFinancialSetup(owner.accessToken);
    await makeReconciliationPass(owner.accessToken, property.id);

    const res = await submitForApproval(owner.accessToken, session.id);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('AWAITING_FINANCIAL_APPROVAL');
    expect(res.body.financialApprovalSubmittedByUserId).toBe(owner.userId);
    expect(res.body.financialApprovalSubmittedAt).not.toBeNull();
  });

  it('rejects approval (409) while the session has never been submitted', async () => {
    const owner = await registerAuOrg();
    const { session } = await createSessionReadyForFinancialSetup(owner.accessToken);

    const res = await approveFinancial(owner.accessToken, session.id);
    expect(res.status).toBe(409);
  });

  it('approves successfully from AWAITING_FINANCIAL_APPROVAL, by the SAME user who submitted', async () => {
    const owner = await registerAuOrg();
    const { session, property } = await createSessionReadyForFinancialSetup(owner.accessToken);
    await makeReconciliationPass(owner.accessToken, property.id);
    await submitForApproval(owner.accessToken, session.id);

    const res = await approveFinancial(owner.accessToken, session.id);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('READY_TO_ACTIVATE');
    expect(res.body.financialApprovalApprovedByUserId).toBe(owner.userId);
    expect(res.body.financialApprovalSubmittedByUserId).toBe(owner.userId);
  });

  it('reopens an approved session when a later Financials correction is made (addFund)', async () => {
    const owner = await registerAuOrg();
    const { session, property } = await createSessionReadyForFinancialSetup(owner.accessToken);
    await makeReconciliationPass(owner.accessToken, property.id);
    await submitForApproval(owner.accessToken, session.id);
    await approveFinancial(owner.accessToken, session.id);

    await addFund(owner.accessToken, property.id, 'OTHER');

    const reopened = await testPrisma.onboardingSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(reopened.status).toBe('AWAITING_FINANCIAL_APPROVAL');
    expect(reopened.financialApprovalApprovedByUserId).toBeNull();
    expect(reopened.financialApprovalApprovedAt).toBeNull();
    expect(reopened.financialApprovalInvalidatedAt).not.toBeNull();
    // The submission stamp is preserved — only approval is cleared.
    expect(reopened.financialApprovalSubmittedByUserId).toBe(owner.userId);
  });

  it('is a no-op for a session that was only submitted, never approved', async () => {
    const owner = await registerAuOrg();
    const { session, property } = await createSessionReadyForFinancialSetup(owner.accessToken);
    await makeReconciliationPass(owner.accessToken, property.id);
    await submitForApproval(owner.accessToken, session.id);

    await addFund(owner.accessToken, property.id, 'OTHER');

    const stillAwaiting = await testPrisma.onboardingSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(stillAwaiting.status).toBe('AWAITING_FINANCIAL_APPROVAL');
    expect(stillAwaiting.financialApprovalInvalidatedAt).toBeNull();
    expect(stillAwaiting.financialApprovalSubmittedByUserId).toBe(owner.userId);
  });

  it('re-submitting while READY_TO_ACTIVATE drops it back to AWAITING_FINANCIAL_APPROVAL and refreshes the stamp', async () => {
    const owner = await registerAuOrg();
    const { session, property } = await createSessionReadyForFinancialSetup(owner.accessToken);
    await makeReconciliationPass(owner.accessToken, property.id);
    await submitForApproval(owner.accessToken, session.id);
    await approveFinancial(owner.accessToken, session.id);

    const resubmit = await submitForApproval(owner.accessToken, session.id);
    expect(resubmit.status).toBe(200);
    expect(resubmit.body.status).toBe('AWAITING_FINANCIAL_APPROVAL');
  });

  it('capability split: onboarding.manage alone can submit but not approve; adding onboarding.approve unlocks approval', async () => {
    const owner = await registerAuOrg();
    const { session, property } = await createSessionReadyForFinancialSetup(owner.accessToken);
    await makeReconciliationPass(owner.accessToken, property.id);

    const managerToken = await createPropertyRoleToken(owner.accessToken, owner.organisationId, property.id, 'PROPERTY_MANAGER');
    const manageOverride = await request(app)
      .put('/api/v1/organisations/me/role-permissions/PROPERTY_MANAGER')
      .set(authHeader(owner.accessToken))
      .send({ overrides: [{ capability: 'onboarding.manage', granted: true }] });
    expect(manageOverride.status).toBe(200);

    const submitRes = await submitForApproval(managerToken, session.id);
    expect(submitRes.status).toBe(200);

    const approveRejected = await approveFinancial(managerToken, session.id);
    expect(approveRejected.status).toBe(403);

    const approveOverride = await request(app)
      .put('/api/v1/organisations/me/role-permissions/PROPERTY_MANAGER')
      .set(authHeader(owner.accessToken))
      .send({ overrides: [{ capability: 'onboarding.approve', granted: true }] });
    expect(approveOverride.status).toBe(200);

    const approveRes = await approveFinancial(managerToken, session.id);
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.status).toBe('READY_TO_ACTIVATE');
  });

  it('a session in a different organisation is reported as 404, never leaking its existence', async () => {
    const owner = await registerAuOrg();
    const { session, property } = await createSessionReadyForFinancialSetup(owner.accessToken);
    await makeReconciliationPass(owner.accessToken, property.id);
    await submitForApproval(owner.accessToken, session.id);

    const stranger = await registerAuOrg();
    expect((await submitForApproval(stranger.accessToken, session.id)).status).toBe(404);
    expect((await approveFinancial(stranger.accessToken, session.id)).status).toBe(404);
  });

  it('invalidation fires from the Accounts Payable module too (SupplierOpeningPositionService.bulkSet)', async () => {
    const owner = await registerAuOrg();
    const { session, property } = await createSessionReadyForFinancialSetup(owner.accessToken);
    await makeReconciliationPass(owner.accessToken, property.id);
    await submitForApproval(owner.accessToken, session.id);
    await approveFinancial(owner.accessToken, session.id);

    const expenseAccount = await request(app)
      .post(`/api/v1/properties/${property.id}/financials/accounts`)
      .set(authHeader(owner.accessToken))
      .send({ code: '500000', name: 'Repairs', classification: 'EXPENSE' });
    expect(expenseAccount.status).toBe(201);
    const funds = await testPrisma.financialFund.findMany({ where: { propertyId: property.id } });
    const adminFund = funds.find((f) => f.fundType === 'ADMINISTRATION')!;

    const bulkSet = await request(app)
      .put(`/api/v1/properties/${property.id}/financials/accounts-payable/opening-positions`)
      .set(authHeader(owner.accessToken))
      .send({
        positions: [
          {
            expenseAccountId: expenseAccount.body.id,
            financialFundId: adminFund.id,
            amount: 250,
            asOfDate: '2026-09-30',
            referenceNote: 'Aggregate payable with no invoice-level detail',
          },
        ],
      });
    expect(bulkSet.status).toBe(200);

    const reopened = await testPrisma.onboardingSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(reopened.status).toBe('AWAITING_FINANCIAL_APPROVAL');
    expect(reopened.financialApprovalApprovedByUserId).toBeNull();
  });
});
