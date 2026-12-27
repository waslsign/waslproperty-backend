import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Prisma } from '@prisma/client';
import { createApp } from '../../src/app.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import { authHeader, registerTestUser, residentAccessToken } from '../helpers/auth.js';

/**
 * M5 — security fix regression suite for the approval-policy revision
 * bypass: QuotesService.reviseQuote() used to leave a revised quote's
 * workflowMode/requiredWorkflowMode/approvalPolicySnapshot entirely unset
 * (schema default null), which silently dropped any committee-approval
 * requirement the organisation's Approval & Acceptance policy mandated —
 * a revised quote could be approved by a single actor even when the
 * original (and the policy, freshly evaluated) both say otherwise.
 *
 * Covers the twelve regression scenarios (A-L) required by the fix
 * directive, plus the two related defensive-enforcement gaps found and
 * closed alongside the root cause: SIGNATURE_ONLY silently bypassing a
 * committee requirement in setWorkflowMode(), and the Work Order READY
 * release gate being a no-op when a committee decision was required but no
 * CommitteeApprovalRequest row was ever created for the current quote.
 *
 * Test D (AI extraction promotion) lives in quote-extraction.test.ts
 * instead, next to its existing AI-mocking scaffolding.
 */

const app = createApp();

const validProperty = {
  name: 'Marina Heights',
  code: 'MARINA-HT',
  addressLine1: '1 Marina Blvd',
  city: 'Dubai',
  country: 'UAE',
  propertyType: 'MIXED_USE',
};

async function setupPropertyAndRequest(accessToken: string) {
  const propertyRes = await request(app).post('/api/v1/properties').set(authHeader(accessToken)).send(validProperty);
  const requestRes = await request(app)
    .post('/api/v1/maintenance-requests')
    .set(authHeader(accessToken))
    .send({
      title: 'Lobby roof repair',
      description: 'Water ingress through the lobby roof after storm damage.',
      category: 'STRUCTURAL',
      priority: 'HIGH',
      propertyId: propertyRes.body.id,
    });
  return {
    propertyId: propertyRes.body.id as string,
    maintenanceRequestId: requestRes.body.id as string,
  };
}

async function createContractor(accessToken: string, name = 'Acme Roofing') {
  const res = await request(app)
    .post('/api/v1/contractors')
    .set(authHeader(accessToken))
    .send({
      name,
      email: `ops+${Date.now()}-${Math.random().toString(36).slice(2)}@acmeroofing.com`,
      tradeTypes: ['ROOFING'],
    });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

async function setOrgPolicy(accessToken: string, rules: Record<string, unknown>[], currencyCode = 'AUD') {
  const res = await request(app)
    .put('/api/v1/organisations/me/approval-policy')
    .set(authHeader(accessToken))
    .send({ currencyCode, enabled: true, rules });
  expect(res.status).toBe(200);
}

async function setPropertyPolicy(
  accessToken: string,
  propertyId: string,
  rules: Record<string, unknown>[],
  currencyCode = 'AUD',
) {
  const res = await request(app)
    .put(`/api/v1/properties/${propertyId}/approval-policy`)
    .set(authHeader(accessToken))
    .send({ currencyCode, enabled: true, rules });
  expect(res.status).toBe(200);
  return res;
}

/** A synthetic Direct Work governing quote, created the same way the rest
 * of the suite already does (patch cost then contractor — see
 * maybeCreateDirectWorkQuote) — already SUBMITTED and revisable the moment
 * both exist, with no separate submit() call needed. */
async function setUpGoverningQuote(
  accessToken: string,
  maintenanceRequestId: string,
  contractorId: string,
  amount: number,
) {
  const workOrderRes = await request(app)
    .post('/api/v1/work-orders')
    .set(authHeader(accessToken))
    .send({ maintenanceRequestId, title: 'Repair roof', description: 'Replace membrane.', priority: 'HIGH' });
  const workOrderId = workOrderRes.body.id as string;

  await request(app)
    .patch(`/api/v1/work-orders/${workOrderId}/cost`)
    .set(authHeader(accessToken))
    .send({ estimatedCost: amount });
  await request(app)
    .patch(`/api/v1/work-orders/${workOrderId}/contractor`)
    .set(authHeader(accessToken))
    .send({ contractorId });

  const quote = await testPrisma.contractorQuote.findFirstOrThrow({ where: { workOrderId } });
  // Created REQUESTED (awaiting its first response) — submit so it reaches
  // a revisable status (reviseQuote refuses REQUESTED, matching M4 §7's
  // "a quote still awaiting its first response uses the plain submit
  // action instead" rule). Amount is already set, so an empty body suffices.
  const submitRes = await request(app)
    .patch(`/api/v1/quotes/${quote.id}/submit`)
    .set(authHeader(accessToken))
    .send({});
  expect(submitRes.status).toBe(200);
  return { workOrderId, quoteId: quote.id };
}

async function confirmWorkflowMode(accessToken: string, quoteId: string, workflowMode: string) {
  return request(app)
    .patch(`/api/v1/quotes/${quoteId}/workflow-mode`)
    .set(authHeader(accessToken))
    .send({ workflowMode });
}

async function reviseQuote(accessToken: string, quoteId: string, amount: number, extra: Record<string, unknown> = {}) {
  return request(app)
    .post(`/api/v1/quotes/${quoteId}/revise`)
    .set(authHeader(accessToken))
    .send({ amount, ...extra });
}

async function approveQuote(accessToken: string, quoteId: string) {
  return request(app).post(`/api/v1/quotes/${quoteId}/approve`).set(authHeader(accessToken));
}

async function addCommitteeMember(accessToken: string, propertyId: string) {
  const email = `committee+${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
  const res = await request(app)
    .post(`/api/v1/properties/${propertyId}/memberships`)
    .set(authHeader(accessToken))
    .send({ email, firstName: 'Committee', lastName: 'Member', role: 'COMMITTEE_MEMBER' });
  expect(res.status).toBe(201);
  return { userId: res.body.contact.userId as string, contactId: res.body.contactId as string };
}

async function submitForCommittee(accessToken: string, maintenanceRequestId: string, scopeDescription = 'Replace storm-damaged lobby roof membrane.') {
  return request(app)
    .post(`/api/v1/maintenance-requests/${maintenanceRequestId}/committee-approval-requests`)
    .set(authHeader(accessToken))
    .send({ scopeDescription });
}

async function decide(token: string, committeeRequestId: string, body: Record<string, unknown>) {
  return request(app)
    .post(`/api/v1/committee/approval-requests/${committeeRequestId}/decide`)
    .set(authHeader(token))
    .send(body);
}

async function releaseWorkOrder(accessToken: string, workOrderId: string) {
  return request(app)
    .patch(`/api/v1/work-orders/${workOrderId}/status`)
    .set(authHeader(accessToken))
    .send({ status: 'READY' });
}

/** Full strata + financial setup needed for a budget-line-backed
 * maintenance request, mirroring budget-availability.test.ts's and
 * work-order-variation-committee.test.ts's own identical scaffolding. */
async function setUpBudgetLine(accessToken: string, propertyId: string, plannedAmount: number) {
  await request(app)
    .post(`/api/v1/properties/${propertyId}/strata/enable`)
    .set(authHeader(accessToken))
    .send({ strataPlanNumber: 'SP90001' });
  const lotsRes = await request(app)
    .put(`/api/v1/properties/${propertyId}/strata/lots`)
    .set(authHeader(accessToken))
    .send({ lots: [{ kind: 'new', name: 'Lot 1', code: 'L1', unitsOfEntitlement: 100 }] });
  await request(app).post(`/api/v1/properties/${propertyId}/strata/complete`).set(authHeader(accessToken));

  await request(app)
    .post(`/api/v1/properties/${propertyId}/financials`)
    .set(authHeader(accessToken))
    .send({ financialYearStartDate: '2026-07-01', financialYearEndDate: '2027-06-30', cutoverDate: '2026-10-01' });
  await request(app)
    .post(`/api/v1/properties/${propertyId}/financials/funds`)
    .set(authHeader(accessToken))
    .send({ fundType: 'ADMINISTRATION' });
  const fundsRes = await request(app)
    .post(`/api/v1/properties/${propertyId}/financials/funds`)
    .set(authHeader(accessToken))
    .send({ fundType: 'CAPITAL_WORKS' });
  const administrationFundId = (fundsRes.body.funds as Array<{ id: string; fundType: string }>).find(
    (f) => f.fundType === 'ADMINISTRATION',
  )!.id;

  const lots = lotsRes.body.lots as Array<{ spaceId: string }>;
  await request(app)
    .put(`/api/v1/properties/${propertyId}/financials/lot-positions`)
    .set(authHeader(accessToken))
    .send({ positions: [{ spaceId: lots[0]!.spaceId, amountOwing: 0, creditBalance: 0, asOfDate: '2026-10-01' }] });

  const expenseRes = await request(app)
    .post(`/api/v1/properties/${propertyId}/financials/accounts`)
    .set(authHeader(accessToken))
    .send({ code: '500000', name: 'Repairs & Maintenance', classification: 'EXPENSE' });
  const expenseId = expenseRes.body.id as string;

  await request(app)
    .post(`/api/v1/properties/${propertyId}/financials/periods`)
    .set(authHeader(accessToken))
    .send({ startDate: '2026-07-01', endDate: '2026-12-31' });
  await request(app).post(`/api/v1/properties/${propertyId}/financials/activate`).set(authHeader(accessToken));

  const budgetRes = await request(app)
    .post(`/api/v1/properties/${propertyId}/financials/budgets`)
    .set(authHeader(accessToken))
    .send({ financialYearStartDate: '2026-07-01', financialYearEndDate: '2027-06-30' });
  const budgetId = budgetRes.body.id as string;
  const lineRes = await request(app)
    .post(`/api/v1/properties/${propertyId}/financials/budgets/${budgetId}/lines`)
    .set(authHeader(accessToken))
    .send({ financialFundId: administrationFundId, accountId: expenseId, category: 'Repairs', plannedAmount });
  const lineId = (lineRes.body.lines as Array<{ id: string; accountId: string | null }>).find(
    (l) => l.accountId === expenseId,
  )!.id;
  await request(app).post(`/api/v1/properties/${propertyId}/financials/budgets/${budgetId}/approve`).set(authHeader(accessToken));
  await request(app).post(`/api/v1/properties/${propertyId}/financials/budgets/${budgetId}/activate`).set(authHeader(accessToken));

  return { lineId };
}

describe('M5 — security fix: approval-policy revision bypass', () => {
  beforeEach(async () => {
    await resetDb();
  });

  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('(A) a quotation requiring committee approval is revised — the revision still requires committee approval', async () => {
    const owner = await registerTestUser(app);
    const { maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    await setOrgPolicy(owner.accessToken, [
      { maxAmount: null, workflowMode: 'APPROVAL_ONLY', requiresCommittee: true, requiredApprovalCount: 1 },
    ]);
    const contractorId = await createContractor(owner.accessToken);
    const { quoteId } = await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 50000);

    const originalQuote = await testPrisma.contractorQuote.findUniqueOrThrow({ where: { id: quoteId } });
    expect(
      (originalQuote.approvalPolicySnapshot as { committeeApprovalRequired?: boolean } | null)?.committeeApprovalRequired,
    ).toBe(true);

    const reviseRes = await reviseQuote(owner.accessToken, quoteId, 65000, { description: 'Revised scope' });
    expect(reviseRes.status).toBe(201);
    const revisedQuote = await testPrisma.contractorQuote.findUniqueOrThrow({ where: { id: reviseRes.body.id as string } });
    expect(revisedQuote.requiredWorkflowMode).toBe('APPROVAL_ONLY');
    expect(revisedQuote.approvalPolicySnapshot).not.toBeNull();
    expect(
      (revisedQuote.approvalPolicySnapshot as { committeeApprovalRequired?: boolean }).committeeApprovalRequired,
    ).toBe(true);
  });

  it('(B) a quotation originally within delegated authority is revised above the threshold — committee approval becomes mandatory', async () => {
    const owner = await registerTestUser(app);
    const { maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    await setOrgPolicy(owner.accessToken, [
      {
        maxAmount: null,
        workflowMode: 'APPROVAL_ONLY',
        requiresCommittee: true,
        requiredApprovalCount: 1,
        delegatedAuthorityLimit: 10000,
      },
    ]);
    const contractorId = await createContractor(owner.accessToken);
    const { quoteId } = await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 5000);

    const originalQuote = await testPrisma.contractorQuote.findUniqueOrThrow({ where: { id: quoteId } });
    const originalSnapshot = originalQuote.approvalPolicySnapshot as {
      committeeApprovalRequired?: boolean;
      delegatedAuthorityApplies?: boolean;
    };
    expect(originalSnapshot.delegatedAuthorityApplies).toBe(true);
    expect(originalSnapshot.committeeApprovalRequired).toBe(false);

    const reviseRes = await reviseQuote(owner.accessToken, quoteId, 50000);
    expect(reviseRes.status).toBe(201);
    const revisedQuote = await testPrisma.contractorQuote.findUniqueOrThrow({ where: { id: reviseRes.body.id as string } });
    const revisedSnapshot = revisedQuote.approvalPolicySnapshot as {
      committeeApprovalRequired?: boolean;
      delegatedAuthorityApplies?: boolean;
    };
    expect(revisedSnapshot.delegatedAuthorityApplies).toBe(false);
    expect(revisedSnapshot.committeeApprovalRequired).toBe(true);
  });

  it('(C) a revision that changes budget impact triggers the applicable over-budget approval requirement', async () => {
    const owner = await registerTestUser(app);
    // Strata/financials are an Australian-jurisdiction feature — needs the
    // organisation's countryCode set and an Australian property, mirroring
    // work-order-variation-committee.test.ts's own identical scaffolding.
    await request(app).patch('/api/v1/organisations/me').set(authHeader(owner.accessToken)).send({ countryCode: 'AU' });
    const propertyRes = await request(app)
      .post('/api/v1/properties')
      .set(authHeader(owner.accessToken))
      .send({
        name: 'Darling Harbour Towers',
        code: `STRATA-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        addressLine1: '88 Harbour Street',
        city: 'Sydney',
        state: 'NSW',
        country: 'Australia',
        propertyType: 'RESIDENTIAL',
      });
    const propertyId = propertyRes.body.id as string;
    const { lineId } = await setUpBudgetLine(owner.accessToken, propertyId, 10000);

    const requestRes = await request(app)
      .post('/api/v1/maintenance-requests')
      .set(authHeader(owner.accessToken))
      .send({ propertyId, title: 'Fix the lift', description: 'Lift is stuck.', category: 'STRUCTURAL', priority: 'HIGH' });
    const maintenanceRequestId = requestRes.body.id as string;
    await request(app)
      .patch(`/api/v1/maintenance-requests/${maintenanceRequestId}/financial-allocation`)
      .set(authHeader(owner.accessToken))
      .send({ financialBudgetLineId: lineId });

    await setOrgPolicy(owner.accessToken, [
      { maxAmount: null, workflowMode: 'APPROVAL_ONLY', requiresCommittee: false, overBudgetRequiresCommittee: true },
    ]);

    const contractorId = await createContractor(owner.accessToken);
    const { quoteId } = await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 8000);
    const originalQuote = await testPrisma.contractorQuote.findUniqueOrThrow({ where: { id: quoteId } });
    const originalSnapshot = originalQuote.approvalPolicySnapshot as {
      overBudgetTriggeredCommittee?: boolean;
      committeeApprovalRequired?: boolean;
    };
    expect(originalSnapshot.overBudgetTriggeredCommittee).toBe(false);
    expect(originalSnapshot.committeeApprovalRequired).toBe(false);

    // Revised to 15,000 — exceeds the 10,000 planned budget line.
    const reviseRes = await reviseQuote(owner.accessToken, quoteId, 15000);
    expect(reviseRes.status).toBe(201);
    const revisedQuote = await testPrisma.contractorQuote.findUniqueOrThrow({ where: { id: reviseRes.body.id as string } });
    const revisedSnapshot = revisedQuote.approvalPolicySnapshot as {
      overBudgetTriggeredCommittee?: boolean;
      committeeApprovalRequired?: boolean;
    };
    expect(revisedSnapshot.overBudgetTriggeredCommittee).toBe(true);
    expect(revisedSnapshot.committeeApprovalRequired).toBe(true);
  });

  it('(E) a direct single-actor approve() attempt against a committee-required REVISED quote is rejected server-side', async () => {
    const owner = await registerTestUser(app);
    const { maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    await setOrgPolicy(owner.accessToken, [
      { maxAmount: null, workflowMode: 'APPROVAL_ONLY', requiresCommittee: true, requiredApprovalCount: 1 },
    ]);
    const contractorId = await createContractor(owner.accessToken);
    const { quoteId } = await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 50000);

    const reviseRes = await reviseQuote(owner.accessToken, quoteId, 65000);
    expect(reviseRes.status).toBe(201);
    const revisedQuoteId = reviseRes.body.id as string;

    const confirmRes = await confirmWorkflowMode(owner.accessToken, revisedQuoteId, 'APPROVAL_ONLY');
    expect(confirmRes.status).toBe(200);

    const directApprove = await approveQuote(owner.accessToken, revisedQuoteId);
    expect(directApprove.status).toBe(409);
    expect(directApprove.body.error.message).toMatch(/committee approval/i);

    const revisedQuote = await testPrisma.contractorQuote.findUniqueOrThrow({ where: { id: revisedQuoteId } });
    expect(revisedQuote.status).not.toBe('APPROVED');
  });

  it('(F) SIGNATURE_ONLY cannot be selected to bypass a committee requirement', async () => {
    const owner = await registerTestUser(app);
    const { maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    await setOrgPolicy(owner.accessToken, [
      { maxAmount: null, workflowMode: 'SIGNATURE_ONLY', requiresCommittee: true, requiredApprovalCount: 1 },
    ]);
    const contractorId = await createContractor(owner.accessToken);
    const { quoteId } = await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 50000);

    const attempt = await confirmWorkflowMode(owner.accessToken, quoteId, 'SIGNATURE_ONLY');
    expect(attempt.status).toBe(409);
    expect(attempt.body.error.message).toMatch(/committee/i);

    const quote = await testPrisma.contractorQuote.findUniqueOrThrow({ where: { id: quoteId } });
    expect(quote.signatureStatus).toBeNull();
    expect(quote.waslSignAgreementId).toBeNull();

    // APPROVAL_THEN_SIGNATURE remains available — it routes through
    // approve()'s existing committee block before any signing starts.
    const confirmStronger = await confirmWorkflowMode(owner.accessToken, quoteId, 'APPROVAL_THEN_SIGNATURE');
    expect(confirmStronger.status).toBe(200);
    const directApprove = await approveQuote(owner.accessToken, quoteId);
    expect(directApprove.status).toBe(409);
  });

  it('(G) a quote with a deliberately-null approvalPolicySnapshot cannot be approved directly, and the work order release gate blocks release with no committee request at all', async () => {
    const owner = await registerTestUser(app);
    const { propertyId, maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    await setOrgPolicy(owner.accessToken, [
      { maxAmount: null, workflowMode: 'APPROVAL_ONLY', requiresCommittee: true, requiredApprovalCount: 1 },
    ]);
    const contractorId = await createContractor(owner.accessToken);
    const { workOrderId, quoteId } = await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 50000);

    // Simulate a quote that slipped through some other chokepoint without
    // ever resolving its Approval & Acceptance requirement (exactly the
    // pre-fix reviseQuote() bug) — a raw update bypassing every service.
    await testPrisma.contractorQuote.update({
      where: { id: quoteId },
      data: { workflowMode: null, requiredWorkflowMode: null, approvalPolicySnapshot: Prisma.JsonNull },
    });
    const corrupted = await testPrisma.contractorQuote.findUniqueOrThrow({ where: { id: quoteId } });
    expect(corrupted.approvalPolicySnapshot).toBeNull();

    // setWorkflowMode's self-heal resolves a fresh snapshot — since this
    // amount genuinely requires committee approval, the floor must still
    // correctly apply (not silently treated as "no requirement").
    const confirmRes = await confirmWorkflowMode(owner.accessToken, quoteId, 'APPROVAL_ONLY');
    expect(confirmRes.status).toBe(200);
    const healed = await testPrisma.contractorQuote.findUniqueOrThrow({ where: { id: quoteId } });
    expect(healed.approvalPolicySnapshot).not.toBeNull();
    expect(
      (healed.approvalPolicySnapshot as { committeeApprovalRequired?: boolean }).committeeApprovalRequired,
    ).toBe(true);

    const directApprove = await approveQuote(owner.accessToken, quoteId);
    expect(directApprove.status).toBe(409);

    // Even if a caller somehow forced the quote to APPROVED without ever
    // creating a CommitteeApprovalRequest, the release gate's own
    // defensive check must independently refuse release.
    await testPrisma.contractorQuote.update({
      where: { id: quoteId },
      data: { approvalStatus: 'APPROVED', status: 'APPROVED', approvedAt: new Date() },
    });
    const noCommitteeRequestExists = await testPrisma.committeeApprovalRequest.count({ where: { maintenanceRequestId } });
    expect(noCommitteeRequestExists).toBe(0);
    const releaseAttempt = await releaseWorkOrder(owner.accessToken, workOrderId);
    expect(releaseAttempt.status).toBe(409);
    expect(releaseAttempt.body.error.message).toMatch(/committee approval is required/i);
    void propertyId;
  });

  it('(H) a previously-resolved committee decision cannot authorise a materially revised quotation', async () => {
    const owner = await registerTestUser(app);
    const { propertyId, maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    await setOrgPolicy(owner.accessToken, [
      { maxAmount: null, workflowMode: 'APPROVAL_ONLY', requiresCommittee: true, requiredApprovalCount: 1 },
    ]);
    const contractorId = await createContractor(owner.accessToken);
    const { workOrderId, quoteId } = await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 50000);
    await confirmWorkflowMode(owner.accessToken, quoteId, 'APPROVAL_ONLY');

    const member = await addCommitteeMember(owner.accessToken, propertyId);
    const createRes = await submitForCommittee(owner.accessToken, maintenanceRequestId);
    expect(createRes.status).toBe(201);
    const committeeRequestId = createRes.body.id as string;
    const token = residentAccessToken(member.userId, owner.organisationId, member.contactId);
    const decision = await decide(token, committeeRequestId, { decisionType: 'APPROVE_QUOTE', approvedQuoteId: quoteId });
    expect(decision.status).toBe(201);
    expect(decision.body.resolved).toMatchObject({ status: 'APPROVED', outcome: 'QUOTE_APPROVED' });

    const approvedQuote = await testPrisma.contractorQuote.findUniqueOrThrow({ where: { id: quoteId } });
    expect(approvedQuote.status).toBe('APPROVED');
    // approveViaCommitteeDecision already auto-releases the work order as
    // part of resolving APPROVAL_ONLY (see QuotesService.approve's own
    // identical side effect) — the operational READY state, once reached,
    // is a one-way physical/scheduling state (VALID_TRANSITIONS has no
    // path back to DRAFT), not something a later quote revision retroactively
    // revokes; that is a separate, documented limitation, not this test's
    // concern. What a revision MUST do is stop the OLD decision from
    // authorising the NEW commercial terms going forward.
    const releasedWorkOrder = await request(app).get(`/api/v1/work-orders/${workOrderId}`).set(authHeader(owner.accessToken));
    expect(releasedWorkOrder.body.status).toBe('READY');

    // Now materially revise the ALREADY-APPROVED quote.
    const reviseRes = await reviseQuote(owner.accessToken, quoteId, 90000, { description: 'Major scope change' });
    expect(reviseRes.status).toBe(201);
    const revisedQuoteId = reviseRes.body.id as string;
    const revisedQuote = await testPrisma.contractorQuote.findUniqueOrThrow({ where: { id: revisedQuoteId } });
    // The old committee decision must never carry over onto the revision.
    expect(revisedQuote.status).toBe('SUBMITTED');
    expect(revisedQuote.approvalStatus).toBeNull();
    expect(
      (revisedQuote.approvalPolicySnapshot as { committeeApprovalRequired?: boolean }).committeeApprovalRequired,
    ).toBe(true);

    // The prior APPROVED committee decision must never let this materially
    // different revision bypass its own, freshly-required committee
    // approval through the single-actor path.
    const confirmRevised = await confirmWorkflowMode(owner.accessToken, revisedQuoteId, 'APPROVAL_ONLY');
    expect(confirmRevised.status).toBe(200);
    const directApproveRevision = await approveQuote(owner.accessToken, revisedQuoteId);
    expect(directApproveRevision.status).toBe(409);
    expect(directApproveRevision.body.error.message).toMatch(/committee approval/i);
  });

  it('(I) concurrent revision and approval requests cannot leave a stale quotation authorising release', async () => {
    const owner = await registerTestUser(app);
    const { maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    await setOrgPolicy(owner.accessToken, [{ maxAmount: null, workflowMode: 'APPROVAL_ONLY', requiresCommittee: false }]);
    const contractorId = await createContractor(owner.accessToken);
    const { workOrderId, quoteId } = await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 5000);
    await confirmWorkflowMode(owner.accessToken, quoteId, 'APPROVAL_ONLY');

    const [approveRes, reviseRes] = await Promise.all([
      approveQuote(owner.accessToken, quoteId),
      reviseQuote(owner.accessToken, quoteId, 9000),
    ]);
    // Whichever of the two "won" the race, the invariant that must always
    // hold: a release attempt's outcome always matches the CURRENT
    // governing quote's own actual decision state — never release with an
    // unapproved current quote, and never due to a stale decision on a
    // quote that no longer governs anything.
    // Direct Work never sets WorkOrder.selectedQuoteId (that FK is only
    // ever populated via the RFQ award flow) — the governing quote is
    // whichever non-REJECTED/EXPIRED quote is most recent, mirroring
    // WorkOrdersService's own private governingQuote() exactly.
    const quotesForOrder = await testPrisma.contractorQuote.findMany({
      where: { workOrderId },
      orderBy: { createdAt: 'desc' },
    });
    const governingQuote = quotesForOrder.find((q) => q.status !== 'REJECTED' && q.status !== 'EXPIRED')!;
    const releaseAttempt = await releaseWorkOrder(owner.accessToken, workOrderId);
    if (governingQuote.status === 'APPROVED') {
      expect(releaseAttempt.status).toBe(200);
    } else {
      expect(releaseAttempt.status).toBe(409);
    }
    void approveRes;
    void reviseRes;
  });

  it('(J) organisation and property policy precedence remains correct for a revision', async () => {
    const owner = await registerTestUser(app);
    const { propertyId, maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    await setOrgPolicy(owner.accessToken, [{ maxAmount: null, workflowMode: 'APPROVAL_ONLY' }]);
    await setPropertyPolicy(owner.accessToken, propertyId, [
      { maxAmount: 10000, workflowMode: 'APPROVAL_ONLY' },
      { maxAmount: null, workflowMode: 'APPROVAL_THEN_SIGNATURE' },
    ]);
    const contractorId = await createContractor(owner.accessToken);
    const { quoteId } = await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 5000);
    const originalQuote = await testPrisma.contractorQuote.findUniqueOrThrow({ where: { id: quoteId } });
    expect(originalQuote.requiredWorkflowMode).toBe('APPROVAL_ONLY');

    const reviseRes = await reviseQuote(owner.accessToken, quoteId, 50000);
    expect(reviseRes.status).toBe(201);
    const revisedQuote = await testPrisma.contractorQuote.findUniqueOrThrow({ where: { id: reviseRes.body.id as string } });
    // The property policy's stricter band now applies to the revised
    // amount — the same org+property merge algorithm resolveWithPolicyContext
    // already applies at creation now also applies at revision.
    expect(revisedQuote.requiredWorkflowMode).toBe('APPROVAL_THEN_SIGNATURE');
  });

  it('(K) a legitimately-resolved no-approval-required workflow continues to work across a revision', async () => {
    const owner = await registerTestUser(app);
    const { maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    await setOrgPolicy(owner.accessToken, [{ maxAmount: null, workflowMode: 'NONE', requiresCommittee: false }]);
    const contractorId = await createContractor(owner.accessToken);
    const { workOrderId, quoteId } = await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 5000);

    const originalQuote = await testPrisma.contractorQuote.findUniqueOrThrow({ where: { id: quoteId } });
    expect(originalQuote.requiredWorkflowMode).toBe('NONE');
    const confirmNone = await confirmWorkflowMode(owner.accessToken, quoteId, 'NONE');
    expect(confirmNone.status).toBe(200);
    const approveNone = await approveQuote(owner.accessToken, quoteId);
    expect(approveNone.status).toBe(200);
    // approve()'s NONE branch already auto-releases the work order as a
    // side effect — confirm via GET rather than re-issuing the READY
    // transition (READY -> READY is not itself a valid transition).
    const releasedWorkOrder = await request(app).get(`/api/v1/work-orders/${workOrderId}`).set(authHeader(owner.accessToken));
    expect(releasedWorkOrder.body.status).toBe('READY');

    const reviseRes = await reviseQuote(owner.accessToken, quoteId, 7000);
    expect(reviseRes.status).toBe(201);
    const revisedQuote = await testPrisma.contractorQuote.findUniqueOrThrow({ where: { id: reviseRes.body.id as string } });
    expect(revisedQuote.requiredWorkflowMode).toBe('NONE');
    const confirmRevisedNone = await confirmWorkflowMode(owner.accessToken, revisedQuote.id, 'NONE');
    expect(confirmRevisedNone.status).toBe(200);
    const approveRevisedNone = await approveQuote(owner.accessToken, revisedQuote.id);
    expect(approveRevisedNone.status).toBe(200);
  });

  it('(L) an already-decided historical quote with a null snapshot is never mutated by the defensive self-heal', async () => {
    const owner = await registerTestUser(app);
    const { maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    const contractorId = await createContractor(owner.accessToken);
    const { quoteId } = await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 5000);

    // Simulate a genuinely pre-M3 historical record: approved under the
    // old env-var-driven rule, with workflowMode NONE and no
    // approvalPolicySnapshot ever stamped — a combination today's API can
    // no longer produce (setWorkflowMode now refuses NONE unless the
    // policy itself resolved NONE as the floor), so it is reproduced
    // directly, exactly as "existing data" would look after this fix ships.
    const approvedAt = new Date('2026-01-01T00:00:00Z');
    await testPrisma.contractorQuote.update({
      where: { id: quoteId },
      data: {
        workflowMode: 'NONE',
        requiredWorkflowMode: null,
        approvalPolicySnapshot: Prisma.JsonNull,
        status: 'APPROVED',
        approvalStatus: null,
        approvedByUserId: owner.userId,
        approvedAt,
      },
    });
    const beforeRetry = await testPrisma.contractorQuote.findUniqueOrThrow({ where: { id: quoteId } });
    expect(beforeRetry.status).toBe('APPROVED');
    expect(beforeRetry.approvalPolicySnapshot).toBeNull();

    // A second approve attempt on an already-decided quote must be
    // refused, and must never mutate its (absent) snapshot as a side
    // effect of the defensive self-heal running first — ensureApprovalPolicyResolved
    // must never touch an already-APPROVED/REJECTED quote.
    const secondApprove = await approveQuote(owner.accessToken, quoteId);
    expect(secondApprove.status).toBe(409);

    const afterRetry = await testPrisma.contractorQuote.findUniqueOrThrow({ where: { id: quoteId } });
    expect(afterRetry.approvalPolicySnapshot).toBeNull();
    expect(afterRetry.requiredWorkflowMode).toBeNull();
    expect(afterRetry.approvedAt).toEqual(beforeRetry.approvedAt);
  });
});
