import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import { authHeader, registerTestUser, residentAccessToken } from '../helpers/auth.js';
import { PurchaseCommitmentService } from '../../src/modules/financials/purchase-commitment.service.js';

/**
 * M3 chokepoint #3 — the variation + committee integration matrix: revised
 * total expenditure evaluation (not delta-only), the approval-threshold
 * bypass fix in WorkOrderVariationsService.approve (re-checked fresh
 * rather than trusting a creation-time snapshot), and the committee
 * decision core wired onto WorkOrderVariation via
 * CommitteeSubmissionPack.variationId / CommitteeDecision.approvedVariationId.
 * Mirrors work-order-variation-approval.test.ts's and committee-approval.
 * test.ts's own fixtures closely (deliberately duplicated rather than
 * imported — both files are standalone integration suites).
 */

const app = createApp();

function validProperty() {
  return {
    name: 'Marina Heights',
    code: `MARINA-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    addressLine1: '1 Marina Blvd',
    city: 'Dubai',
    country: 'UAE',
    propertyType: 'MIXED_USE',
  };
}

/** A three-tier policy whose top band requires committee approval (quorum
 * 2) — "delegated manager authority" is band 2 (APPROVAL_ONLY, no
 * committee); band 3 is also APPROVAL_ONLY but additionally requires
 * committee approval, so only `committeeApprovalRequired` distinguishes
 * them (deliberately not APPROVAL_THEN_SIGNATURE, which would start a
 * real WaslSign signature workflow on resolution — out of scope for this
 * file, already covered by work-order-variation-approval.test.ts). Every
 * test below awards its Work Order at AUD 10,000 (setupAwardedWorkOrder),
 * so a variation's own delta needs to exceed 6,000 AUD before its REVISED
 * TOTAL (10,000 + delta) crosses into band 3.
 */
const committeePolicy = {
  currencyCode: 'AUD',
  enabled: true,
  rules: [
    { maxAmount: 12000, workflowMode: 'NONE' },
    { maxAmount: 16000, workflowMode: 'APPROVAL_ONLY' },
    { maxAmount: null, workflowMode: 'APPROVAL_ONLY', requiresCommittee: true, requiredApprovalCount: 2 },
  ],
};

async function configurePolicy(accessToken: string, policy: Record<string, unknown> = committeePolicy) {
  const res = await request(app)
    .put('/api/v1/organisations/me/approval-policy')
    .set(authHeader(accessToken))
    .send(policy);
  expect(res.status).toBe(200);
}

/** A Work Order already authorised via RFQ award — estimatedCost is set to
 * the awarded quote's amount, exactly matching how a real "original
 * authorised amount" comes to exist (mirrors work-order-variation-approval.
 * test.ts's identical helper). */
async function setupAwardedWorkOrder(accessToken: string, amount: number) {
  const propertyRes = await request(app).post('/api/v1/properties').set(authHeader(accessToken)).send(validProperty());
  const spaceRes = await request(app)
    .post(`/api/v1/properties/${propertyRes.body.id}/spaces`)
    .set(authHeader(accessToken))
    .send({ name: 'Rooftop Plant Room', code: 'ROOF', spaceType: 'COMMON_AREA' });
  const requestRes = await request(app)
    .post('/api/v1/maintenance-requests')
    .set(authHeader(accessToken))
    .send({
      title: 'AC not cooling',
      description: 'Rooftop condenser unit not cooling.',
      category: 'HVAC',
      priority: 'HIGH',
      propertyId: propertyRes.body.id,
      spaceId: spaceRes.body.id,
    });
  const contractorRes = await request(app)
    .post('/api/v1/contractors')
    .set(authHeader(accessToken))
    .send({
      name: 'Apex HVAC',
      email: `apex+${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`,
      tradeTypes: ['HVAC'],
    });
  const roundRes = await request(app)
    .post('/api/v1/quote-rounds')
    .set(authHeader(accessToken))
    .send({
      maintenanceRequestId: requestRes.body.id,
      title: 'Replace condenser',
      scopeDescription: 'Diagnose and repair rooftop condenser unit.',
      contractorIds: [contractorRes.body.id],
    });
  const inv = roundRes.body.invitations[0];
  await request(app).patch(`/api/v1/quotes/${inv.quoteId}/submit`).set(authHeader(accessToken)).send({ amount });
  const awardRes = await request(app)
    .post(`/api/v1/quote-rounds/${roundRes.body.id}/award`)
    .set(authHeader(accessToken))
    .send({ quoteId: inv.quoteId });

  return {
    workOrderId: awardRes.body.workOrder.id as string,
    maintenanceRequestId: requestRes.body.id as string,
    propertyId: propertyRes.body.id as string,
  };
}

async function createVariation(
  accessToken: string,
  workOrderId: string,
  amountDelta: number,
  description = 'Additional scope',
) {
  const res = await request(app)
    .post(`/api/v1/work-order-variations/work-order/${workOrderId}`)
    .set(authHeader(accessToken))
    .send({ description, amountDelta });
  expect(res.status).toBe(201);
  return res.body as { id: string; requiredWorkflowMode: string | null };
}

async function approveVariation(accessToken: string, variationId: string) {
  return request(app).post(`/api/v1/work-order-variations/${variationId}/approve`).set(authHeader(accessToken));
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

async function requestVariationCommittee(
  accessToken: string,
  variationId: string,
  scopeDescription = 'Additional scope requiring committee sign-off.',
) {
  return request(app)
    .post(`/api/v1/work-order-variations/${variationId}/committee-approval-requests`)
    .set(authHeader(accessToken))
    .send({ scopeDescription });
}

async function decide(token: string, committeeRequestId: string, body: Record<string, unknown>) {
  return request(app)
    .post(`/api/v1/committee/approval-requests/${committeeRequestId}/decide`)
    .set(authHeader(token))
    .send(body);
}

async function getSummary(accessToken: string, workOrderId: string) {
  const res = await request(app)
    .get(`/api/v1/work-order-variations/work-order/${workOrderId}/commercial-summary`)
    .set(authHeader(accessToken));
  return res.body as { authorisedTotal: number };
}

describe('work order variation + committee integration (M3 chokepoint #3)', () => {
  beforeEach(async () => {
    await resetDb();
  });

  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('a variation within delegated manager authority is approved directly, with no committee request possible', async () => {
    const { accessToken } = await registerTestUser(app);
    await configurePolicy(accessToken);
    const { workOrderId } = await setupAwardedWorkOrder(accessToken, 10000);

    // Revised total 13,000 — band 2 (APPROVAL_ONLY), well under the
    // committee band even though it is well above the variation's own
    // amount alone.
    const variation = await createVariation(accessToken, workOrderId, 3000);
    expect(variation.requiredWorkflowMode).toBe('APPROVAL_ONLY');

    await request(app)
      .patch(`/api/v1/work-order-variations/${variation.id}/workflow-mode`)
      .set(authHeader(accessToken))
      .send({ workflowMode: 'APPROVAL_ONLY' });

    const approve = await approveVariation(accessToken, variation.id);
    expect(approve.status).toBe(200);
    expect(approve.body.status).toBe('APPROVED');

    // No committee request can be opened for an amount that doesn't
    // require one.
    const committeeAttempt = await requestVariationCommittee(accessToken, variation.id);
    expect(committeeAttempt.status).toBe(409);

    expect((await getSummary(accessToken, workOrderId)).authorisedTotal).toBe(13000);
  });

  it('a variation exceeding delegated authority requires committee approval, blocks unilateral approval, and is resolved by collective decision', async () => {
    const owner = await registerTestUser(app);
    await configurePolicy(owner.accessToken);
    const { workOrderId, propertyId } = await setupAwardedWorkOrder(owner.accessToken, 10000);

    // Revised total 18,000 — band 3: committee approval required.
    const variation = await createVariation(owner.accessToken, workOrderId, 8000);
    expect(variation.requiredWorkflowMode).toBe('APPROVAL_ONLY');

    const snapshot = await testPrisma.workOrderVariation.findUniqueOrThrow({ where: { id: variation.id } });
    expect((snapshot.approvalPolicySnapshot as { committeeApprovalRequired?: boolean }).committeeApprovalRequired).toBe(
      true,
    );

    // A single-actor approve attempt is refused outright.
    const directApprove = await approveVariation(owner.accessToken, variation.id);
    expect(directApprove.status).toBe(409);

    // Confirming the suggested workflow is the same manager step that
    // precedes committee resolution on the quote path (setUpGoverningQuote
    // in committee-approval.test.ts) — approveViaCommitteeDecision/
    // rejectViaCommitteeDecision only act once this has happened.
    await request(app)
      .patch(`/api/v1/work-order-variations/${variation.id}/workflow-mode`)
      .set(authHeader(owner.accessToken))
      .send({ workflowMode: 'APPROVAL_ONLY' });

    const memberA = await addCommitteeMember(owner.accessToken, propertyId);
    const memberB = await addCommitteeMember(owner.accessToken, propertyId);

    const createRes = await requestVariationCommittee(owner.accessToken, variation.id);
    expect(createRes.status).toBe(201);
    expect(createRes.body.requiredApprovalCount).toBe(2);
    expect(createRes.body.status).toBe('PENDING');
    const committeeRequestId = createRes.body.id as string;

    const tokenA = residentAccessToken(memberA.userId, owner.organisationId, memberA.contactId);
    const tokenB = residentAccessToken(memberB.userId, owner.organisationId, memberB.contactId);

    const first = await decide(tokenA, committeeRequestId, {
      decisionType: 'APPROVE_VARIATION',
      approvedVariationId: variation.id,
    });
    expect(first.status).toBe(201);
    expect(first.body.resolved).toBeNull();

    const second = await decide(tokenB, committeeRequestId, {
      decisionType: 'APPROVE_VARIATION',
      approvedVariationId: variation.id,
    });
    expect(second.status).toBe(201);
    expect(second.body.resolved).toMatchObject({ status: 'APPROVED', outcome: 'VARIATION_APPROVED' });

    const approvedVariation = await testPrisma.workOrderVariation.findUniqueOrThrow({ where: { id: variation.id } });
    expect(approvedVariation.status).toBe('APPROVED');
    expect(approvedVariation.approvalStatus).toBe('APPROVED');
    expect(approvedVariation.approvedByUserId).toBeNull();

    expect((await getSummary(owner.accessToken, workOrderId)).authorisedTotal).toBe(18000);
  });

  it('cumulative variations crossing the committee threshold: a second variation is gated by the FIRST variation\'s already-approved amount, not its own delta alone', async () => {
    const { accessToken } = await registerTestUser(app);
    await configurePolicy(accessToken);
    const { workOrderId } = await setupAwardedWorkOrder(accessToken, 10000);

    // Variation A: 3,000 -> revised 13,000 -> band 2, approved directly.
    const a = await createVariation(accessToken, workOrderId, 3000);
    expect(a.requiredWorkflowMode).toBe('APPROVAL_ONLY');
    await request(app)
      .patch(`/api/v1/work-order-variations/${a.id}/workflow-mode`)
      .set(authHeader(accessToken))
      .send({ workflowMode: 'APPROVAL_ONLY' });
    const approveA = await approveVariation(accessToken, a.id);
    expect(approveA.status).toBe(200);
    expect((await getSummary(accessToken, workOrderId)).authorisedTotal).toBe(13000);

    // Variation B: only 4,000 on its OWN — well within band 2 if evaluated
    // in isolation — but revised total is now 13,000 + 4,000 = 17,000,
    // crossing into band 3. The cumulative total, not B's own amount,
    // must be what decides this.
    const b = await createVariation(accessToken, workOrderId, 4000);
    expect(b.requiredWorkflowMode).toBe('APPROVAL_ONLY');
    const directApprove = await approveVariation(accessToken, b.id);
    expect(directApprove.status).toBe(409);
  });

  it('multiple variations left simultaneously PENDING cannot combine to bypass the committee threshold', async () => {
    const owner = await registerTestUser(app);
    await configurePolicy(owner.accessToken);
    const { workOrderId, propertyId } = await setupAwardedWorkOrder(owner.accessToken, 10000);

    // Both created while the Work Order's authorised total is still just
    // the original 10,000 (neither variation is approved yet) — each is
    // independently evaluated at 10,000 + 4,000 = 14,000, band 2, with no
    // visibility of the other's pending delta.
    const vA = await createVariation(owner.accessToken, workOrderId, 4000, 'Scope A');
    const vB = await createVariation(owner.accessToken, workOrderId, 4000, 'Scope B');
    expect(vA.requiredWorkflowMode).toBe('APPROVAL_ONLY');
    expect(vB.requiredWorkflowMode).toBe('APPROVAL_ONLY');

    await request(app)
      .patch(`/api/v1/work-order-variations/${vA.id}/workflow-mode`)
      .set(authHeader(owner.accessToken))
      .send({ workflowMode: 'APPROVAL_ONLY' });
    await request(app)
      .patch(`/api/v1/work-order-variations/${vB.id}/workflow-mode`)
      .set(authHeader(owner.accessToken))
      .send({ workflowMode: 'APPROVAL_ONLY' });

    // Approving A alone is fine — 10,000 + 4,000 = 14,000, still band 2.
    const approveA = await approveVariation(owner.accessToken, vA.id);
    expect(approveA.status).toBe(200);
    expect((await getSummary(owner.accessToken, workOrderId)).authorisedTotal).toBe(14000);

    // Approving B next would bring the REAL total to 14,000 + 4,000 =
    // 18,000 — band 3 — even though B's own creation-time snapshot still
    // says APPROVAL_ONLY/no-committee. The fresh re-check in approve()
    // must catch this and refuse, closing the "approval threshold bypass
    // through multiple smaller variations" gap (M3 design doc §2).
    const approveB = await approveVariation(owner.accessToken, vB.id);
    expect(approveB.status).toBe(409);

    // B can still be finished — legitimately, through the committee path.
    const memberA = await addCommitteeMember(owner.accessToken, propertyId);
    const memberB = await addCommitteeMember(owner.accessToken, propertyId);
    const createRes = await requestVariationCommittee(owner.accessToken, vB.id);
    expect(createRes.status).toBe(201);
    const committeeRequestId = createRes.body.id as string;

    const tokenA = residentAccessToken(memberA.userId, owner.organisationId, memberA.contactId);
    const tokenB = residentAccessToken(memberB.userId, owner.organisationId, memberB.contactId);
    await decide(tokenA, committeeRequestId, { decisionType: 'APPROVE_VARIATION', approvedVariationId: vB.id });
    const resolved = await decide(tokenB, committeeRequestId, {
      decisionType: 'APPROVE_VARIATION',
      approvedVariationId: vB.id,
    });
    expect(resolved.body.resolved).toMatchObject({ status: 'APPROVED', outcome: 'VARIATION_APPROVED' });

    expect((await getSummary(owner.accessToken, workOrderId)).authorisedTotal).toBe(18000);
  });

  it('different committee members approving different decision targets on the same work order resolve independently', async () => {
    const owner = await registerTestUser(app);
    await configurePolicy(owner.accessToken);
    const { workOrderId, propertyId } = await setupAwardedWorkOrder(owner.accessToken, 10000);

    // Two independent, large variations — each individually in band 3.
    const vC = await createVariation(owner.accessToken, workOrderId, 9000, 'Scope C');
    const vD = await createVariation(owner.accessToken, workOrderId, 9500, 'Scope D');
    expect(vC.requiredWorkflowMode).toBe('APPROVAL_ONLY');
    expect(vD.requiredWorkflowMode).toBe('APPROVAL_ONLY');
    await request(app)
      .patch(`/api/v1/work-order-variations/${vC.id}/workflow-mode`)
      .set(authHeader(owner.accessToken))
      .send({ workflowMode: 'APPROVAL_ONLY' });
    await request(app)
      .patch(`/api/v1/work-order-variations/${vD.id}/workflow-mode`)
      .set(authHeader(owner.accessToken))
      .send({ workflowMode: 'APPROVAL_ONLY' });

    const m1 = await addCommitteeMember(owner.accessToken, propertyId);
    const m2 = await addCommitteeMember(owner.accessToken, propertyId);
    const m3 = await addCommitteeMember(owner.accessToken, propertyId);
    const t1 = residentAccessToken(m1.userId, owner.organisationId, m1.contactId);
    const t2 = residentAccessToken(m2.userId, owner.organisationId, m2.contactId);
    const t3 = residentAccessToken(m3.userId, owner.organisationId, m3.contactId);

    const reqC = (await requestVariationCommittee(owner.accessToken, vC.id)).body.id as string;
    const reqD = (await requestVariationCommittee(owner.accessToken, vD.id)).body.id as string;

    // Member 1 decides on BOTH requests — a member deciding on more than
    // one target is fine; only one decision per member PER REQUEST is
    // disallowed.
    await decide(t1, reqC, { decisionType: 'APPROVE_VARIATION', approvedVariationId: vC.id });
    await decide(t1, reqD, { decisionType: 'APPROVE_VARIATION', approvedVariationId: vD.id });

    const resolveC = await decide(t2, reqC, { decisionType: 'APPROVE_VARIATION', approvedVariationId: vC.id });
    expect(resolveC.body.resolved).toMatchObject({ status: 'APPROVED', outcome: 'VARIATION_APPROVED' });

    const resolveD = await decide(t3, reqD, { decisionType: 'APPROVE_VARIATION', approvedVariationId: vD.id });
    expect(resolveD.body.resolved).toMatchObject({ status: 'APPROVED', outcome: 'VARIATION_APPROVED' });

    const cRow = await testPrisma.workOrderVariation.findUniqueOrThrow({ where: { id: vC.id } });
    const dRow = await testPrisma.workOrderVariation.findUniqueOrThrow({ where: { id: vD.id } });
    expect(cRow.status).toBe('APPROVED');
    expect(dRow.status).toBe('APPROVED');

    const decisions = await testPrisma.committeeDecision.findMany({
      where: { requestId: { in: [reqC, reqD] } },
    });
    expect(decisions.filter((d) => d.approvedVariationId === vC.id)).toHaveLength(2);
    expect(decisions.filter((d) => d.approvedVariationId === vD.id)).toHaveLength(2);

    expect((await getSummary(owner.accessToken, workOrderId)).authorisedTotal).toBe(10000 + 9000 + 9500);
  });

  it('a material change to a pending variation request supersedes it, and the committee can still reject the variation', async () => {
    const owner = await registerTestUser(app);
    await configurePolicy(owner.accessToken);
    const { workOrderId, propertyId } = await setupAwardedWorkOrder(owner.accessToken, 10000);

    const variation = await createVariation(owner.accessToken, workOrderId, 7000);
    expect(variation.requiredWorkflowMode).toBe('APPROVAL_ONLY');

    const memberA = await addCommitteeMember(owner.accessToken, propertyId);
    const memberB = await addCommitteeMember(owner.accessToken, propertyId);
    const tokenA = residentAccessToken(memberA.userId, owner.organisationId, memberA.contactId);
    const tokenB = residentAccessToken(memberB.userId, owner.organisationId, memberB.contactId);

    const firstRequest = await requestVariationCommittee(owner.accessToken, variation.id, 'Initial scope description.');
    expect(firstRequest.status).toBe(201);
    const firstRequestId = firstRequest.body.id as string;

    // A material change to the still-pending variation (e.g. a revised
    // scope note) resubmits it — the prior request is superseded, never
    // left dangling as a second, independently-resolvable PENDING request
    // for the same variation.
    const secondRequest = await requestVariationCommittee(
      owner.accessToken,
      variation.id,
      'Revised scope description after client walkthrough.',
    );
    expect(secondRequest.status).toBe(201);
    const secondRequestId = secondRequest.body.id as string;
    expect(secondRequestId).not.toBe(firstRequestId);

    const supersededRequest = await testPrisma.committeeApprovalRequest.findUniqueOrThrow({
      where: { id: firstRequestId },
    });
    expect(supersededRequest.status).toBe('SUPERSEDED');
    expect(supersededRequest.supersededByRequestId).toBe(secondRequestId);

    // The superseded request can no longer be decided on.
    const staleDecision = await decide(tokenA, firstRequestId, {
      decisionType: 'APPROVE_VARIATION',
      approvedVariationId: variation.id,
    });
    expect(staleDecision.status).toBe(409);

    const first = await decide(tokenA, secondRequestId, {
      decisionType: 'REJECT_VARIATION',
      rejectionReason: 'Scope creep — not agreed with the owners corporation.',
    });
    expect(first.status).toBe(201);
    expect(first.body.resolved).toBeNull();

    const second = await decide(tokenB, secondRequestId, {
      decisionType: 'REJECT_VARIATION',
      rejectionReason: 'Agreed — defer to next round.',
    });
    expect(second.status).toBe(201);
    expect(second.body.resolved).toMatchObject({ status: 'REJECTED', outcome: 'VARIATION_REJECTED' });

    const rejectedVariation = await testPrisma.workOrderVariation.findUniqueOrThrow({ where: { id: variation.id } });
    expect(rejectedVariation.status).toBe('REJECTED');
    expect(rejectedVariation.approvalStatus).toBe('REJECTED');

    expect((await getSummary(owner.accessToken, workOrderId)).authorisedTotal).toBe(10000);
  });

  it('concurrent approvals of two independent variations on the same work order both complete without a lost update', async () => {
    const { accessToken } = await registerTestUser(app);
    await configurePolicy(accessToken);
    const { workOrderId } = await setupAwardedWorkOrder(accessToken, 10000);

    const v1 = await createVariation(accessToken, workOrderId, 1000, 'Scope 1'); // NONE
    const v2 = await createVariation(accessToken, workOrderId, 1500, 'Scope 2'); // NONE
    expect(v1.requiredWorkflowMode).toBe('NONE');
    expect(v2.requiredWorkflowMode).toBe('NONE');

    const [r1, r2] = await Promise.all([approveVariation(accessToken, v1.id), approveVariation(accessToken, v2.id)]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);

    expect((await getSummary(accessToken, workOrderId)).authorisedTotal).toBe(12500);
  });

  it('organisation isolation: another organisation cannot see, request, or decide on this variation\'s committee approval', async () => {
    const owner = await registerTestUser(app);
    await configurePolicy(owner.accessToken);
    const { workOrderId, propertyId } = await setupAwardedWorkOrder(owner.accessToken, 10000);
    const variation = await createVariation(owner.accessToken, workOrderId, 8000);
    const member = await addCommitteeMember(owner.accessToken, propertyId);
    const createRes = await requestVariationCommittee(owner.accessToken, variation.id);
    const committeeRequestId = createRes.body.id as string;

    const other = await registerTestUser(app);

    const otherCreate = await requestVariationCommittee(other.accessToken, variation.id);
    expect([403, 404]).toContain(otherCreate.status);

    // The list route's capability check is property-scoped, not
    // variation-scoped (fromVariationParam resolves no property at all for
    // a variation outside the caller's own organisation), so the real
    // isolation guarantee here is the service's own organisationId-scoped
    // query returning nothing — never a leaked 200 with someone else's
    // request in it.
    const otherList = await request(app)
      .get(`/api/v1/work-order-variations/${variation.id}/committee-approval-requests`)
      .set(authHeader(other.accessToken));
    expect(otherList.status).toBe(200);
    expect(otherList.body.data).toEqual([]);

    // A resident membership from the OTHER organisation can never satisfy
    // this request's own organisationId-scoped lookup.
    const otherToken = residentAccessToken(member.userId, other.organisationId, member.contactId);
    const otherDecide = await decide(otherToken, committeeRequestId, {
      decisionType: 'APPROVE_VARIATION',
      approvedVariationId: variation.id,
    });
    expect([403, 404]).toContain(otherDecide.status);
  });

  it('budget impact is evaluated without double-counting the work order\'s own existing commitment', async () => {
    const owner = await registerTestUser(app, {});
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

    await request(app)
      .post(`/api/v1/properties/${propertyId}/strata/enable`)
      .set(authHeader(owner.accessToken))
      .send({ strataPlanNumber: 'SP90001' });
    const lotsRes = await request(app)
      .put(`/api/v1/properties/${propertyId}/strata/lots`)
      .set(authHeader(owner.accessToken))
      .send({ lots: [{ kind: 'new', name: 'Lot 1', code: 'L1', unitsOfEntitlement: 100 }] });
    await request(app).post(`/api/v1/properties/${propertyId}/strata/complete`).set(authHeader(owner.accessToken));

    await request(app)
      .post(`/api/v1/properties/${propertyId}/financials`)
      .set(authHeader(owner.accessToken))
      .send({ financialYearStartDate: '2026-07-01', financialYearEndDate: '2027-06-30', cutoverDate: '2026-10-01' });
    await request(app)
      .post(`/api/v1/properties/${propertyId}/financials/funds`)
      .set(authHeader(owner.accessToken))
      .send({ fundType: 'ADMINISTRATION' });
    const fundsRes = await request(app)
      .post(`/api/v1/properties/${propertyId}/financials/funds`)
      .set(authHeader(owner.accessToken))
      .send({ fundType: 'CAPITAL_WORKS' });
    const administrationFundId = (fundsRes.body.funds as Array<{ id: string; fundType: string }>).find(
      (f) => f.fundType === 'ADMINISTRATION',
    )!.id;

    const lots = lotsRes.body.lots as Array<{ spaceId: string }>;
    await request(app)
      .put(`/api/v1/properties/${propertyId}/financials/lot-positions`)
      .set(authHeader(owner.accessToken))
      .send({ positions: [{ spaceId: lots[0]!.spaceId, amountOwing: 0, creditBalance: 0, asOfDate: '2026-10-01' }] });

    const expenseRes = await request(app)
      .post(`/api/v1/properties/${propertyId}/financials/accounts`)
      .set(authHeader(owner.accessToken))
      .send({ code: '500000', name: 'Repairs & Maintenance', classification: 'EXPENSE' });
    const expenseId = expenseRes.body.id as string;

    await request(app)
      .post(`/api/v1/properties/${propertyId}/financials/periods`)
      .set(authHeader(owner.accessToken))
      .send({ startDate: '2026-07-01', endDate: '2026-12-31' });
    await request(app).post(`/api/v1/properties/${propertyId}/financials/activate`).set(authHeader(owner.accessToken));

    const budgetRes = await request(app)
      .post(`/api/v1/properties/${propertyId}/financials/budgets`)
      .set(authHeader(owner.accessToken))
      .send({ financialYearStartDate: '2026-07-01', financialYearEndDate: '2027-06-30' });
    const budgetId = budgetRes.body.id as string;
    const lineRes = await request(app)
      .post(`/api/v1/properties/${propertyId}/financials/budgets/${budgetId}/lines`)
      .set(authHeader(owner.accessToken))
      .send({ financialFundId: administrationFundId, accountId: expenseId, category: 'Repairs', plannedAmount: 10000 });
    const lineId = (lineRes.body.lines as Array<{ id: string; accountId: string | null }>).find(
      (l) => l.accountId === expenseId,
    )!.id;
    await request(app).post(`/api/v1/properties/${propertyId}/financials/budgets/${budgetId}/approve`).set(authHeader(owner.accessToken));
    await request(app).post(`/api/v1/properties/${propertyId}/financials/budgets/${budgetId}/activate`).set(authHeader(owner.accessToken));

    const maintenanceRequestRes = await request(app)
      .post('/api/v1/maintenance-requests')
      .set(authHeader(owner.accessToken))
      .send({ propertyId, title: 'Fix the lift', description: 'Lift is stuck.', category: 'STRUCTURAL', priority: 'HIGH' });
    const maintenanceRequestId = maintenanceRequestRes.body.id as string;

    const workOrderRes = await request(app)
      .post('/api/v1/work-orders')
      .set(authHeader(owner.accessToken))
      .send({ maintenanceRequestId, title: 'Lift repair', description: 'Engage a lift technician', priority: 'HIGH' });
    const workOrderId = workOrderRes.body.id as string;
    // No cost/contractor yet — releases immediately under the pre-existing
    // "nothing to wait for" rule (same as purchase-commitments.test.ts's
    // own createWorkOrder helper).
    await request(app).patch(`/api/v1/work-orders/${workOrderId}/status`).set(authHeader(owner.accessToken)).send({ status: 'READY' });
    await request(app)
      .patch(`/api/v1/work-orders/${workOrderId}/cost`)
      .set(authHeader(owner.accessToken))
      .send({ estimatedCost: 8000 });

    await request(app)
      .patch(`/api/v1/maintenance-requests/${maintenanceRequestId}/financial-allocation`)
      .set(authHeader(owner.accessToken))
      .send({ financialBudgetLineId: lineId });

    // This Work Order's own existing commitment — 8,000, matching the
    // original authorised amount just set above. M6 final remediation
    // (design doc §20.2): the manual POST /purchase-commitments endpoint now
    // refuses a maintenance-linked work order (its commitment is created
    // only at formal issuance), so the commitment is written through the
    // same service-level path issuance uses, with the origin issuance
    // records. What this test asserts — the variation's budget impact
    // excludes the work order's OWN commitment — is unchanged.
    const commitment = await testPrisma.$transaction((tx) =>
      new PurchaseCommitmentService(testPrisma).createCommitmentWithinTransaction(
        tx,
        owner.organisationId,
        { userId: owner.userId, organisationId: owner.organisationId, orgRole: 'OWNER' },
        { workOrderId, financialBudgetLineId: lineId, amount: '8000.00' },
        { origin: 'WORK_ORDER_ISSUANCE', source: { sourceType: 'WORK_ORDER_ISSUANCE', sourceId: workOrderId } },
      ),
    );
    expect(commitment.commitmentId).toBeTruthy();

    // A policy where only an over-budget amount (never the amount alone)
    // triggers committee approval — isolates the budget-impact
    // calculation from the ordinary amount-banded rule.
    await configurePolicy(owner.accessToken, {
      currencyCode: 'AUD',
      enabled: true,
      rules: [{ maxAmount: null, workflowMode: 'APPROVAL_ONLY', requiresCommittee: false, overBudgetRequiresCommittee: true }],
    });

    // Revised total = 8,000 (original) + 1,500 (this variation) = 9,500.
    // Available budget, with this Work Order's own 8,000 commitment
    // correctly EXCLUDED, is the full 10,000 planned (no other
    // commitments, no actuals posted yet) — 10,000 - 9,500 = 500
    // headroom, so this must NOT trip the over-budget committee rule.
    // Had the exclusion been skipped (double-counting the existing
    // commitment), available would have been computed as only
    // 10,000 - 8,000 = 2,000, and 2,000 - 9,500 would be deeply
    // negative — exactly the bug this guards against.
    const variation = await createVariation(owner.accessToken, workOrderId, 1500);
    const row = await testPrisma.workOrderVariation.findUniqueOrThrow({ where: { id: variation.id } });
    const snapshot = row.approvalPolicySnapshot as {
      committeeApprovalRequired: boolean;
      overBudgetTriggeredCommittee: boolean;
    };
    expect(snapshot.overBudgetTriggeredCommittee).toBe(false);
    expect(snapshot.committeeApprovalRequired).toBe(false);
    expect(variation.requiredWorkflowMode).toBe('APPROVAL_ONLY');
  });
});

