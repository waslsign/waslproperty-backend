import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import { authHeader, registerTestUser, residentAccessToken } from '../helpers/auth.js';

/**
 * M4 follow-up — manual quotation attachments. Completes the previously
 * outstanding upload/remove/replace functionality on top of the existing
 * presign/register/list plumbing in QuoteRoundsService (quote-rounds.
 * service.ts), reusing mocked S3 exactly like attachments.test.ts (maintenance
 * photos) and quote-m4-enhancements.test.ts's own committee-invalidation
 * harness.
 */

const { presignPutMock, presignGetMock } = vi.hoisted(() => ({
  presignPutMock: vi.fn(async (key: string) => `https://s3.example.com/${key}?upload=1`),
  presignGetMock: vi.fn(async (key: string) => `https://s3.example.com/${key}?download=1`),
}));

vi.mock('../../src/lib/s3.js', () => ({
  presignPut: presignPutMock,
  presignGet: presignGetMock,
}));

const app = createApp();

const validProperty = {
  name: 'Marina Heights',
  code: 'MARINA-HT',
  addressLine1: '1 Marina Blvd',
  city: 'Dubai',
  country: 'UAE',
  propertyType: 'MIXED_USE',
};

const onePdf = {
  fileName: 'quotation.pdf',
  contentType: 'application/pdf',
  fileSize: 1024,
  documentType: 'ORIGINAL_QUOTATION' as const,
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

async function presignAndRegister(
  accessToken: string,
  quoteId: string,
  file: typeof onePdf = onePdf,
) {
  const presign = await request(app)
    .post(`/api/v1/quote-rounds/quotes/${quoteId}/attachments/presign`)
    .set(authHeader(accessToken))
    .send(file);
  expect(presign.status).toBe(200);
  const register = await request(app)
    .post(`/api/v1/quote-rounds/quotes/${quoteId}/attachments`)
    .set(authHeader(accessToken))
    .send({ ...file, storageKey: presign.body.storageKey });
  expect(register.status).toBe(201);
  return register.body as { id: string; fileName: string; documentType: string };
}

describe('manual quotation attachments', () => {
  beforeEach(async () => {
    await resetDb();
    presignPutMock.mockClear();
    presignGetMock.mockClear();
  });

  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('presigns, registers, and lists a document on a manually-recorded quote', async () => {
    const owner = await registerTestUser(app);
    const { maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    const contractorId = await createContractor(owner.accessToken);
    const round = await createRound(owner.accessToken, maintenanceRequestId, [contractorId]);
    const quoteId = round.invitations[0].quoteId;
    await request(app)
      .patch(`/api/v1/quotes/${quoteId}/submit`)
      .set(authHeader(owner.accessToken))
      .send({ amount: 5000 });

    const attachment = await presignAndRegister(owner.accessToken, quoteId);
    expect(attachment.fileName).toBe('quotation.pdf');
    expect(attachment.documentType).toBe('ORIGINAL_QUOTATION');

    const list = await request(app)
      .get(`/api/v1/quote-rounds/quotes/${quoteId}/attachments`)
      .set(authHeader(owner.accessToken));
    expect(list.status).toBe(200);
    expect(list.body).toHaveLength(1);
    expect(list.body[0].url).toContain('download=1');
    expect(list.body[0].storageKey).toBeUndefined();

    const activity = await testPrisma.activityEvent.findMany({
      where: { eventType: 'QUOTE_ATTACHMENTS_ADDED' },
    });
    expect(activity).toHaveLength(1);
  });

  it('rejects a disallowed content type and a file over the size limit', async () => {
    const owner = await registerTestUser(app);
    const { maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    const contractorId = await createContractor(owner.accessToken);
    const round = await createRound(owner.accessToken, maintenanceRequestId, [contractorId]);
    const quoteId = round.invitations[0].quoteId;

    const badType = await request(app)
      .post(`/api/v1/quote-rounds/quotes/${quoteId}/attachments/presign`)
      .set(authHeader(owner.accessToken))
      .send({ fileName: 'evil.exe', contentType: 'application/x-msdownload', fileSize: 100 });
    expect(badType.status).toBe(422);

    const tooBig = await request(app)
      .post(`/api/v1/quote-rounds/quotes/${quoteId}/attachments/presign`)
      .set(authHeader(owner.accessToken))
      .send({ ...onePdf, fileSize: 16 * 1024 * 1024 });
    expect(tooBig.status).toBe(409);
  });

  it('rejects more documents than the per-quote maximum', async () => {
    const owner = await registerTestUser(app);
    const { maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    const contractorId = await createContractor(owner.accessToken);
    const round = await createRound(owner.accessToken, maintenanceRequestId, [contractorId]);
    const quoteId = round.invitations[0].quoteId;

    for (let i = 0; i < 10; i++) {
      await presignAndRegister(owner.accessToken, quoteId, {
        ...onePdf,
        fileName: `doc-${i}.pdf`,
        documentType: 'SUPPORTING_DOCUMENT',
      });
    }

    const eleventh = await request(app)
      .post(`/api/v1/quote-rounds/quotes/${quoteId}/attachments/presign`)
      .set(authHeader(owner.accessToken))
      .send(onePdf);
    expect(eleventh.status).toBe(409);
  });

  it('rejects registering a storage key outside the quote scope', async () => {
    const owner = await registerTestUser(app);
    const { maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    const contractorId = await createContractor(owner.accessToken);
    const round = await createRound(owner.accessToken, maintenanceRequestId, [contractorId]);
    const quoteId = round.invitations[0].quoteId;

    const res = await request(app)
      .post(`/api/v1/quote-rounds/quotes/${quoteId}/attachments`)
      .set(authHeader(owner.accessToken))
      .send({ ...onePdf, storageKey: 'organisations/someone-else/quotes/x/f.pdf' });
    expect(res.status).toBe(403);
  });

  it('blocks cross-organisation access to a quote attachments', async () => {
    const owner = await registerTestUser(app);
    const { maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    const contractorId = await createContractor(owner.accessToken);
    const round = await createRound(owner.accessToken, maintenanceRequestId, [contractorId]);
    const quoteId = round.invitations[0].quoteId;
    await presignAndRegister(owner.accessToken, quoteId);

    const otherOwner = await registerTestUser(app, { organisationName: 'A Different Org' });
    const res = await request(app)
      .get(`/api/v1/quote-rounds/quotes/${quoteId}/attachments`)
      .set(authHeader(otherOwner.accessToken));
    expect(res.status).toBe(404);
  });

  it('removes a document (soft-delete) and refuses to manage documents on a terminal-status quote', async () => {
    const owner = await registerTestUser(app);
    const { maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    const contractorId = await createContractor(owner.accessToken);
    const round = await createRound(owner.accessToken, maintenanceRequestId, [contractorId]);
    const quoteId = round.invitations[0].quoteId;
    const attachment = await presignAndRegister(owner.accessToken, quoteId);

    const remove = await request(app)
      .delete(`/api/v1/quote-rounds/quotes/${quoteId}/attachments/${attachment.id}`)
      .set(authHeader(owner.accessToken))
      .send({ reason: 'Wrong file uploaded' });
    expect(remove.status).toBe(200);

    const list = await request(app)
      .get(`/api/v1/quote-rounds/quotes/${quoteId}/attachments`)
      .set(authHeader(owner.accessToken));
    expect(list.body).toHaveLength(0);

    const stored = await testPrisma.contractorQuoteAttachment.findUniqueOrThrow({ where: { id: attachment.id } });
    expect(stored.status).toBe('REMOVED');
    expect(stored.removedAt).not.toBeNull();

    // Declining makes the quote terminal — never editable again.
    const decline = await request(app)
      .patch(`/api/v1/quotes/${quoteId}/decline`)
      .set(authHeader(owner.accessToken));
    expect(decline.status).toBe(200);

    const blocked = await request(app)
      .post(`/api/v1/quote-rounds/quotes/${quoteId}/attachments/presign`)
      .set(authHeader(owner.accessToken))
      .send(onePdf);
    expect(blocked.status).toBe(409);
  });

  it('replaces a document, preserving the old row as REMOVED and linking the new one', async () => {
    const owner = await registerTestUser(app);
    const { maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    const contractorId = await createContractor(owner.accessToken);
    const round = await createRound(owner.accessToken, maintenanceRequestId, [contractorId]);
    const quoteId = round.invitations[0].quoteId;
    const original = await presignAndRegister(owner.accessToken, quoteId);

    const presign = await request(app)
      .post(`/api/v1/quote-rounds/quotes/${quoteId}/attachments/presign`)
      .set(authHeader(owner.accessToken))
      .send({ ...onePdf, fileName: 'quotation-v2.pdf' });
    const replace = await request(app)
      .post(`/api/v1/quote-rounds/quotes/${quoteId}/attachments/${original.id}/replace`)
      .set(authHeader(owner.accessToken))
      .send({ ...onePdf, fileName: 'quotation-v2.pdf', storageKey: presign.body.storageKey });
    expect(replace.status).toBe(201);
    expect(replace.body.replacesAttachmentId).toBe(original.id);

    const list = await request(app)
      .get(`/api/v1/quote-rounds/quotes/${quoteId}/attachments`)
      .set(authHeader(owner.accessToken));
    expect(list.body).toHaveLength(1);
    expect(list.body[0].fileName).toBe('quotation-v2.pdf');

    const oldRow = await testPrisma.contractorQuoteAttachment.findUniqueOrThrow({ where: { id: original.id } });
    expect(oldRow.status).toBe('REMOVED');

    const activity = await testPrisma.activityEvent.findMany({
      where: { eventType: 'QUOTE_ATTACHMENT_REPLACED' },
    });
    expect(activity).toHaveLength(1);
  });

  describe('approval invalidation on material document changes', () => {
    async function setUpApprovedAwaitingCommittee(ownerToken: string) {
      await request(app)
        .put('/api/v1/organisations/me/approval-policy')
        .set(authHeader(ownerToken))
        .send({
          currencyCode: 'AUD',
          enabled: true,
          rules: [{ maxAmount: null, workflowMode: 'APPROVAL_ONLY', requiresCommittee: true, requiredApprovalCount: 1 }],
        });
    }

    it('replacing a document on the quote governing a PENDING committee request re-raises approval', async () => {
      const owner = await registerTestUser(app);
      const { propertyId, maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
      await setUpApprovedAwaitingCommittee(owner.accessToken);
      const contractorId = await createContractor(owner.accessToken);
      const round = await createRound(owner.accessToken, maintenanceRequestId, [contractorId]);
      const quoteId = round.invitations[0].quoteId;

      await request(app)
        .patch(`/api/v1/quotes/${quoteId}/submit`)
        .set(authHeader(owner.accessToken))
        .send({ amount: 50000 });
      const awardRes = await request(app)
        .post(`/api/v1/quote-rounds/${round.id}/award`)
        .set(authHeader(owner.accessToken))
        .send({ quoteId });
      expect(awardRes.status).toBe(200);

      const quoteCheck = await testPrisma.contractorQuote.findUniqueOrThrow({ where: { id: quoteId } });
      await request(app)
        .patch(`/api/v1/quotes/${quoteId}/workflow-mode`)
        .set(authHeader(owner.accessToken))
        .send({ workflowMode: quoteCheck.workflowMode });

      await addCommitteeMember(owner.accessToken, propertyId);
      const committeeRes = await request(app)
        .post(`/api/v1/maintenance-requests/${maintenanceRequestId}/committee-approval-requests`)
        .set(authHeader(owner.accessToken))
        .send({ scopeDescription: 'Replace storm-damaged lobby roof membrane.' });
      expect(committeeRes.status).toBe(201);
      const originalRequestId = committeeRes.body.id as string;

      const original = await presignAndRegister(owner.accessToken, quoteId);
      const presign = await request(app)
        .post(`/api/v1/quote-rounds/quotes/${quoteId}/attachments/presign`)
        .set(authHeader(owner.accessToken))
        .send({ ...onePdf, fileName: 'quotation-v2.pdf' });
      const replace = await request(app)
        .post(`/api/v1/quote-rounds/quotes/${quoteId}/attachments/${original.id}/replace`)
        .set(authHeader(owner.accessToken))
        .send({ ...onePdf, fileName: 'quotation-v2.pdf', storageKey: presign.body.storageKey });
      expect(replace.status).toBe(201);

      const originalRequest = await testPrisma.committeeApprovalRequest.findUniqueOrThrow({ where: { id: originalRequestId } });
      expect(originalRequest.status).toBe('SUPERSEDED');

      const allRequests = await request(app)
        .get(`/api/v1/maintenance-requests/${maintenanceRequestId}/committee-approval-requests`)
        .set(authHeader(owner.accessToken));
      const newest = allRequests.body.data[0];
      expect(newest.status).toBe('PENDING');
      expect(newest.id).not.toBe(originalRequestId);
    });

    it('removing a document is a safe no-op when there is no pending committee request to invalidate', async () => {
      const owner = await registerTestUser(app);
      const { maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
      const contractorId = await createContractor(owner.accessToken);
      const round = await createRound(owner.accessToken, maintenanceRequestId, [contractorId]);
      const quoteId = round.invitations[0].quoteId;
      await request(app).patch(`/api/v1/quotes/${quoteId}/submit`).set(authHeader(owner.accessToken)).send({ amount: 50000 });
      const attachment = await presignAndRegister(owner.accessToken, quoteId);

      const remove = await request(app)
        .delete(`/api/v1/quote-rounds/quotes/${quoteId}/attachments/${attachment.id}`)
        .set(authHeader(owner.accessToken))
        .send({});
      expect(remove.status).toBe(200);

      const requests = await testPrisma.committeeApprovalRequest.findMany({ where: { maintenanceRequestId } });
      expect(requests).toHaveLength(0);
    });

    it('does not re-raise approval for a losing (NOT_SELECTED) quote once a round has been awarded', async () => {
      const owner = await registerTestUser(app);
      const { maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
      await setUpApprovedAwaitingCommittee(owner.accessToken);
      const winnerContractorId = await createContractor(owner.accessToken, 'Acme Roofing');
      const loserContractorId = await createContractor(owner.accessToken, 'Other Roofing');
      const round = await createRound(owner.accessToken, maintenanceRequestId, [winnerContractorId, loserContractorId]);
      const winnerQuoteId = round.invitations.find((i) => i.contractorId === winnerContractorId)!.quoteId;
      const loserQuoteId = round.invitations.find((i) => i.contractorId === loserContractorId)!.quoteId;

      await request(app).patch(`/api/v1/quotes/${winnerQuoteId}/submit`).set(authHeader(owner.accessToken)).send({ amount: 50000 });
      await request(app).patch(`/api/v1/quotes/${loserQuoteId}/submit`).set(authHeader(owner.accessToken)).send({ amount: 60000 });
      await request(app).post(`/api/v1/quote-rounds/${round.id}/award`).set(authHeader(owner.accessToken)).send({ quoteId: winnerQuoteId });

      // Once a round is awarded, every non-winning quote moves to the
      // terminal NOT_SELECTED status — its documents (whatever it already
      // had) are frozen exactly like a SUPERSEDED quote's, and the route
      // refuses the change outright before ever reaching the invalidation
      // check at all.
      const blocked = await request(app)
        .post(`/api/v1/quote-rounds/quotes/${loserQuoteId}/attachments/presign`)
        .set(authHeader(owner.accessToken))
        .send(onePdf);
      expect(blocked.status).toBe(409);
    });
  });

  describe('committee member document access', () => {
    it('lets a committee member retrieve a document included in their authorised pack, and denies one outside it', async () => {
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
      const quoteId = round.invitations[0].quoteId;

      await request(app).patch(`/api/v1/quotes/${quoteId}/submit`).set(authHeader(owner.accessToken)).send({ amount: 50000 });
      await request(app).post(`/api/v1/quote-rounds/${round.id}/award`).set(authHeader(owner.accessToken)).send({ quoteId });
      const inPackAttachment = await presignAndRegister(owner.accessToken, quoteId);

      const quoteCheck = await testPrisma.contractorQuote.findUniqueOrThrow({ where: { id: quoteId } });
      await request(app)
        .patch(`/api/v1/quotes/${quoteId}/workflow-mode`)
        .set(authHeader(owner.accessToken))
        .send({ workflowMode: quoteCheck.workflowMode });

      const member = await addCommitteeMember(owner.accessToken, propertyId);
      const committeeRes = await request(app)
        .post(`/api/v1/maintenance-requests/${maintenanceRequestId}/committee-approval-requests`)
        .set(authHeader(owner.accessToken))
        .send({ scopeDescription: 'Replace storm-damaged lobby roof membrane.' });
      const committeeRequestId = committeeRes.body.id as string;

      // Added after the pack was prepared — never part of the frozen
      // snapshot the committee member was actually sent to review.
      const outOfPackAttachment = await presignAndRegister(owner.accessToken, quoteId, {
        ...onePdf,
        fileName: 'added-after-submission.pdf',
      });

      const memberToken = residentAccessToken(member.userId, owner.organisationId, member.contactId);

      const allowed = await request(app)
        .get(`/api/v1/committee/approval-requests/${committeeRequestId}/attachments/${inPackAttachment.id}`)
        .set(authHeader(memberToken));
      expect(allowed.status).toBe(200);
      expect(allowed.body.url).toContain('download=1');

      const denied = await request(app)
        .get(`/api/v1/committee/approval-requests/${committeeRequestId}/attachments/${outOfPackAttachment.id}`)
        .set(authHeader(memberToken));
      expect(denied.status).toBe(404);
    });
  });
});
