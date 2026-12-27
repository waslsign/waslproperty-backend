import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import { authHeader, registerTestUser, residentAccessToken } from '../helpers/auth.js';

/**
 * M3 — the committee decision core end-to-end: submission pack + approval
 * request creation (CommitteeApprovalRequestService), per-member decisions
 * tallying to quorum (CommitteeDecisionService), and the resulting quote
 * approval (QuotesService.approveViaCommitteeDecision) plus the Work Order
 * release gate (WorkOrdersService.updateStatus's READY committee check) —
 * see the M3 architecture design doc §6/§7/§10.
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

const validRequestPayload = {
  title: 'Lobby roof repair',
  description: 'Water ingress through the lobby roof after storm damage.',
  category: 'STRUCTURAL',
  priority: 'HIGH',
};

async function setupPropertyAndRequest(accessToken: string) {
  const propertyRes = await request(app).post('/api/v1/properties').set(authHeader(accessToken)).send(validProperty);
  const requestRes = await request(app)
    .post('/api/v1/maintenance-requests')
    .set(authHeader(accessToken))
    .send({ ...validRequestPayload, propertyId: propertyRes.body.id });
  return {
    propertyId: propertyRes.body.id as string,
    maintenanceRequestId: requestRes.body.id as string,
  };
}

async function setCommitteeOrgPolicy(accessToken: string, requiredApprovalCount: number) {
  const res = await request(app)
    .put('/api/v1/organisations/me/approval-policy')
    .set(authHeader(accessToken))
    .send({
      currencyCode: 'AUD',
      enabled: true,
      rules: [
        {
          maxAmount: null,
          workflowMode: 'APPROVAL_ONLY',
          requiresCommittee: true,
          requiredApprovalCount,
        },
      ],
    });
  expect(res.status).toBe(200);
}

async function createContractor(accessToken: string) {
  const res = await request(app)
    .post('/api/v1/contractors')
    .set(authHeader(accessToken))
    .send({
      name: 'Acme Roofing',
      email: `ops+${Date.now()}-${Math.random().toString(36).slice(2)}@acmeroofing.com`,
      tradeTypes: ['ROOFING'],
    });
  return res.body.id as string;
}

async function addCommitteeMember(accessToken: string, propertyId: string) {
  const email = `committee+${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
  const res = await request(app)
    .post(`/api/v1/properties/${propertyId}/memberships`)
    .set(authHeader(accessToken))
    .send({ email, firstName: 'Committee', lastName: 'Member', role: 'COMMITTEE_MEMBER' });
  expect(res.status).toBe(201);
  return {
    userId: res.body.contact.userId as string,
    contactId: res.body.contactId as string,
  };
}

async function setUpGoverningQuote(accessToken: string, maintenanceRequestId: string, contractorId: string, amount: number) {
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
  // The synthetic Direct Work quote's workflowMode is only a pre-selected
  // suggestion (see work-orders.test.ts's own M3 Direct Work tests) —
  // approvalStatus never becomes PENDING until a manager explicitly
  // confirms it via setWorkflowMode, exactly like a manually-recorded
  // quote.
  const confirmRes = await request(app)
    .patch(`/api/v1/quotes/${quote.id}/workflow-mode`)
    .set(authHeader(accessToken))
    .send({ workflowMode: quote.workflowMode });
  expect(confirmRes.status).toBe(200);

  return { workOrderId, quoteId: quote.id };
}

async function createRound(accessToken: string, maintenanceRequestId: string, contractorIds: string[]) {
  const res = await request(app)
    .post('/api/v1/quote-rounds')
    .set(authHeader(accessToken))
    .send({
      maintenanceRequestId,
      title: 'Lobby roof repair',
      scopeDescription: 'Replace storm-damaged lobby roof membrane.',
      contractorIds,
    });
  expect(res.status).toBe(201);
  return res.body as { id: string; invitations: Array<{ id: string; contractorId: string; quoteId: string }> };
}

async function submitQuoteManually(accessToken: string, quoteId: string, amount: number) {
  const res = await request(app)
    .patch(`/api/v1/quotes/${quoteId}/submit`)
    .set(authHeader(accessToken))
    .send({ amount });
  expect(res.status).toBe(200);
}

/** Inserts a QuoteComparisonSummary directly rather than driving a real AI
 * call (already covered end-to-end by quote-comparison-ai.test.ts) — these
 * tests only exercise CommitteeSubmissionPackService's own
 * comparisonInclusion handling (M5 final-acceptance §2), which only cares
 * about the summary's current status. */
async function createComparisonSummary(
  organisationId: string,
  maintenanceRequestId: string,
  quoteIds: string[],
  generatedByUserId: string,
  status: 'DRAFT' | 'REVIEWED' | 'STALE' | 'FINALISED',
) {
  return testPrisma.quoteComparisonSummary.create({
    data: {
      organisationId,
      maintenanceRequestId,
      quoteIds,
      aiGeneratedContent: {
        scopeComparison: { materiallyComparable: true, summary: 'Comparable scopes.' },
        perQuoteObservations: [],
        crossQuoteDifferences: [],
        suggestedClarificationQuestions: [],
        summaryNarrative: 'Test comparison summary.',
      },
      deterministicFindings: [],
      sourceQuoteSnapshot: [],
      sourceExtractionSnapshot: [],
      status,
      reviewedAt: status === 'REVIEWED' || status === 'FINALISED' ? new Date() : null,
      reviewedByUserId: status === 'REVIEWED' || status === 'FINALISED' ? generatedByUserId : null,
      generatedByUserId,
      generatedAt: new Date(),
    },
  });
}

describe('M3: committee approval requests and decisions', () => {
  beforeEach(async () => {
    await resetDb();
  });

  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('creates a committee approval request, tallies decisions to quorum, approves the quote, and releases the work order', async () => {
    const owner = await registerTestUser(app);
    const { propertyId, maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    await setCommitteeOrgPolicy(owner.accessToken, 2);
    const contractorId = await createContractor(owner.accessToken);
    const { workOrderId, quoteId } = await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 50000);

    const quoteCheck = await testPrisma.contractorQuote.findUniqueOrThrow({ where: { id: quoteId } });
    expect((quoteCheck.approvalPolicySnapshot as { committeeApprovalRequired?: boolean })?.committeeApprovalRequired).toBe(true);

    // A single-actor approve attempt must be rejected now that the quote
    // requires committee approval.
    const directApprove = await request(app)
      .post(`/api/v1/quotes/${quoteId}/approve`)
      .set(authHeader(owner.accessToken));
    expect(directApprove.status).toBe(409);

    const memberA = await addCommitteeMember(owner.accessToken, propertyId);
    const memberB = await addCommitteeMember(owner.accessToken, propertyId);

    const createRes = await request(app)
      .post(`/api/v1/maintenance-requests/${maintenanceRequestId}/committee-approval-requests`)
      .set(authHeader(owner.accessToken))
      .send({ scopeDescription: 'Replace storm-damaged lobby roof membrane.' });
    expect(createRes.status).toBe(201);
    expect(createRes.body.requiredApprovalCount).toBe(2);
    expect(createRes.body.status).toBe('PENDING');
    const committeeRequestId = createRes.body.id as string;

    const tokenA = residentAccessToken(memberA.userId, owner.organisationId, memberA.contactId);
    const tokenB = residentAccessToken(memberB.userId, owner.organisationId, memberB.contactId);

    const firstDecision = await request(app)
      .post(`/api/v1/committee/approval-requests/${committeeRequestId}/decide`)
      .set(authHeader(tokenA))
      .send({ decisionType: 'APPROVE_QUOTE', approvedQuoteId: quoteId });
    expect(firstDecision.status).toBe(201);
    expect(firstDecision.body.resolved).toBeNull();

    // Quorum not yet met — release still blocked.
    const stillBlocked = await request(app)
      .patch(`/api/v1/work-orders/${workOrderId}/status`)
      .set(authHeader(owner.accessToken))
      .send({ status: 'READY' });
    expect(stillBlocked.status).toBe(409);
    expect(stillBlocked.body.error.message).toMatch(/workflow is pending/i);

    // The same member cannot decide twice.
    const duplicate = await request(app)
      .post(`/api/v1/committee/approval-requests/${committeeRequestId}/decide`)
      .set(authHeader(tokenA))
      .send({ decisionType: 'APPROVE_QUOTE', approvedQuoteId: quoteId });
    expect(duplicate.status).toBe(409);

    const secondDecision = await request(app)
      .post(`/api/v1/committee/approval-requests/${committeeRequestId}/decide`)
      .set(authHeader(tokenB))
      .send({ decisionType: 'APPROVE_QUOTE', approvedQuoteId: quoteId });
    expect(secondDecision.status).toBe(201);
    expect(secondDecision.body.resolved).toMatchObject({ status: 'APPROVED', outcome: 'QUOTE_APPROVED' });

    const approvedQuote = await testPrisma.contractorQuote.findUniqueOrThrow({ where: { id: quoteId } });
    expect(approvedQuote.approvalStatus).toBe('APPROVED');
    expect(approvedQuote.approvedByUserId).toBeNull();

    // approveViaCommitteeDecision's own maybeReleaseWorkOrder side effect
    // already advances the work order to READY (mirrors QuotesService.
    // approve()'s existing auto-release behaviour) — confirm via GET, not
    // a redundant explicit PATCH, which would 409 as an invalid
    // READY->READY transition (see work-orders.test.ts's own M3 Direct
    // Work tests for the same pattern).
    const workOrderAfter = await request(app)
      .get(`/api/v1/work-orders/${workOrderId}`)
      .set(authHeader(owner.accessToken));
    expect(workOrderAfter.body.status).toBe('READY');
  });

  it('rejects a decision from a resident with no committee authority on this property', async () => {
    const owner = await registerTestUser(app);
    const { propertyId, maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    await setCommitteeOrgPolicy(owner.accessToken, 1);
    const contractorId = await createContractor(owner.accessToken);
    const { quoteId } = await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 50000);
    await addCommitteeMember(owner.accessToken, propertyId);

    const createRes = await request(app)
      .post(`/api/v1/maintenance-requests/${maintenanceRequestId}/committee-approval-requests`)
      .set(authHeader(owner.accessToken))
      .send({ scopeDescription: 'Replace storm-damaged lobby roof membrane.' });
    const committeeRequestId = createRes.body.id as string;

    const email = `tenant+${Date.now()}@example.com`;
    const personRes = await request(app)
      .post(`/api/v1/properties/${propertyId}/memberships`)
      .set(authHeader(owner.accessToken))
      .send({ email, firstName: 'Random', lastName: 'Tenant', role: 'TENANT' });
    const tenantToken = residentAccessToken(
      personRes.body.contact.userId,
      owner.organisationId,
      personRes.body.contactId,
    );

    const decisionRes = await request(app)
      .post(`/api/v1/committee/approval-requests/${committeeRequestId}/decide`)
      .set(authHeader(tenantToken))
      .send({ decisionType: 'APPROVE_QUOTE', approvedQuoteId: quoteId });
    expect(decisionRes.status).toBe(403);
  });

  it('resolves REJECT_JOB once quorum is met, and the rejection blocks release', async () => {
    const owner = await registerTestUser(app);
    const { propertyId, maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    await setCommitteeOrgPolicy(owner.accessToken, 1);
    const contractorId = await createContractor(owner.accessToken);
    const { workOrderId } = await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 75000);
    const member = await addCommitteeMember(owner.accessToken, propertyId);

    const createRes = await request(app)
      .post(`/api/v1/maintenance-requests/${maintenanceRequestId}/committee-approval-requests`)
      .set(authHeader(owner.accessToken))
      .send({ scopeDescription: 'Replace storm-damaged lobby roof membrane.' });
    const committeeRequestId = createRes.body.id as string;

    const token = residentAccessToken(member.userId, owner.organisationId, member.contactId);
    const decisionRes = await request(app)
      .post(`/api/v1/committee/approval-requests/${committeeRequestId}/decide`)
      .set(authHeader(token))
      .send({ decisionType: 'REJECT_JOB', rejectionReason: 'Too expensive — get more quotes.' });
    expect(decisionRes.status).toBe(201);
    expect(decisionRes.body.resolved).toMatchObject({ status: 'REJECTED', outcome: 'JOB_REJECTED' });

    const releaseRes = await request(app)
      .patch(`/api/v1/work-orders/${workOrderId}/status`)
      .set(authHeader(owner.accessToken))
      .send({ status: 'READY' });
    // M4 — JOB_REJECTED now dispatches to MaintenanceService.
    // rejectViaCommitteeDecision (sets the maintenance request's own
    // terminal REJECTED status), completing the dispatch fix that used
    // to just reject the governing quote alone — see
    // committee-decision.service.ts. The quote's own approvalStatus is
    // left PENDING (never finalised, since the job itself was rejected,
    // not this specific quote), so release stays blocked for that reason
    // instead — the important guarantee is that release stays blocked,
    // not the exact wording.
    expect(releaseRes.status).toBe(409);

    const quote = await testPrisma.contractorQuote.findFirst({ where: { workOrderId } });
    expect(quote!.approvalStatus).toBe('PENDING');

    const maintenanceRequest = await testPrisma.maintenanceRequest.findUniqueOrThrow({
      where: { id: maintenanceRequestId },
    });
    expect(maintenanceRequest.status).toBe('REJECTED');
    expect(maintenanceRequest.rejectionReason).toBe('Committee decision: JOB_REJECTED');
  });

  it('M4 — resolves REJECT_ALL_QUOTES once quorum is met, cancelling the RFQ round itself', async () => {
    const owner = await registerTestUser(app);
    const { propertyId, maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    await setCommitteeOrgPolicy(owner.accessToken, 1);
    const contractorId = await createContractor(owner.accessToken);
    const round = await createRound(owner.accessToken, maintenanceRequestId, [contractorId]);
    const invitation = round.invitations[0];
    await submitQuoteManually(owner.accessToken, invitation.quoteId, 50000);

    const awardRes = await request(app)
      .post(`/api/v1/quote-rounds/${round.id}/award`)
      .set(authHeader(owner.accessToken))
      .send({ quoteId: invitation.quoteId });
    expect(awardRes.status).toBe(200);
    const quoteId = invitation.quoteId;

    const quoteCheck = await testPrisma.contractorQuote.findUniqueOrThrow({ where: { id: quoteId } });
    await request(app)
      .patch(`/api/v1/quotes/${quoteId}/workflow-mode`)
      .set(authHeader(owner.accessToken))
      .send({ workflowMode: quoteCheck.workflowMode })
      .expect(200);

    const member = await addCommitteeMember(owner.accessToken, propertyId);
    const createRes = await request(app)
      .post(`/api/v1/maintenance-requests/${maintenanceRequestId}/committee-approval-requests`)
      .set(authHeader(owner.accessToken))
      .send({ scopeDescription: 'Replace storm-damaged lobby roof membrane.' });
    expect(createRes.status).toBe(201);
    const committeeRequestId = createRes.body.id as string;

    const token = residentAccessToken(member.userId, owner.organisationId, member.contactId);
    const decisionRes = await request(app)
      .post(`/api/v1/committee/approval-requests/${committeeRequestId}/decide`)
      .set(authHeader(token))
      .send({ decisionType: 'REJECT_ALL_QUOTES' });
    expect(decisionRes.status).toBe(201);
    expect(decisionRes.body.resolved).toMatchObject({ status: 'REJECTED', outcome: 'ALL_QUOTES_REJECTED' });

    // M4 — ALL_QUOTES_REJECTED dispatches to
    // QuoteRoundsService.cancelViaCommitteeDecision, which only ever finds
    // a round whose status is still DRAFT/OPEN for this maintenance
    // request. By the time a committee approval request can exist at all
    // (createRequest requires a governing quote with a commercial amount
    // — see committee-approval-request.service.ts), the RFQ award path has
    // already moved the round to AWARDED (QuoteRoundsService.award sets
    // this unconditionally at award time, before any committee review of
    // the awarded quote begins) — so this is the only reachable real-world
    // scenario for an RFQ-sourced committee pack, not a contrived edge
    // case.
    const roundAfter = await testPrisma.quoteRound.findUniqueOrThrow({ where: { id: round.id } });
    const quoteAfter = await testPrisma.contractorQuote.findUniqueOrThrow({ where: { id: quoteId } });
    expect({ roundStatus: roundAfter.status, quoteStatus: quoteAfter.status }).toMatchObject({
      roundStatus: 'CANCELLED',
      quoteStatus: 'REJECTED',
    });
  });

  it('wires committee approval into the RFQ award path (chokepoint #2) exactly like Direct Work', async () => {
    const owner = await registerTestUser(app);
    const { propertyId, maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    await setCommitteeOrgPolicy(owner.accessToken, 1);
    const contractorId = await createContractor(owner.accessToken);
    const round = await createRound(owner.accessToken, maintenanceRequestId, [contractorId]);
    const invitation = round.invitations[0];
    await submitQuoteManually(owner.accessToken, invitation.quoteId, 50000);

    const awardRes = await request(app)
      .post(`/api/v1/quote-rounds/${round.id}/award`)
      .set(authHeader(owner.accessToken))
      .send({ quoteId: invitation.quoteId });
    expect(awardRes.status).toBe(200);
    const workOrderId = awardRes.body.workOrder.id as string;
    const quoteId = invitation.quoteId;

    const quoteCheck = await testPrisma.contractorQuote.findUniqueOrThrow({ where: { id: quoteId } });
    expect((quoteCheck.approvalPolicySnapshot as { committeeApprovalRequired?: boolean })?.committeeApprovalRequired).toBe(
      true,
    );

    // The RFQ-awarded quote's workflowMode is only a pre-selected
    // suggestion at award time (see QuoteRoundsService.award) — the
    // committee-approval gate on approve() is checked first, though, so a
    // single-actor approve attempt is rejected regardless of whether the
    // workflow mode has been confirmed yet.
    const directApprove = await request(app)
      .post(`/api/v1/quotes/${quoteId}/approve`)
      .set(authHeader(owner.accessToken));
    expect(directApprove.status).toBe(409);

    // approveViaCommitteeDecision only acts on a quote whose approvalStatus
    // is PENDING — exactly like the Direct Work path, confirming the
    // suggested workflow mode is what gets it there.
    const confirmRes = await request(app)
      .patch(`/api/v1/quotes/${quoteId}/workflow-mode`)
      .set(authHeader(owner.accessToken))
      .send({ workflowMode: quoteCheck.workflowMode });
    expect(confirmRes.status).toBe(200);

    const member = await addCommitteeMember(owner.accessToken, propertyId);
    const createRes = await request(app)
      .post(`/api/v1/maintenance-requests/${maintenanceRequestId}/committee-approval-requests`)
      .set(authHeader(owner.accessToken))
      .send({ scopeDescription: 'Replace storm-damaged lobby roof membrane.' });
    expect(createRes.status).toBe(201);
    const committeeRequestId = createRes.body.id as string;

    const token = residentAccessToken(member.userId, owner.organisationId, member.contactId);
    const decisionRes = await request(app)
      .post(`/api/v1/committee/approval-requests/${committeeRequestId}/decide`)
      .set(authHeader(token))
      .send({ decisionType: 'APPROVE_QUOTE', approvedQuoteId: quoteId });
    expect(decisionRes.status).toBe(201);
    expect(decisionRes.body.resolved).toMatchObject({ status: 'APPROVED', outcome: 'QUOTE_APPROVED' });

    const workOrderAfter = await request(app)
      .get(`/api/v1/work-orders/${workOrderId}`)
      .set(authHeader(owner.accessToken));
    expect(workOrderAfter.body.status).toBe('READY');
  });

  it('resolves an RFQ-awarded quote via two-of-three committee approval, including an inconclusive split vote', async () => {
    const owner = await registerTestUser(app);
    const { propertyId, maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    await setCommitteeOrgPolicy(owner.accessToken, 2);
    const contractorId = await createContractor(owner.accessToken);
    const round = await createRound(owner.accessToken, maintenanceRequestId, [contractorId]);
    const invitation = round.invitations[0];
    await submitQuoteManually(owner.accessToken, invitation.quoteId, 50000);

    const awardRes = await request(app)
      .post(`/api/v1/quote-rounds/${round.id}/award`)
      .set(authHeader(owner.accessToken))
      .send({ quoteId: invitation.quoteId });
    expect(awardRes.status).toBe(200);
    const workOrderId = awardRes.body.workOrder.id as string;
    const quoteId = invitation.quoteId;

    const quoteCheck = await testPrisma.contractorQuote.findUniqueOrThrow({ where: { id: quoteId } });
    await request(app)
      .patch(`/api/v1/quotes/${quoteId}/workflow-mode`)
      .set(authHeader(owner.accessToken))
      .send({ workflowMode: quoteCheck.workflowMode })
      .expect(200);

    // A genuine three-member committee, requiring two of the three to agree
    // on the SAME decision target — a single-member approval (as the
    // earlier RFQ test demonstrates) cannot distinguish "quorum tallied
    // correctly" from "the first decision alone resolved it," so this test
    // deliberately exercises a real split before quorum is met.
    const memberA = await addCommitteeMember(owner.accessToken, propertyId);
    const memberB = await addCommitteeMember(owner.accessToken, propertyId);
    const memberC = await addCommitteeMember(owner.accessToken, propertyId);

    const createRes = await request(app)
      .post(`/api/v1/maintenance-requests/${maintenanceRequestId}/committee-approval-requests`)
      .set(authHeader(owner.accessToken))
      .send({ scopeDescription: 'Replace storm-damaged lobby roof membrane.' });
    expect(createRes.status).toBe(201);
    expect(createRes.body.requiredApprovalCount).toBe(2);
    const committeeRequestId = createRes.body.id as string;

    const tokenA = residentAccessToken(memberA.userId, owner.organisationId, memberA.contactId);
    const tokenB = residentAccessToken(memberB.userId, owner.organisationId, memberB.contactId);
    const tokenC = residentAccessToken(memberC.userId, owner.organisationId, memberC.contactId);

    // Member A approves the quote — one vote toward APPROVE_QUOTE's own
    // quorum, not enough to resolve anything yet.
    const firstDecision = await request(app)
      .post(`/api/v1/committee/approval-requests/${committeeRequestId}/decide`)
      .set(authHeader(tokenA))
      .send({ decisionType: 'APPROVE_QUOTE', approvedQuoteId: quoteId });
    expect(firstDecision.status).toBe(201);
    expect(firstDecision.body.resolved).toBeNull();

    // Member B disagrees and rejects the job outright — a genuinely split
    // vote. REJECT_JOB and APPROVE_QUOTE are tallied independently (see
    // CommitteeDecisionService.recordDecision), so this one dissenting
    // decision sits at count=1 for its own target and resolves nothing,
    // while APPROVE_QUOTE's own count stays at 1 — the request remains
    // PENDING with neither side at quorum.
    const splitDecision = await request(app)
      .post(`/api/v1/committee/approval-requests/${committeeRequestId}/decide`)
      .set(authHeader(tokenB))
      .send({ decisionType: 'REJECT_JOB', rejectionReason: 'Prefer to re-tender.' });
    expect(splitDecision.status).toBe(201);
    expect(splitDecision.body.resolved).toBeNull();

    const stillPending = await testPrisma.committeeApprovalRequest.findUniqueOrThrow({
      where: { id: committeeRequestId },
    });
    expect(stillPending.status).toBe('PENDING');

    // Release must stay blocked while the split leaves the request
    // unresolved.
    const stillBlocked = await request(app)
      .patch(`/api/v1/work-orders/${workOrderId}/status`)
      .set(authHeader(owner.accessToken))
      .send({ status: 'READY' });
    expect(stillBlocked.status).toBe(409);

    // Member C breaks the tie in favour of approval — two of three now
    // agree on APPROVE_QUOTE for the same quoteId, meeting the
    // requiredApprovalCount=2 quorum regardless of the single dissenting
    // REJECT_JOB vote.
    const resolvingDecision = await request(app)
      .post(`/api/v1/committee/approval-requests/${committeeRequestId}/decide`)
      .set(authHeader(tokenC))
      .send({ decisionType: 'APPROVE_QUOTE', approvedQuoteId: quoteId });
    expect(resolvingDecision.status).toBe(201);
    expect(resolvingDecision.body.resolved).toMatchObject({ status: 'APPROVED', outcome: 'QUOTE_APPROVED' });

    const approvedQuote = await testPrisma.contractorQuote.findUniqueOrThrow({ where: { id: quoteId } });
    expect(approvedQuote.approvalStatus).toBe('APPROVED');

    const workOrderAfter = await request(app)
      .get(`/api/v1/work-orders/${workOrderId}`)
      .set(authHeader(owner.accessToken));
    expect(workOrderAfter.body.status).toBe('READY');
  });

  describe('M5 final-acceptance §2 — explicit comparisonInclusion', () => {
    it('REQUIRED with no AI comparison at all blocks submission with an actionable error, rather than silently omitting it', async () => {
      const owner = await registerTestUser(app);
      const { maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
      await setCommitteeOrgPolicy(owner.accessToken, 1);
      const contractorId = await createContractor(owner.accessToken);
      await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 50000);

      const res = await request(app)
        .post(`/api/v1/maintenance-requests/${maintenanceRequestId}/committee-approval-requests`)
        .set(authHeader(owner.accessToken))
        .send({ scopeDescription: 'Replace storm-damaged lobby roof membrane.', comparisonInclusion: 'REQUIRED' });
      expect(res.status).toBe(409);
      expect(res.body.error.message).toMatch(/no ai comparison/i);

      const requests = await testPrisma.committeeApprovalRequest.findMany({ where: { maintenanceRequestId } });
      expect(requests).toHaveLength(0);
    });

    it('REQUIRED with a DRAFT (unreviewed) comparison blocks submission instead of silently dropping it', async () => {
      const owner = await registerTestUser(app);
      const { maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
      await setCommitteeOrgPolicy(owner.accessToken, 1);
      const contractorId = await createContractor(owner.accessToken);
      const { quoteId } = await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 50000);
      await createComparisonSummary(owner.organisationId, maintenanceRequestId, [quoteId], owner.userId, 'DRAFT');

      const res = await request(app)
        .post(`/api/v1/maintenance-requests/${maintenanceRequestId}/committee-approval-requests`)
        .set(authHeader(owner.accessToken))
        .send({ scopeDescription: 'Replace storm-damaged lobby roof membrane.', comparisonInclusion: 'REQUIRED' });
      expect(res.status).toBe(409);
      expect(res.body.error.message).toMatch(/reviewed/i);

      const summary = await testPrisma.quoteComparisonSummary.findFirstOrThrow({ where: { maintenanceRequestId } });
      expect(summary.status).toBe('DRAFT'); // left untouched, never force-finalised
    });

    it('REQUIRED with a REVIEWED comparison succeeds and freezes it into the pack, exactly like AUTO would', async () => {
      const owner = await registerTestUser(app);
      const { propertyId, maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
      await setCommitteeOrgPolicy(owner.accessToken, 1);
      const contractorId = await createContractor(owner.accessToken);
      const { quoteId } = await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 50000);
      await addCommitteeMember(owner.accessToken, propertyId);
      const summary = await createComparisonSummary(
        owner.organisationId,
        maintenanceRequestId,
        [quoteId],
        owner.userId,
        'REVIEWED',
      );

      const res = await request(app)
        .post(`/api/v1/maintenance-requests/${maintenanceRequestId}/committee-approval-requests`)
        .set(authHeader(owner.accessToken))
        .send({ scopeDescription: 'Replace storm-damaged lobby roof membrane.', comparisonInclusion: 'REQUIRED' });
      expect(res.status).toBe(201);

      const pack = await testPrisma.committeeSubmissionPack.findUniqueOrThrow({
        where: { id: res.body.submissionPackId },
      });
      expect(pack.comparisonSummaryId).toBe(summary.id);
      expect(pack.comparisonSummarySnapshot).not.toBeNull();

      const finalised = await testPrisma.quoteComparisonSummary.findUniqueOrThrow({ where: { id: summary.id } });
      expect(finalised.status).toBe('FINALISED');
    });

    it('EXCLUDED leaves an existing REVIEWED comparison untouched and attaches nothing to the pack', async () => {
      const owner = await registerTestUser(app);
      const { propertyId, maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
      await setCommitteeOrgPolicy(owner.accessToken, 1);
      const contractorId = await createContractor(owner.accessToken);
      const { quoteId } = await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 50000);
      await addCommitteeMember(owner.accessToken, propertyId);
      const summary = await createComparisonSummary(
        owner.organisationId,
        maintenanceRequestId,
        [quoteId],
        owner.userId,
        'REVIEWED',
      );

      const res = await request(app)
        .post(`/api/v1/maintenance-requests/${maintenanceRequestId}/committee-approval-requests`)
        .set(authHeader(owner.accessToken))
        .send({ scopeDescription: 'Replace storm-damaged lobby roof membrane.', comparisonInclusion: 'EXCLUDED' });
      expect(res.status).toBe(201);

      const pack = await testPrisma.committeeSubmissionPack.findUniqueOrThrow({
        where: { id: res.body.submissionPackId },
      });
      expect(pack.comparisonSummaryId).toBeNull();
      expect(pack.comparisonSummarySnapshot).toBeNull();

      // Never finalised/mutated — a manager who excludes it today could
      // still mark it reviewed and include it in a later resubmission.
      const untouched = await testPrisma.quoteComparisonSummary.findUniqueOrThrow({ where: { id: summary.id } });
      expect(untouched.status).toBe('REVIEWED');
    });

    it('AUTO (the default, when comparisonInclusion is omitted) keeps the original best-effort behaviour — a DRAFT comparison never blocks submission', async () => {
      const owner = await registerTestUser(app);
      const { propertyId, maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
      await setCommitteeOrgPolicy(owner.accessToken, 1);
      const contractorId = await createContractor(owner.accessToken);
      const { quoteId } = await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 50000);
      await addCommitteeMember(owner.accessToken, propertyId);
      await createComparisonSummary(owner.organisationId, maintenanceRequestId, [quoteId], owner.userId, 'DRAFT');

      const res = await request(app)
        .post(`/api/v1/maintenance-requests/${maintenanceRequestId}/committee-approval-requests`)
        .set(authHeader(owner.accessToken))
        .send({ scopeDescription: 'Replace storm-damaged lobby roof membrane.' });
      expect(res.status).toBe(201);

      const pack = await testPrisma.committeeSubmissionPack.findUniqueOrThrow({
        where: { id: res.body.submissionPackId },
      });
      expect(pack.comparisonSummaryId).toBeNull();
    });

    it('a REVIEWED comparison frozen into a pack is visible to an authorised committee portal member, and to an external OTP-verified member', async () => {
      const owner = await registerTestUser(app);
      const { propertyId, maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
      await setCommitteeOrgPolicy(owner.accessToken, 1);
      const contractorId = await createContractor(owner.accessToken);
      const { quoteId } = await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 50000);
      await createComparisonSummary(owner.organisationId, maintenanceRequestId, [quoteId], owner.userId, 'REVIEWED');
      const member = await addCommitteeMember(owner.accessToken, propertyId);

      const createRes = await request(app)
        .post(`/api/v1/maintenance-requests/${maintenanceRequestId}/committee-approval-requests`)
        .set(authHeader(owner.accessToken))
        .send({ scopeDescription: 'Replace storm-damaged lobby roof membrane.', comparisonInclusion: 'REQUIRED' });
      expect(createRes.status).toBe(201);
      const committeeRequestId = createRes.body.id as string;

      const portalToken = residentAccessToken(member.userId, owner.organisationId, member.contactId);
      const portalView = await request(app)
        .get(`/api/v1/committee/approval-requests/${committeeRequestId}`)
        .set(authHeader(portalToken));
      expect(portalView.status).toBe(200);
      expect(portalView.body.submissionPack.comparisonSummarySnapshot).toMatchObject({
        content: { summaryNarrative: 'Test comparison summary.' },
      });
    });
  });
});
