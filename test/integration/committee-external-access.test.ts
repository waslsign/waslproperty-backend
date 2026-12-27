import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import { authHeader, registerTestUser, residentAccessToken } from '../helpers/auth.js';

const { sendMock, presignPutMock, presignGetMock } = vi.hoisted(() => ({
  sendMock: vi.fn().mockResolvedValue(undefined),
  presignPutMock: vi.fn(async (key: string) => `https://s3.example.com/${key}?upload=1`),
  presignGetMock: vi.fn(async (key: string) => `https://s3.example.com/${key}?download=1`),
}));

vi.mock('../../src/lib/email.js', () => ({
  emailService: { send: sendMock },
}));

vi.mock('../../src/lib/s3.js', () => ({
  presignPut: presignPutMock,
  presignGet: presignGetMock,
}));

/**
 * M3 §9/§11.5 — the external, unauthenticated committee-approval
 * subsystem: a link emailed to each eligible committee member, a minimal
 * non-confidential preview (no OTP), the full pack gated behind a verified
 * one-time code, and the combined verify-and-decide step
 * (CommitteeExternalAccessService). Shares the exact same
 * CommitteeDecisionService tallying/dispatch logic the authenticated
 * portal uses (§9.3) — see "shared decision logic" test below.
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
        { maxAmount: null, workflowMode: 'APPROVAL_ONLY', requiresCommittee: true, requiredApprovalCount },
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
    membershipId: res.body.id as string,
    userId: res.body.contact.userId as string,
    contactId: res.body.contactId as string,
    email,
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
  const confirmRes = await request(app)
    .patch(`/api/v1/quotes/${quote.id}/workflow-mode`)
    .set(authHeader(accessToken))
    .send({ workflowMode: quote.workflowMode });
  expect(confirmRes.status).toBe(200);

  return { workOrderId, quoteId: quote.id };
}

async function createCommitteeRequest(
  accessToken: string,
  maintenanceRequestId: string,
  overrides: Record<string, unknown> = {},
) {
  const res = await request(app)
    .post(`/api/v1/maintenance-requests/${maintenanceRequestId}/committee-approval-requests`)
    .set(authHeader(accessToken))
    .send({ scopeDescription: 'Replace storm-damaged lobby roof membrane.', ...overrides });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

/** Mirrors committee-approval.test.ts's own helper of the same name —
 * inserts a QuoteComparisonSummary directly rather than driving a real AI
 * call (already covered end-to-end by quote-comparison-ai.test.ts). */
async function createComparisonSummary(
  organisationId: string,
  maintenanceRequestId: string,
  quoteIds: string[],
  generatedByUserId: string,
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
      status: 'REVIEWED',
      reviewedAt: new Date(),
      reviewedByUserId: generatedByUserId,
      generatedByUserId,
      generatedAt: new Date(),
    },
  });
}

/** Extracts the raw token from the last invitation email sent to `email`,
 * mirroring invites.test.ts's own activationLinkToken() helper. */
function tokenFromLastEmailTo(email: string): string {
  const call = [...sendMock.mock.calls].reverse().find((c) => c[0]?.to === email);
  if (!call) throw new Error(`No email sent to ${email}`);
  const html = call[0].html as string;
  const match = /committee-approval\/([a-f0-9]+)/.exec(html);
  if (!match) throw new Error(`No committee-approval link found in the email sent to ${email}`);
  return match[1] as string;
}

/** Extracts the 6-digit OTP from the last OTP email sent to `email`. */
function otpFromLastEmailTo(email: string): string {
  const call = [...sendMock.mock.calls].reverse().find((c) => c[0]?.to === email);
  if (!call) throw new Error(`No OTP email sent to ${email}`);
  const text = call[0].text as string;
  const match = /^(\d{6})$/m.exec(text);
  if (!match) throw new Error(`No 6-digit code found in the OTP email sent to ${email}`);
  return match[1] as string;
}

describe('M3: external committee approval access (token + OTP)', () => {
  beforeEach(async () => {
    await resetDb();
    sendMock.mockClear();
  });

  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('emails each eligible committee member a distinct link, and the preview exposes no confidential detail without OTP', async () => {
    const owner = await registerTestUser(app);
    const { propertyId, maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    await setCommitteeOrgPolicy(owner.accessToken, 2);
    const contractorId = await createContractor(owner.accessToken);
    await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 50000);

    const memberA = await addCommitteeMember(owner.accessToken, propertyId);
    const memberB = await addCommitteeMember(owner.accessToken, propertyId);

    await createCommitteeRequest(owner.accessToken, maintenanceRequestId);

    const tokenA = tokenFromLastEmailTo(memberA.email);
    const tokenB = tokenFromLastEmailTo(memberB.email);
    expect(tokenA).not.toBe(tokenB);

    const preview = await request(app).get(`/api/v1/committee-approval/${tokenA}`);
    expect(preview.status).toBe(200);
    expect(preview.body.verified).toBe(false);
    expect(preview.body.request.status).toBe('PENDING');
    // No amount, scope, quote, or document detail anywhere in the preview.
    expect(preview.body.pack).toBeUndefined();
    expect(JSON.stringify(preview.body)).not.toMatch(/50000|scopeDescription|quotesSnapshot/);

    // The full pack is refused until this token's OTP has been verified.
    const detailsBeforeVerify = await request(app).get(`/api/v1/committee-approval/${tokenA}/details`);
    expect(detailsBeforeVerify.status).toBe(401);
  });

  it('verifying a requested code unlocks the full pack without consuming it, and the same code still decides', async () => {
    const owner = await registerTestUser(app);
    const { propertyId, maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    await setCommitteeOrgPolicy(owner.accessToken, 1);
    const contractorId = await createContractor(owner.accessToken);
    const { workOrderId, quoteId } = await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 50000);
    const member = await addCommitteeMember(owner.accessToken, propertyId);
    await createCommitteeRequest(owner.accessToken, maintenanceRequestId);
    const token = tokenFromLastEmailTo(member.email);

    const otpReq = await request(app).post(`/api/v1/committee-approval/${token}/request-otp`);
    expect(otpReq.status).toBe(201);
    const otp = otpFromLastEmailTo(member.email);

    const verify = await request(app).post(`/api/v1/committee-approval/${token}/verify-otp`).send({ otp });
    expect(verify.status).toBe(201);
    expect(verify.body.verified).toBe(true);
    const sessionToken = verify.body.sessionToken as string;
    expect(sessionToken).toBeTruthy();

    // M5 final-acceptance §4 — otpVerifiedAt alone is no longer enough;
    // the caller must also present the verification-session secret this
    // browser was just issued.
    const detailsWithoutSession = await request(app).get(`/api/v1/committee-approval/${token}/details`);
    expect(detailsWithoutSession.status).toBe(401);

    const details = await request(app)
      .get(`/api/v1/committee-approval/${token}/details`)
      .set('X-Committee-Verification-Session', sessionToken);
    expect(details.status).toBe(200);
    expect(details.body.scopeDescription).toBe('Replace storm-damaged lobby roof membrane.');
    expect(details.body.quotesSnapshot).toBeTruthy();

    const previewAfterVerify = await request(app).get(`/api/v1/committee-approval/${token}`);
    expect(previewAfterVerify.body.verified).toBe(true);

    // The exact same, still-unconsumed code now completes the decision.
    const decide = await request(app)
      .post(`/api/v1/committee-approval/${token}/decide`)
      .send({ otp, decisionType: 'APPROVE_QUOTE', approvedQuoteId: quoteId });
    expect(decide.status).toBe(201);
    expect(decide.body.resolved).toMatchObject({ status: 'APPROVED', outcome: 'QUOTE_APPROVED' });

    const approvedQuote = await testPrisma.contractorQuote.findUniqueOrThrow({ where: { id: quoteId } });
    expect(approvedQuote.approvalStatus).toBe('APPROVED');
    const workOrderAfter = await request(app).get(`/api/v1/work-orders/${workOrderId}`).set(authHeader(owner.accessToken));
    expect(workOrderAfter.body.status).toBe('READY');
  });

  it('rejects an incorrect code, counts attempts, locks out after 5, and requires a fresh code afterwards', async () => {
    const owner = await registerTestUser(app);
    const { propertyId, maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    await setCommitteeOrgPolicy(owner.accessToken, 1);
    const contractorId = await createContractor(owner.accessToken);
    const { quoteId } = await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 50000);
    const member = await addCommitteeMember(owner.accessToken, propertyId);
    await createCommitteeRequest(owner.accessToken, maintenanceRequestId);
    const token = tokenFromLastEmailTo(member.email);

    await request(app).post(`/api/v1/committee-approval/${token}/request-otp`).expect(201);

    for (let i = 0; i < 5; i++) {
      const wrong = await request(app)
        .post(`/api/v1/committee-approval/${token}/decide`)
        .send({ otp: '000000', decisionType: 'APPROVE_QUOTE', approvedQuoteId: quoteId });
      expect(wrong.status).toBe(401);
    }

    // Attempt budget exhausted — even the CORRECT code is now refused
    // without a fresh request-otp call.
    const otp = otpFromLastEmailTo(member.email);
    const lockedOut = await request(app)
      .post(`/api/v1/committee-approval/${token}/decide`)
      .send({ otp, decisionType: 'APPROVE_QUOTE', approvedQuoteId: quoteId });
    expect(lockedOut.status).toBe(409);

    await request(app).post(`/api/v1/committee-approval/${token}/request-otp`).expect(201);
    const freshOtp = otpFromLastEmailTo(member.email);
    const decide = await request(app)
      .post(`/api/v1/committee-approval/${token}/decide`)
      .send({ otp: freshOtp, decisionType: 'APPROVE_QUOTE', approvedQuoteId: quoteId });
    expect(decide.status).toBe(201);
  });

  it('a verified-but-unconsumed code cannot be replayed to decide twice — the OTP is single-use at the moment it actually decides', async () => {
    const owner = await registerTestUser(app);
    const { propertyId, maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    await setCommitteeOrgPolicy(owner.accessToken, 2);
    const contractorId = await createContractor(owner.accessToken);
    const { quoteId } = await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 50000);
    const memberA = await addCommitteeMember(owner.accessToken, propertyId);
    await addCommitteeMember(owner.accessToken, propertyId); // second member — quorum=2, so memberA alone can't resolve it
    await createCommitteeRequest(owner.accessToken, maintenanceRequestId);
    const tokenA = tokenFromLastEmailTo(memberA.email);

    await request(app).post(`/api/v1/committee-approval/${tokenA}/request-otp`).expect(201);
    const otp = otpFromLastEmailTo(memberA.email);

    const first = await request(app)
      .post(`/api/v1/committee-approval/${tokenA}/decide`)
      .send({ otp, decisionType: 'APPROVE_QUOTE', approvedQuoteId: quoteId });
    expect(first.status).toBe(201);
    expect(first.body.resolved).toBeNull(); // quorum is 2 — not yet resolved, request still PENDING

    // Replaying the exact same code (now cleared) must fail — "request a
    // new verification code," never a second successful decision.
    const replay = await request(app)
      .post(`/api/v1/committee-approval/${tokenA}/decide`)
      .send({ otp, decisionType: 'APPROVE_QUOTE', approvedQuoteId: quoteId });
    expect(replay.status).toBe(409);

    const decisions = await testPrisma.committeeDecision.findMany({ where: { propertyMembershipId: memberA.membershipId } });
    expect(decisions).toHaveLength(1);
  });

  it('concurrent incorrect-code decide attempts cannot bypass the 5-attempt lockout — the row lock serializes the check-then-increment', async () => {
    const owner = await registerTestUser(app);
    const { propertyId, maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    await setCommitteeOrgPolicy(owner.accessToken, 1);
    const contractorId = await createContractor(owner.accessToken);
    const { quoteId } = await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 50000);
    const member = await addCommitteeMember(owner.accessToken, propertyId);
    await createCommitteeRequest(owner.accessToken, maintenanceRequestId);
    const token = tokenFromLastEmailTo(member.email);

    await request(app).post(`/api/v1/committee-approval/${token}/request-otp`).expect(201);

    // 8 simultaneous wrong-code decide attempts against the same token —
    // if checkAndRecordOtpAttempt's "SELECT ... FOR UPDATE" row lock did
    // not actually serialize the read-then-increment, concurrent
    // transactions could each read the same stale otpAttempts value and
    // the final count would land below 5 (lost updates), letting more
    // than 5 effective attempts through before lockout engages.
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        request(app)
          .post(`/api/v1/committee-approval/${token}/decide`)
          .send({ otp: '000000', decisionType: 'APPROVE_QUOTE', approvedQuoteId: quoteId }),
      ),
    );

    const incorrect = results.filter((r) => r.status === 401);
    const tooMany = results.filter((r) => r.status === 409);
    expect(incorrect).toHaveLength(5);
    expect(tooMany).toHaveLength(3);
    expect(incorrect.length + tooMany.length).toBe(8);

    const tokenRow = await testPrisma.committeeApprovalToken.findFirstOrThrow({
      where: { propertyMembershipId: member.membershipId },
    });
    expect(tokenRow.otpAttempts).toBe(5);

    // Attempt budget exhausted — even the correct code is refused without
    // a fresh request-otp call, exactly as the sequential-attempts test
    // already proves for the non-concurrent case.
    const otp = otpFromLastEmailTo(member.email);
    const lockedOut = await request(app)
      .post(`/api/v1/committee-approval/${token}/decide`)
      .send({ otp, decisionType: 'APPROVE_QUOTE', approvedQuoteId: quoteId });
    expect(lockedOut.status).toBe(409);

    await request(app).post(`/api/v1/committee-approval/${token}/request-otp`).expect(201);
    const freshOtp = otpFromLastEmailTo(member.email);
    const decide = await request(app)
      .post(`/api/v1/committee-approval/${token}/decide`)
      .send({ otp: freshOtp, decisionType: 'APPROVE_QUOTE', approvedQuoteId: quoteId });
    expect(decide.status).toBe(201);
  });

  it('revoking a member’s authority after they have already verified their OTP still denies document access and the decision', async () => {
    const owner = await registerTestUser(app);
    const { propertyId, maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    await setCommitteeOrgPolicy(owner.accessToken, 1);
    const contractorId = await createContractor(owner.accessToken);
    const { quoteId } = await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 50000);
    const member = await addCommitteeMember(owner.accessToken, propertyId);
    await createCommitteeRequest(owner.accessToken, maintenanceRequestId);
    const token = tokenFromLastEmailTo(member.email);

    await request(app).post(`/api/v1/committee-approval/${token}/request-otp`).expect(201);
    const otp = otpFromLastEmailTo(member.email);
    const verify = await request(app).post(`/api/v1/committee-approval/${token}/verify-otp`).send({ otp });
    expect(verify.status).toBe(201);
    const sessionToken = verify.body.sessionToken as string;

    const detailsBeforeRevoke = await request(app)
      .get(`/api/v1/committee-approval/${token}/details`)
      .set('X-Committee-Verification-Session', sessionToken);
    expect(detailsBeforeRevoke.status).toBe(200);

    // Revoke authority AFTER OTP verification but BEFORE the decision is
    // ever submitted — the still-unconsumed, already-verified code must
    // not be enough on its own.
    const endRes = await request(app)
      .post(`/api/v1/people/memberships/${member.membershipId}/end`)
      .set(authHeader(owner.accessToken));
    expect(endRes.status).toBe(200);

    const detailsAfterRevoke = await request(app)
      .get(`/api/v1/committee-approval/${token}/details`)
      .set('X-Committee-Verification-Session', sessionToken);
    expect(detailsAfterRevoke.status).toBe(404);

    const decideAfterRevoke = await request(app)
      .post(`/api/v1/committee-approval/${token}/decide`)
      .send({ otp, decisionType: 'APPROVE_QUOTE', approvedQuoteId: quoteId });
    expect(decideAfterRevoke.status).toBe(404);

    const decisions = await testPrisma.committeeDecision.findMany({
      where: { propertyMembershipId: member.membershipId },
    });
    expect(decisions).toHaveLength(0);
  });

  it('ending a committee member’s membership mid-review immediately invalidates their external link', async () => {
    const owner = await registerTestUser(app);
    const { propertyId, maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    await setCommitteeOrgPolicy(owner.accessToken, 1);
    const contractorId = await createContractor(owner.accessToken);
    await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 50000);
    const member = await addCommitteeMember(owner.accessToken, propertyId);
    await createCommitteeRequest(owner.accessToken, maintenanceRequestId);
    const token = tokenFromLastEmailTo(member.email);

    expect((await request(app).get(`/api/v1/committee-approval/${token}`)).status).toBe(200);

    const endRes = await request(app)
      .post(`/api/v1/people/memberships/${member.membershipId}/end`)
      .set(authHeader(owner.accessToken));
    expect(endRes.status).toBe(200);

    const afterEnd = await request(app).get(`/api/v1/committee-approval/${token}`);
    expect(afterEnd.status).toBe(404);

    const tokenRow = await testPrisma.committeeApprovalToken.findFirstOrThrow({
      where: { propertyMembershipId: member.membershipId },
    });
    expect(tokenRow.revokedAt).not.toBeNull();
  });

  it('resubmitting a material change revokes the superseded request’s tokens; the new request gets fresh ones', async () => {
    const owner = await registerTestUser(app);
    const { propertyId, maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    await setCommitteeOrgPolicy(owner.accessToken, 1);
    const contractorId = await createContractor(owner.accessToken);
    await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 50000);
    const member = await addCommitteeMember(owner.accessToken, propertyId);

    await createCommitteeRequest(owner.accessToken, maintenanceRequestId);
    const firstToken = tokenFromLastEmailTo(member.email);
    expect((await request(app).get(`/api/v1/committee-approval/${firstToken}`)).status).toBe(200);

    sendMock.mockClear();
    await createCommitteeRequest(owner.accessToken, maintenanceRequestId);
    const secondToken = tokenFromLastEmailTo(member.email);
    expect(secondToken).not.toBe(firstToken);

    const firstAfterResubmit = await request(app).get(`/api/v1/committee-approval/${firstToken}`);
    expect(firstAfterResubmit.status).toBe(404);

    const secondStillValid = await request(app).get(`/api/v1/committee-approval/${secondToken}`);
    expect(secondStillValid.status).toBe(200);
  });

  it('shares identical decision logic with the authenticated portal — one member decides externally, another via the portal, toward the same quorum', async () => {
    const owner = await registerTestUser(app);
    const { propertyId, maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    await setCommitteeOrgPolicy(owner.accessToken, 2);
    const contractorId = await createContractor(owner.accessToken);
    const { workOrderId, quoteId } = await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 50000);
    const memberA = await addCommitteeMember(owner.accessToken, propertyId);
    const memberB = await addCommitteeMember(owner.accessToken, propertyId);
    const committeeRequestId = await createCommitteeRequest(owner.accessToken, maintenanceRequestId);
    const tokenA = tokenFromLastEmailTo(memberA.email);

    await request(app).post(`/api/v1/committee-approval/${tokenA}/request-otp`).expect(201);
    const otp = otpFromLastEmailTo(memberA.email);
    const externalDecision = await request(app)
      .post(`/api/v1/committee-approval/${tokenA}/decide`)
      .send({ otp, decisionType: 'APPROVE_QUOTE', approvedQuoteId: quoteId });
    expect(externalDecision.status).toBe(201);
    expect(externalDecision.body.resolved).toBeNull();

    const tokenBResident = residentAccessToken(memberB.userId, owner.organisationId, memberB.contactId);
    const portalDecision = await request(app)
      .post(`/api/v1/committee/approval-requests/${committeeRequestId}/decide`)
      .set(authHeader(tokenBResident))
      .send({ decisionType: 'APPROVE_QUOTE', approvedQuoteId: quoteId });
    expect(portalDecision.status).toBe(201);
    expect(portalDecision.body.resolved).toMatchObject({ status: 'APPROVED', outcome: 'QUOTE_APPROVED' });

    const approvedQuote = await testPrisma.contractorQuote.findUniqueOrThrow({ where: { id: quoteId } });
    expect(approvedQuote.approvalStatus).toBe('APPROVED');
    const workOrderAfter = await request(app).get(`/api/v1/work-orders/${workOrderId}`).set(authHeader(owner.accessToken));
    expect(workOrderAfter.body.status).toBe('READY');
  });

  it('a member with no email on file gets no external token at all, only the authenticated portal', async () => {
    const owner = await registerTestUser(app);
    const { propertyId, maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    await setCommitteeOrgPolicy(owner.accessToken, 1);
    const contractorId = await createContractor(owner.accessToken);
    await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 50000);

    const res = await request(app)
      .post(`/api/v1/properties/${propertyId}/memberships`)
      .set(authHeader(owner.accessToken))
      .send({ firstName: 'No', lastName: 'Email', role: 'COMMITTEE_MEMBER' });
    expect(res.status).toBe(201);
    const membershipId = res.body.id as string;

    await createCommitteeRequest(owner.accessToken, maintenanceRequestId);

    const tokenRow = await testPrisma.committeeApprovalToken.findFirst({ where: { propertyMembershipId: membershipId } });
    expect(tokenRow).toBeNull();
  });

  it('commenting externally requires no OTP and is scoped by the token alone', async () => {
    const owner = await registerTestUser(app);
    const { propertyId, maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    await setCommitteeOrgPolicy(owner.accessToken, 1);
    const contractorId = await createContractor(owner.accessToken);
    await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 50000);
    const member = await addCommitteeMember(owner.accessToken, propertyId);
    const committeeRequestId = await createCommitteeRequest(owner.accessToken, maintenanceRequestId);
    const token = tokenFromLastEmailTo(member.email);

    const commentRes = await request(app)
      .post(`/api/v1/committee-approval/${token}/comments`)
      .send({ comment: 'Can we get a second opinion from a structural engineer?' });
    expect(commentRes.status).toBe(201);

    const comments = await testPrisma.committeeApprovalComment.findMany({ where: { requestId: committeeRequestId } });
    expect(comments).toHaveLength(1);
    expect(comments[0]!.channel).toBe('EXTERNAL_LINK');
    expect(comments[0]!.propertyMembershipId).toBe(member.membershipId);
  });

  it('M5 §7 — resolves a governing document only after OTP verification, and only if it was in the pack at prepare time', async () => {
    const owner = await registerTestUser(app);
    const { propertyId, maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    await setCommitteeOrgPolicy(owner.accessToken, 1);
    const contractorId = await createContractor(owner.accessToken);
    const { quoteId } = await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 50000);

    const presign = await request(app)
      .post(`/api/v1/quote-rounds/quotes/${quoteId}/attachments/presign`)
      .set(authHeader(owner.accessToken))
      .send({ fileName: 'quotation.pdf', contentType: 'application/pdf', fileSize: 1024, documentType: 'ORIGINAL_QUOTATION' });
    const register = await request(app)
      .post(`/api/v1/quote-rounds/quotes/${quoteId}/attachments`)
      .set(authHeader(owner.accessToken))
      .send({
        fileName: 'quotation.pdf',
        contentType: 'application/pdf',
        fileSize: 1024,
        documentType: 'ORIGINAL_QUOTATION',
        storageKey: presign.body.storageKey,
      });
    expect(register.status).toBe(201);
    const inPackAttachmentId = register.body.id as string;

    const member = await addCommitteeMember(owner.accessToken, propertyId);
    await createCommitteeRequest(owner.accessToken, maintenanceRequestId);
    const token = tokenFromLastEmailTo(member.email);

    // A document added after the pack was prepared is never reachable —
    // even once OTP-verified.
    const latePresign = await request(app)
      .post(`/api/v1/quote-rounds/quotes/${quoteId}/attachments/presign`)
      .set(authHeader(owner.accessToken))
      .send({ fileName: 'late.pdf', contentType: 'application/pdf', fileSize: 512, documentType: 'SUPPORTING_DOCUMENT' });
    const lateRegister = await request(app)
      .post(`/api/v1/quote-rounds/quotes/${quoteId}/attachments`)
      .set(authHeader(owner.accessToken))
      .send({
        fileName: 'late.pdf',
        contentType: 'application/pdf',
        fileSize: 512,
        documentType: 'SUPPORTING_DOCUMENT',
        storageKey: latePresign.body.storageKey,
      });
    const outOfPackAttachmentId = lateRegister.body.id as string;

    const beforeVerify = await request(app).get(`/api/v1/committee-approval/${token}/attachments/${inPackAttachmentId}`);
    expect(beforeVerify.status).toBe(401);

    await request(app).post(`/api/v1/committee-approval/${token}/request-otp`).expect(201);
    const otp = otpFromLastEmailTo(member.email);
    const verify = await request(app).post(`/api/v1/committee-approval/${token}/verify-otp`).send({ otp });
    expect(verify.status).toBe(201);
    const sessionToken = verify.body.sessionToken as string;

    // The row-level otpVerifiedAt flag is now set, but a caller with no
    // session token (or the wrong one) still must not get the document.
    const withoutSession = await request(app).get(
      `/api/v1/committee-approval/${token}/attachments/${inPackAttachmentId}`,
    );
    expect(withoutSession.status).toBe(401);
    const wrongSession = await request(app)
      .get(`/api/v1/committee-approval/${token}/attachments/${inPackAttachmentId}`)
      .set('X-Committee-Verification-Session', 'a'.repeat(64));
    expect(wrongSession.status).toBe(401);

    const afterVerify = await request(app)
      .get(`/api/v1/committee-approval/${token}/attachments/${inPackAttachmentId}`)
      .set('X-Committee-Verification-Session', sessionToken);
    expect(afterVerify.status).toBe(200);
    expect(afterVerify.body.fileName).toBe('quotation.pdf');
    expect(afterVerify.body.url).toContain('download=1');

    const outOfPack = await request(app)
      .get(`/api/v1/committee-approval/${token}/attachments/${outOfPackAttachmentId}`)
      .set('X-Committee-Verification-Session', sessionToken);
    expect(outOfPack.status).toBe(404);
  });

  it('M5 final-acceptance §4 — a second, unverified browser holding the same raw invitation link cannot view the pack after the legitimate recipient has verified', async () => {
    const owner = await registerTestUser(app);
    const { propertyId, maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    await setCommitteeOrgPolicy(owner.accessToken, 1);
    const contractorId = await createContractor(owner.accessToken);
    await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 50000);
    const member = await addCommitteeMember(owner.accessToken, propertyId);
    await createCommitteeRequest(owner.accessToken, maintenanceRequestId);
    const token = tokenFromLastEmailTo(member.email);

    // Browser 1 (the legitimate recipient) requests and verifies an OTP.
    await request(app).post(`/api/v1/committee-approval/${token}/request-otp`).expect(201);
    const otp = otpFromLastEmailTo(member.email);
    const verify = await request(app).post(`/api/v1/committee-approval/${token}/verify-otp`).send({ otp });
    expect(verify.status).toBe(201);

    // The row-level flag is now set for everyone holding this token...
    const previewSeenByEveryone = await request(app).get(`/api/v1/committee-approval/${token}`);
    expect(previewSeenByEveryone.body.verified).toBe(true);

    // ...but Browser 2, who never verified anything and has no session
    // secret of its own, must still be refused the full pack — this is
    // exactly the gap a durable, row-level otpVerifiedAt flag alone would
    // leave open (see this file's other tests, which now all require the
    // caller-specific session token in addition to that flag).
    const secondBrowserDetails = await request(app).get(`/api/v1/committee-approval/${token}/details`);
    expect(secondBrowserDetails.status).toBe(401);
  });

  it('M5 final-acceptance §4 — an expired verification session is refused even though otpVerifiedAt is still set', async () => {
    const owner = await registerTestUser(app);
    const { propertyId, maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    await setCommitteeOrgPolicy(owner.accessToken, 1);
    const contractorId = await createContractor(owner.accessToken);
    await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 50000);
    const member = await addCommitteeMember(owner.accessToken, propertyId);
    await createCommitteeRequest(owner.accessToken, maintenanceRequestId);
    const token = tokenFromLastEmailTo(member.email);

    await request(app).post(`/api/v1/committee-approval/${token}/request-otp`).expect(201);
    const otp = otpFromLastEmailTo(member.email);
    const verify = await request(app).post(`/api/v1/committee-approval/${token}/verify-otp`).send({ otp });
    expect(verify.status).toBe(201);
    const sessionToken = verify.body.sessionToken as string;

    // Still within the session window — works.
    const stillValid = await request(app)
      .get(`/api/v1/committee-approval/${token}/details`)
      .set('X-Committee-Verification-Session', sessionToken);
    expect(stillValid.status).toBe(200);

    // Backdate the session's own expiry (independent of the OTP's, which
    // is unaffected) to simulate the 30-minute verification window having
    // elapsed — otpVerifiedAt itself is untouched.
    const tokenRow = await testPrisma.committeeApprovalToken.findFirstOrThrow({
      where: { propertyMembershipId: member.membershipId },
    });
    expect(tokenRow.otpVerifiedAt).not.toBeNull();
    await testPrisma.committeeApprovalToken.update({
      where: { id: tokenRow.id },
      data: { verifiedSessionExpiresAt: new Date(Date.now() - 1000) },
    });

    const afterExpiry = await request(app)
      .get(`/api/v1/committee-approval/${token}/details`)
      .set('X-Committee-Verification-Session', sessionToken);
    expect(afterExpiry.status).toBe(401);
  });

  it('M5 final-acceptance §4 — requesting a fresh OTP invalidates any outstanding verification session, mirroring the existing otpVerifiedAt reset', async () => {
    const owner = await registerTestUser(app);
    const { propertyId, maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    await setCommitteeOrgPolicy(owner.accessToken, 1);
    const contractorId = await createContractor(owner.accessToken);
    await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 50000);
    const member = await addCommitteeMember(owner.accessToken, propertyId);
    await createCommitteeRequest(owner.accessToken, maintenanceRequestId);
    const token = tokenFromLastEmailTo(member.email);

    await request(app).post(`/api/v1/committee-approval/${token}/request-otp`).expect(201);
    const firstOtp = otpFromLastEmailTo(member.email);
    const firstVerify = await request(app).post(`/api/v1/committee-approval/${token}/verify-otp`).send({ otp: firstOtp });
    const firstSessionToken = firstVerify.body.sessionToken as string;

    const workedBeforeResend = await request(app)
      .get(`/api/v1/committee-approval/${token}/details`)
      .set('X-Committee-Verification-Session', firstSessionToken);
    expect(workedBeforeResend.status).toBe(200);

    // A new OTP request is a strong signal this is a fresh verification
    // attempt — the old session must not survive it.
    await request(app).post(`/api/v1/committee-approval/${token}/request-otp`).expect(201);

    const oldSessionAfterResend = await request(app)
      .get(`/api/v1/committee-approval/${token}/details`)
      .set('X-Committee-Verification-Session', firstSessionToken);
    expect(oldSessionAfterResend.status).toBe(401);

    const secondOtp = otpFromLastEmailTo(member.email);
    const secondVerify = await request(app).post(`/api/v1/committee-approval/${token}/verify-otp`).send({ otp: secondOtp });
    const secondSessionToken = secondVerify.body.sessionToken as string;
    expect(secondSessionToken).not.toBe(firstSessionToken);

    const workedWithNewSession = await request(app)
      .get(`/api/v1/committee-approval/${token}/details`)
      .set('X-Committee-Verification-Session', secondSessionToken);
    expect(workedWithNewSession.status).toBe(200);
  });

  it('M5 final-acceptance §4 — deciding mints a fresh verification session so the member can keep viewing the pack right after', async () => {
    const owner = await registerTestUser(app);
    const { propertyId, maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    await setCommitteeOrgPolicy(owner.accessToken, 2);
    const contractorId = await createContractor(owner.accessToken);
    const { quoteId } = await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 50000);
    const memberA = await addCommitteeMember(owner.accessToken, propertyId);
    await addCommitteeMember(owner.accessToken, propertyId); // quorum=2 — stays PENDING after memberA decides
    await createCommitteeRequest(owner.accessToken, maintenanceRequestId);
    const tokenA = tokenFromLastEmailTo(memberA.email);

    await request(app).post(`/api/v1/committee-approval/${tokenA}/request-otp`).expect(201);
    const otp = otpFromLastEmailTo(memberA.email);

    // Decide directly, without a prior verify-otp call — decide performs
    // its own OTP check and must mint a session of its own on success.
    const decide = await request(app)
      .post(`/api/v1/committee-approval/${tokenA}/decide`)
      .send({ otp, decisionType: 'APPROVE_QUOTE', approvedQuoteId: quoteId });
    expect(decide.status).toBe(201);
    const decisionSessionToken = decide.body.verification?.sessionToken as string | undefined;
    expect(decisionSessionToken).toBeTruthy();

    const detailsAfterDeciding = await request(app)
      .get(`/api/v1/committee-approval/${tokenA}/details`)
      .set('X-Committee-Verification-Session', decisionSessionToken as string);
    expect(detailsAfterDeciding.status).toBe(200);
  });

  it('M5 final-acceptance §2 — a frozen AI comparison explicitly required for inclusion is visible to an external OTP-verified committee member', async () => {
    const owner = await registerTestUser(app);
    const { propertyId, maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    await setCommitteeOrgPolicy(owner.accessToken, 1);
    const contractorId = await createContractor(owner.accessToken);
    const { quoteId } = await setUpGoverningQuote(owner.accessToken, maintenanceRequestId, contractorId, 50000);
    await createComparisonSummary(owner.organisationId, maintenanceRequestId, [quoteId], owner.userId);
    const member = await addCommitteeMember(owner.accessToken, propertyId);

    await createCommitteeRequest(owner.accessToken, maintenanceRequestId, { comparisonInclusion: 'REQUIRED' });
    const token = tokenFromLastEmailTo(member.email);

    await request(app).post(`/api/v1/committee-approval/${token}/request-otp`).expect(201);
    const otp = otpFromLastEmailTo(member.email);
    const verify = await request(app).post(`/api/v1/committee-approval/${token}/verify-otp`).send({ otp });
    const sessionToken = verify.body.sessionToken as string;

    const details = await request(app)
      .get(`/api/v1/committee-approval/${token}/details`)
      .set('X-Committee-Verification-Session', sessionToken);
    expect(details.status).toBe(200);
    expect(details.body.comparisonSummaryId).toBeTruthy();
    expect(details.body.comparisonSummarySnapshot).toMatchObject({
      content: { summaryNarrative: 'Test comparison summary.' },
    });
  });
});
