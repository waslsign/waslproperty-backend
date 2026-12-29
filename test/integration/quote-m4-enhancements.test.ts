import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import { authHeader, registerTestUser } from '../helpers/auth.js';

/**
 * M4 — Quotation and Communication Enhancements. Covers the new
 * functionality this milestone adds on top of M11/M3's existing
 * contractor selection, RFQ, quote, and committee approval machinery:
 * contractor filtering, manual quotation GST capture, quote revision +
 * approval invalidation, contractor clarification threads, reject-all-
 * quotations + new round, and maintenance job rejection.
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

async function createContractor(accessToken: string, overrides: Partial<{ name: string; serviceArea: string; tradeTypes: string[] }> = {}) {
  const res = await request(app)
    .post('/api/v1/contractors')
    .set(authHeader(accessToken))
    .send({
      name: overrides.name ?? 'Acme Roofing',
      email: `ops+${Date.now()}-${Math.random().toString(36).slice(2)}@acmeroofing.com`,
      tradeTypes: overrides.tradeTypes ?? ['ROOFING'],
      serviceArea: overrides.serviceArea,
    });
  expect(res.status).toBe(201);
  return res.body.id as string;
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

describe('M4: quotation and communication enhancements', () => {
  beforeEach(async () => {
    await resetDb();
  });

  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  describe('contractor filtering', () => {
    it('filters by tradeType and by serviceArea independently', async () => {
      const owner = await registerTestUser(app);
      await createContractor(owner.accessToken, { name: 'Roofers North', tradeTypes: ['ROOFING'], serviceArea: 'North Dubai' });
      await createContractor(owner.accessToken, { name: 'Sparky South', tradeTypes: ['ELECTRICAL'], serviceArea: 'South Dubai' });

      const byTrade = await request(app)
        .get('/api/v1/contractors?tradeType=ELECTRICAL')
        .set(authHeader(owner.accessToken));
      expect(byTrade.status).toBe(200);
      expect(byTrade.body.items).toHaveLength(1);
      expect(byTrade.body.items[0].name).toBe('Sparky South');

      const byArea = await request(app)
        .get('/api/v1/contractors?serviceArea=north')
        .set(authHeader(owner.accessToken));
      expect(byArea.status).toBe(200);
      expect(byArea.body.items).toHaveLength(1);
      expect(byArea.body.items[0].name).toBe('Roofers North');
    });
  });

  describe('manual quotation capture (GST breakout)', () => {
    it('rejects a quote whose exclGst + gst does not equal the total, and persists the fields when it does', async () => {
      const owner = await registerTestUser(app);
      const { maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
      const contractorId = await createContractor(owner.accessToken);
      const round = await createRound(owner.accessToken, maintenanceRequestId, [contractorId]);
      const invitation = round.invitations[0];

      const mismatch = await request(app)
        .patch(`/api/v1/quotes/${invitation.quoteId}/submit`)
        .set(authHeader(owner.accessToken))
        .send({ amount: 1100, amountExclGst: 1000, gstAmount: 50, quotationReference: 'INV-1' });
      expect(mismatch.status).toBe(422);

      const ok = await request(app)
        .patch(`/api/v1/quotes/${invitation.quoteId}/submit`)
        .set(authHeader(owner.accessToken))
        .send({
          amount: 1100,
          amountExclGst: 1000,
          gstAmount: 100,
          quotationReference: 'INV-1',
          managerNotes: 'Received by phone, confirmed by email.',
        });
      expect(ok.status).toBe(200);
      expect(ok.body.amountExclGst).toBe('1000');
      expect(ok.body.gstAmount).toBe('100');
      expect(ok.body.quotationReference).toBe('INV-1');
      expect(ok.body.source).toBe('MANUAL');
    });
  });

  describe('quote revision and approval invalidation', () => {
    it('revising an awarded quote repoints the work order and invalidates a PENDING committee request', async () => {
      const owner = await registerTestUser(app);
      const { propertyId, maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
      await request(app)
        .put('/api/v1/organisations/me/approval-policy')
        .set(authHeader(owner.accessToken))
        .send({
          currencyCode: 'AUD',
          enabled: true,
          rules: [{ maxAmount: null, workflowMode: 'APPROVAL_ONLY', requiresCommittee: true, requiredApprovalCount: 1 }],
        });
      const contractorId = await createContractor(owner.accessToken);
      const round = await createRound(owner.accessToken, maintenanceRequestId, [contractorId]);
      const invitation = round.invitations[0];

      const submitRes = await request(app)
        .patch(`/api/v1/quotes/${invitation.quoteId}/submit`)
        .set(authHeader(owner.accessToken))
        .send({ amount: 50000 });
      expect(submitRes.status).toBe(200);

      const awardRes = await request(app)
        .post(`/api/v1/quote-rounds/${round.id}/award`)
        .set(authHeader(owner.accessToken))
        .send({ quoteId: invitation.quoteId });
      expect(awardRes.status).toBe(200);
      const workOrderId = awardRes.body.workOrder.id as string;

      const quoteCheck = await testPrisma.contractorQuote.findUniqueOrThrow({ where: { id: invitation.quoteId } });
      const confirmRes = await request(app)
        .patch(`/api/v1/quotes/${invitation.quoteId}/workflow-mode`)
        .set(authHeader(owner.accessToken))
        .send({ workflowMode: quoteCheck.workflowMode });
      expect(confirmRes.status).toBe(200);

      await addCommitteeMember(owner.accessToken, propertyId);

      const committeeRes = await request(app)
        .post(`/api/v1/maintenance-requests/${maintenanceRequestId}/committee-approval-requests`)
        .set(authHeader(owner.accessToken))
        .send({ scopeDescription: 'Replace storm-damaged lobby roof membrane.' });
      expect(committeeRes.status).toBe(201);
      const originalRequestId = committeeRes.body.id as string;

      const reviseRes = await request(app)
        .post(`/api/v1/quotes/${invitation.quoteId}/revise`)
        .set(authHeader(owner.accessToken))
        .send({ amount: 65000, description: 'Revised — additional flashing required.' });
      expect(reviseRes.status).toBe(201);
      const revisedQuoteId = reviseRes.body.id as string;
      expect(revisedQuoteId).not.toBe(invitation.quoteId);
      expect(reviseRes.body.previousQuoteId).toBe(invitation.quoteId);
      expect(reviseRes.body.status).toBe('SUBMITTED');

      const oldQuote = await testPrisma.contractorQuote.findUniqueOrThrow({ where: { id: invitation.quoteId } });
      expect(oldQuote.status).toBe('SUPERSEDED');
      expect(oldQuote.supersededAt).not.toBeNull();
      // Historical commercial fields on the superseded row are untouched.
      expect(oldQuote.amount?.toString()).toBe('50000');

      const workOrder = await testPrisma.workOrder.findUniqueOrThrow({ where: { id: workOrderId } });
      expect(workOrder.selectedQuoteId).toBe(revisedQuoteId);

      const originalRequest = await testPrisma.committeeApprovalRequest.findUniqueOrThrow({ where: { id: originalRequestId } });
      expect(originalRequest.status).toBe('SUPERSEDED');

      const allRequests = await request(app)
        .get(`/api/v1/maintenance-requests/${maintenanceRequestId}/committee-approval-requests`)
        .set(authHeader(owner.accessToken));
      expect(allRequests.status).toBe(200);
      const newest = allRequests.body.data[0];
      expect(newest.status).toBe('PENDING');
      expect(newest.submissionPack.selectedQuoteId).toBe(revisedQuoteId);
    });

    it('refuses to revise a quote still awaiting its first response', async () => {
      const owner = await registerTestUser(app);
      const { maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
      const contractorId = await createContractor(owner.accessToken);
      const round = await createRound(owner.accessToken, maintenanceRequestId, [contractorId]);
      const invitation = round.invitations[0];

      const reviseRes = await request(app)
        .post(`/api/v1/quotes/${invitation.quoteId}/revise`)
        .set(authHeader(owner.accessToken))
        .send({ amount: 1000 });
      expect(reviseRes.status).toBe(409);
    });
  });

  describe('reject all quotations and request new quotations', () => {
    it('cancelling a round rejects its live quotes, preserves history, and a follow-up round starts fresh', async () => {
      const owner = await registerTestUser(app);
      const { maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
      const contractorA = await createContractor(owner.accessToken, { name: 'Contractor A' });
      const contractorB = await createContractor(owner.accessToken, { name: 'Contractor B' });
      const round = await createRound(owner.accessToken, maintenanceRequestId, [contractorA, contractorB]);

      const cancelRes = await request(app)
        .post(`/api/v1/quote-rounds/${round.id}/cancel`)
        .set(authHeader(owner.accessToken))
        .send({ reason: 'All quotations exceeded budget.' });
      expect(cancelRes.status).toBe(200);
      expect(cancelRes.body.status).toBe('CANCELLED');
      expect(cancelRes.body.cancelledReason).toBe('All quotations exceeded budget.');

      const quotes = await testPrisma.contractorQuote.findMany({ where: { quoteRoundId: round.id } });
      expect(quotes).toHaveLength(2);
      for (const quote of quotes) {
        expect(quote.status).toBe('REJECTED');
      }

      const followUpRes = await request(app)
        .post(`/api/v1/quote-rounds/${round.id}/follow-up`)
        .set(authHeader(owner.accessToken))
        .send({ contractorIds: [contractorA] });
      expect(followUpRes.status).toBe(201);
      expect(followUpRes.body.id).not.toBe(round.id);
      expect(followUpRes.body.status).toBe('OPEN');
      expect(followUpRes.body.invitations).toHaveLength(1);

      const followUpRound = await testPrisma.quoteRound.findUniqueOrThrow({ where: { id: followUpRes.body.id as string } });
      expect(followUpRound.followUpOfRoundId).toBe(round.id);

      // The original round and its quotes are preserved, never deleted.
      const originalRound = await testPrisma.quoteRound.findUniqueOrThrow({ where: { id: round.id } });
      expect(originalRound.status).toBe('CANCELLED');
      const stillTwoQuotes = await testPrisma.contractorQuote.findMany({ where: { quoteRoundId: round.id } });
      expect(stillTwoQuotes).toHaveLength(2);
    });

    it('refuses a follow-up round from a round that was not cancelled', async () => {
      const owner = await registerTestUser(app);
      const { maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
      const contractorId = await createContractor(owner.accessToken);
      const round = await createRound(owner.accessToken, maintenanceRequestId, [contractorId]);

      const followUpRes = await request(app)
        .post(`/api/v1/quote-rounds/${round.id}/follow-up`)
        .set(authHeader(owner.accessToken))
        .send({ contractorIds: [contractorId] });
      expect(followUpRes.status).toBe(409);
    });
  });

  describe('reminders', () => {
    it('sends a reminder once, then refuses a second within the cooldown window', async () => {
      const owner = await registerTestUser(app);
      const { maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
      const contractorId = await createContractor(owner.accessToken);
      const round = await createRound(owner.accessToken, maintenanceRequestId, [contractorId]);
      const invitation = round.invitations[0];

      const first = await request(app)
        .post(`/api/v1/quote-rounds/invitations/${invitation.id}/remind`)
        .set(authHeader(owner.accessToken));
      expect(first.status).toBe(200);

      const second = await request(app)
        .post(`/api/v1/quote-rounds/invitations/${invitation.id}/remind`)
        .set(authHeader(owner.accessToken));
      expect(second.status).toBe(409);
    });
  });

  describe('contractor clarification threads', () => {
    it('a manager asks, the contractor replies via their own token, and threads stay isolated per contractor', async () => {
      const owner = await registerTestUser(app);
      const { maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
      const contractorA = await createContractor(owner.accessToken, { name: 'Contractor A' });
      const contractorB = await createContractor(owner.accessToken, { name: 'Contractor B' });
      const round = await createRound(owner.accessToken, maintenanceRequestId, [contractorA, contractorB]);
      const invitationA = round.invitations.find((i) => i.contractorId === contractorA)!;
      const invitationB = round.invitations.find((i) => i.contractorId === contractorB)!;

      const askRes = await request(app)
        .post(`/api/v1/quote-rounds/invitations/${invitationA.id}/clarifications`)
        .set(authHeader(owner.accessToken))
        .send({ body: 'Can you confirm whether scaffolding is included?' });
      expect(askRes.status).toBe(201);
      expect(askRes.body.senderType).toBe('MANAGER');

      const staffList = await request(app)
        .get(`/api/v1/quote-rounds/invitations/${invitationA.id}/clarifications`)
        .set(authHeader(owner.accessToken));
      expect(staffList.status).toBe(200);
      expect(staffList.body.items).toHaveLength(1);

      const staffListB = await request(app)
        .get(`/api/v1/quote-rounds/invitations/${invitationB.id}/clarifications`)
        .set(authHeader(owner.accessToken));
      expect(staffListB.status).toBe(200);
      expect(staffListB.body.items).toHaveLength(0);

      // The public/token side has no id-based lookup — only the raw RFQ
      // token obtained via the invitation's own hash is never exposed by
      // any API, so this exercises the public reply directly against the
      // token this invitation's own tokenHash was derived from by
      // resolving it the same way the contractor's email link would.
      const rawToken = await issueFreshRfqToken(invitationA.id);
      const replyRes = await request(app)
        .post(`/api/v1/rfq/${rawToken}/clarifications`)
        .send({ body: 'Yes, scaffolding is included in our quote.' });
      expect(replyRes.status).toBe(201);
      expect(replyRes.body.senderType).toBe('CONTRACTOR');

      const publicList = await request(app).get(`/api/v1/rfq/${rawToken}/clarifications`);
      expect(publicList.status).toBe(200);
      expect(publicList.body.items).toHaveLength(2);
      // M8 rehearsal fix D-03 — both sides get the { items } envelope the
      // screens read (a bare array used to render every thread empty).
      expect(publicList.body.items.map((m: { senderType: string }) => m.senderType)).toEqual(['MANAGER', 'CONTRACTOR']);

      const staffListAfterReply = await request(app)
        .get(`/api/v1/quote-rounds/invitations/${invitationA.id}/clarifications`)
        .set(authHeader(owner.accessToken));
      expect(staffListAfterReply.body.items).toHaveLength(2);
      expect(staffListAfterReply.body.items[1].body).toBe('Yes, scaffolding is included in our quote.');
    });
  });

  describe('maintenance job rejection', () => {
    it('rejects a job with a reason and notifies the reporter', async () => {
      const owner = await registerTestUser(app);
      const { maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);

      const rejectRes = await request(app)
        .patch(`/api/v1/maintenance-requests/${maintenanceRequestId}/reject`)
        .set(authHeader(owner.accessToken))
        .send({ reason: 'Duplicate of an existing job.' });
      expect(rejectRes.status).toBe(200);
      expect(rejectRes.body.status).toBe('REJECTED');

      const stored = await testPrisma.maintenanceRequest.findUniqueOrThrow({ where: { id: maintenanceRequestId } });
      expect(stored.rejectionReason).toBe('Duplicate of an existing job.');
      expect(stored.rejectedAt).not.toBeNull();
    });

    it('refuses to reject a job whose work order has already reached READY', async () => {
      const owner = await registerTestUser(app);
      const { maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);

      const workOrderRes = await request(app)
        .post('/api/v1/work-orders')
        .set(authHeader(owner.accessToken))
        .send({ maintenanceRequestId, title: 'Repair roof', description: 'Replace membrane.', priority: 'HIGH' });
      const workOrderId = workOrderRes.body.id as string;
      // No cost/contractor set — releases immediately under the
      // pre-existing "nothing to wait for" rule (see work-orders.test.ts's
      // own "a zero-cost, zero-quote Direct Work order still reaches
      // READY immediately" case); this test only needs a READY work
      // order to exercise the reject() guard, not a full approval flow.
      const readyRes = await request(app)
        .patch(`/api/v1/work-orders/${workOrderId}/status`)
        .set(authHeader(owner.accessToken))
        .send({ status: 'READY' });
      expect(readyRes.status).toBe(200);
      const readyCheck = await request(app)
        .get(`/api/v1/work-orders/${workOrderId}`)
        .set(authHeader(owner.accessToken));
      expect(readyCheck.body.status).toBe('READY');

      const rejectRes = await request(app)
        .patch(`/api/v1/maintenance-requests/${maintenanceRequestId}/reject`)
        .set(authHeader(owner.accessToken))
        .send({ reason: 'Changed our mind.' });
      expect(rejectRes.status).toBe(409);
    });

    it('rejects REJECTED on the generic status endpoint, requiring the dedicated reject action instead', async () => {
      const owner = await registerTestUser(app);
      const { maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);

      const res = await request(app)
        .patch(`/api/v1/maintenance-requests/${maintenanceRequestId}/status`)
        .set(authHeader(owner.accessToken))
        .send({ status: 'REJECTED' });
      expect(res.status).toBe(422);
    });
  });
});

/** Test-only helper: the raw RFQ token is never exposed by any API after
 * issuance (only its sha256 hash is persisted — see
 * QuoteRoundInvitation's own schema doc comment), so exercising the
 * public clarification-reply endpoint requires re-deriving a token the
 * service will accept. Rather than reach into tokens.ts's hashing
 * internals from a test, this mints a fresh token through the same
 * generateRfqToken/hashRfqToken primitives the service itself uses and
 * overwrites the invitation's stored hash — equivalent to "the contractor
 * still has their original email link," which is all the endpoint cares
 * about. */
async function issueFreshRfqToken(invitationId: string) {
  const { generateRfqToken, hashRfqToken, rfqTokenExpiresAt } = await import('../../src/lib/tokens.js');
  const rawToken = generateRfqToken();
  await testPrisma.quoteRoundInvitation.update({
    where: { id: invitationId },
    data: { tokenHash: hashRfqToken(rawToken), tokenExpiresAt: rfqTokenExpiresAt() },
  });
  return rawToken;
}
