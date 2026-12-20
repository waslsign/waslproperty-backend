import { createHash } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { presignPutMock, getObjectBytesMock } = vi.hoisted(() => ({
  presignPutMock: vi.fn(async (key: string) => `https://s3.example.com/${key}?upload=1`),
  getObjectBytesMock: vi.fn(async () => Buffer.from('fallback content')),
}));

vi.mock('../../src/lib/s3.js', () => ({
  presignPut: presignPutMock,
  presignGet: vi.fn(async (key: string) => `https://s3.example.com/${key}?download=1`),
  getObjectBytes: getObjectBytesMock,
}));

const { createApp } = await import('../../src/app.js');
const { resetDb, testPrisma } = await import('../helpers/db.js');
const { authHeader, registerTestUser } = await import('../helpers/auth.js');
const { getOnboardingJobRunner } = await import(
  '../../src/modules/onboarding/processing/onboarding-job-scheduler.js'
);
const { enqueueJob } = await import('../../src/modules/onboarding/processing/job-runner.js');

const app = createApp();

const validProperty = {
  name: 'Harbour View Residences',
  addressLine1: '12 Harbour Street',
  city: 'Sydney',
  state: 'NSW',
  country: 'Australia',
  propertyType: 'RESIDENTIAL',
};

async function createProperty(accessToken: string) {
  const res = await request(app)
    .post('/api/v1/properties')
    .set(authHeader(accessToken))
    .send({ ...validProperty, code: `HARBOUR-${Date.now()}-${Math.random().toString(36).slice(2)}` });
  expect(res.status).toBe(201);
  return res.body as { id: string };
}

function sha256(content: string) {
  return createHash('sha256').update(content).digest('hex');
}

async function createSession(
  accessToken: string,
  body: { type: 'NEW_SCHEME' | 'EXISTING_SCHEME_MIGRATION'; propertyId?: string },
) {
  return request(app)
    .post('/api/v1/onboarding-sessions')
    .set(authHeader(accessToken))
    .send(body);
}

async function uploadDocument(
  accessToken: string,
  sessionId: string,
  input: { fileName: string; contentType: string; content: string },
) {
  const fileHash = sha256(input.content);
  const presignRes = await request(app)
    .post(`/api/v1/onboarding-sessions/${sessionId}/documents/presign`)
    .set(authHeader(accessToken))
    .send({
      fileName: input.fileName,
      contentType: input.contentType,
      fileSize: input.content.length,
    });
  expect(presignRes.status).toBe(200);

  getObjectBytesMock.mockImplementation(async () => Buffer.from(input.content));

  return request(app)
    .post(`/api/v1/onboarding-sessions/${sessionId}/documents`)
    .set(authHeader(accessToken))
    .send({
      storageKey: presignRes.body.storageKey,
      fileName: input.fileName,
      contentType: input.contentType,
      fileSize: input.content.length,
      fileHash,
    });
}

beforeEach(async () => {
  await resetDb();
  presignPutMock.mockClear();
  getObjectBytesMock.mockReset();
  getObjectBytesMock.mockResolvedValue(Buffer.from('fallback content'));
});

afterAll(async () => {
  await testPrisma.$disconnect();
});

describe('onboarding sessions', () => {
  it('creates a NEW_SCHEME session with no property yet', async () => {
    const owner = await registerTestUser(app, {});
    const res = await createSession(owner.accessToken, { type: 'NEW_SCHEME' });
    expect(res.status).toBe(201);
    expect(res.body.type).toBe('NEW_SCHEME');
    expect(res.body.status).toBe('DRAFT');
    expect(res.body.propertyId).toBeNull();
  });

  it('creates an EXISTING_SCHEME_MIGRATION session linked to an owned property', async () => {
    const owner = await registerTestUser(app, {});
    const property = await createProperty(owner.accessToken);
    const res = await createSession(owner.accessToken, {
      type: 'EXISTING_SCHEME_MIGRATION',
      propertyId: property.id,
    });
    expect(res.status).toBe(201);
    expect(res.body.propertyId).toBe(property.id);
  });

  it(
    'creates an EXISTING_SCHEME_MIGRATION session with NO propertyId and no existing property ' +
      'at all — "migrate an existing scheme" means a scheme managed outside WaslProp today, so ' +
      'the property/scheme/lots do not exist in WaslProp yet; propertyId is only for the separate ' +
      '"enrich an existing WaslProp property" case, never a prerequisite for migration',
    async () => {
      const owner = await registerTestUser(app, {});
      const res = await createSession(owner.accessToken, { type: 'EXISTING_SCHEME_MIGRATION' });
      expect(res.status).toBe(201);
      expect(res.body.type).toBe('EXISTING_SCHEME_MIGRATION');
      expect(res.body.propertyId).toBeNull();
    },
  );

  it('rejects EXISTING_SCHEME_MIGRATION onto a property the caller does not own (404, never 403)', async () => {
    const owner = await registerTestUser(app, {});
    const property = await createProperty(owner.accessToken);
    const otherOrg = await registerTestUser(app, {});
    const res = await createSession(otherOrg.accessToken, {
      type: 'EXISTING_SCHEME_MIGRATION',
      propertyId: property.id,
    });
    expect(res.status).toBe(404);
  });

  it('rejects propertyId on a NEW_SCHEME session', async () => {
    const owner = await registerTestUser(app, {});
    const property = await createProperty(owner.accessToken);
    const res = await createSession(owner.accessToken, { type: 'NEW_SCHEME', propertyId: property.id });
    expect(res.status).toBe(422);
  });

  it('cannot be read by a different organisation (tenant isolation)', async () => {
    const owner = await registerTestUser(app, {});
    const session = await createSession(owner.accessToken, { type: 'NEW_SCHEME' });
    const otherOrg = await registerTestUser(app, {});
    const res = await request(app)
      .get(`/api/v1/onboarding-sessions/${session.body.id}`)
      .set(authHeader(otherOrg.accessToken));
    expect(res.status).toBe(404);
  });

  it('saves Step 1 "Getting started" fields as a real, reloadable save', async () => {
    const owner = await registerTestUser(app, {});
    const session = await createSession(owner.accessToken, { type: 'NEW_SCHEME' });

    const updateRes = await request(app)
      .patch(`/api/v1/onboarding-sessions/${session.body.id}/getting-started`)
      .set(authHeader(owner.accessToken))
      .send({
        stateJurisdiction: 'NSW',
        schemeType: 'RESIDENTIAL',
        managementCommencementDate: '2026-11-01',
        financialMigrationCutoverDate: '2026-11-20',
      });
    expect(updateRes.status).toBe(200);
    expect(updateRes.body.stateJurisdiction).toBe('NSW');

    const reload = await request(app)
      .get(`/api/v1/onboarding-sessions/${session.body.id}`)
      .set(authHeader(owner.accessToken));
    expect(reload.body.session.stateJurisdiction).toBe('NSW');
    expect(reload.body.session.schemeType).toBe('RESIDENTIAL');
  });

  it('rejects assigning the same person as both strata manager and financial reviewer', async () => {
    const owner = await registerTestUser(app, {});
    const session = await createSession(owner.accessToken, { type: 'NEW_SCHEME' });
    const res = await request(app)
      .patch(`/api/v1/onboarding-sessions/${session.body.id}/getting-started`)
      .set(authHeader(owner.accessToken))
      .send({
        assignedStrataManagerUserId: owner.userId,
        assignedFinancialReviewerUserId: owner.userId,
      });
    expect(res.status).toBe(422);
  });

  it('resolves the assigned strata manager by email, not just by raw user id', async () => {
    const managerEmail = `manager+${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
    const owner = await registerTestUser(app, { email: managerEmail });
    const session = await createSession(owner.accessToken, { type: 'NEW_SCHEME' });

    const res = await request(app)
      .patch(`/api/v1/onboarding-sessions/${session.body.id}/getting-started`)
      .set(authHeader(owner.accessToken))
      .send({ assignedStrataManagerUserId: managerEmail.toUpperCase() });

    expect(res.status).toBe(200);
    expect(res.body.assignedStrataManagerUserId).toBe(owner.userId);
  });

  it('rejects an unresolvable assigned strata manager with a clear 422, not a raw foreign-key crash', async () => {
    const owner = await registerTestUser(app, {});
    const session = await createSession(owner.accessToken, { type: 'NEW_SCHEME' });

    const res = await request(app)
      .patch(`/api/v1/onboarding-sessions/${session.body.id}/getting-started`)
      .set(authHeader(owner.accessToken))
      .send({ assignedStrataManagerUserId: 'nobody-like-this@example.com' });

    expect(res.status).toBe(422);
    expect(res.body.error.message).toMatch(/no WaslProp user found/i);
  });

  it('cancels a session and then refuses further edits', async () => {
    const owner = await registerTestUser(app, {});
    const session = await createSession(owner.accessToken, { type: 'NEW_SCHEME' });

    const cancelRes = await request(app)
      .post(`/api/v1/onboarding-sessions/${session.body.id}/cancel`)
      .set(authHeader(owner.accessToken));
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.status).toBe('CANCELLED');

    const editRes = await request(app)
      .patch(`/api/v1/onboarding-sessions/${session.body.id}/getting-started`)
      .set(authHeader(owner.accessToken))
      .send({ stateJurisdiction: 'NSW' });
    expect(editRes.status).toBe(409);

    const cancelAgainRes = await request(app)
      .post(`/api/v1/onboarding-sessions/${session.body.id}/cancel`)
      .set(authHeader(owner.accessToken));
    expect(cancelAgainRes.status).toBe(409);
  });

  it('re-submitting the exact same getting-started values is allowed even once the session is no longer editable (navigating forward, not editing)', async () => {
    const owner = await registerTestUser(app, {});
    const session = await createSession(owner.accessToken, { type: 'NEW_SCHEME' });

    const firstSave = await request(app)
      .patch(`/api/v1/onboarding-sessions/${session.body.id}/getting-started`)
      .set(authHeader(owner.accessToken))
      .send({ stateJurisdiction: 'NSW', schemeType: 'RESIDENTIAL' });
    expect(firstSave.status).toBe(200);

    const cancelRes = await request(app)
      .post(`/api/v1/onboarding-sessions/${session.body.id}/cancel`)
      .set(authHeader(owner.accessToken));
    expect(cancelRes.status).toBe(200);

    // Same wizard step, same values — this is the "just clicked Continue
    // again while navigating" case, never a real edit attempt.
    const resubmit = await request(app)
      .patch(`/api/v1/onboarding-sessions/${session.body.id}/getting-started`)
      .set(authHeader(owner.accessToken))
      .send({ stateJurisdiction: 'NSW', schemeType: 'RESIDENTIAL' });
    expect(resubmit.status).toBe(200);
    expect(resubmit.body.stateJurisdiction).toBe('NSW');

    // A genuine change is still rejected — the status gate still protects
    // against a real edit, only identical resubmission is let through.
    const genuineEdit = await request(app)
      .patch(`/api/v1/onboarding-sessions/${session.body.id}/getting-started`)
      .set(authHeader(owner.accessToken))
      .send({ stateJurisdiction: 'VIC' });
    expect(genuineEdit.status).toBe(409);
  });
});

describe('onboarding documents — upload, duplicate detection, isolation', () => {
  it('uploads a document, moving the session out of DRAFT', async () => {
    const owner = await registerTestUser(app, {});
    const session = await createSession(owner.accessToken, { type: 'NEW_SCHEME' });

    const res = await uploadDocument(owner.accessToken, session.body.id, {
      fileName: 'budget.csv',
      contentType: 'text/csv',
      content: 'lot number,unit,entitlement\n1,1,127\n',
    });
    expect(res.status).toBe(201);
    expect(presignPutMock).toHaveBeenCalledTimes(1);

    const reload = await request(app)
      .get(`/api/v1/onboarding-sessions/${session.body.id}`)
      .set(authHeader(owner.accessToken));
    expect(reload.body.session.status).toBe('PROCESSING_DOCUMENTS');
    expect(reload.body.documents).toHaveLength(1);
  });

  it('rejects an exact byte-for-byte re-upload within the same session', async () => {
    const owner = await registerTestUser(app, {});
    const session = await createSession(owner.accessToken, { type: 'NEW_SCHEME' });
    const doc = { fileName: 'plan.pdf', contentType: 'application/pdf', content: '%PDF-same-bytes' };

    const first = await uploadDocument(owner.accessToken, session.body.id, doc);
    expect(first.status).toBe(201);

    const second = await uploadDocument(owner.accessToken, session.body.id, doc);
    expect(second.status).toBe(409);
  });

  it('allows the SAME source document to be uploaded to two DIFFERENT sessions (dedup is per-session)', async () => {
    const owner = await registerTestUser(app, {});
    const sessionA = await createSession(owner.accessToken, { type: 'NEW_SCHEME' });
    const sessionB = await createSession(owner.accessToken, { type: 'NEW_SCHEME' });
    const doc = { fileName: 'plan.pdf', contentType: 'application/pdf', content: '%PDF-reused-bytes' };

    expect((await uploadDocument(owner.accessToken, sessionA.body.id, doc)).status).toBe(201);
    expect((await uploadDocument(owner.accessToken, sessionB.body.id, doc)).status).toBe(201);
  });

  it('a different organisation cannot upload into a session it does not own', async () => {
    const owner = await registerTestUser(app, {});
    const session = await createSession(owner.accessToken, { type: 'NEW_SCHEME' });
    const otherOrg = await registerTestUser(app, {});

    const presignRes = await request(app)
      .post(`/api/v1/onboarding-sessions/${session.body.id}/documents/presign`)
      .set(authHeader(otherOrg.accessToken))
      .send({ fileName: 'x.pdf', contentType: 'application/pdf', fileSize: 10 });
    expect(presignRes.status).toBe(404);
  });
});

describe('durable document classification processing', () => {
  it('classifies a real lot-entitlement CSV deterministically, without any AI call', async () => {
    const owner = await registerTestUser(app, {});
    const session = await createSession(owner.accessToken, { type: 'NEW_SCHEME' });

    const uploadRes = await uploadDocument(owner.accessToken, session.body.id, {
      fileName: 'SP98390_Lot_Entitlements.csv',
      contentType: 'text/csv',
      content: 'Unit No,Unit No,Entitlement\n1,1,127\n2,2,122\n',
    });
    expect(uploadRes.status).toBe(201);
    expect(uploadRes.body.status).toBe('QUEUED_FOR_CLASSIFICATION');

    await getOnboardingJobRunner().runOnce();

    const listRes = await request(app)
      .get(`/api/v1/onboarding-sessions/${session.body.id}/documents`)
      .set(authHeader(owner.accessToken));
    expect(listRes.body[0].status).toBe('CLASSIFIED');
    expect(listRes.body[0].category).toBe('LOT_ENTITLEMENT_SCHEDULE');
  });

  it('classifies an unrecognisable document as NEEDS_REVIEW, UNCLASSIFIED — never guesses', async () => {
    const owner = await registerTestUser(app, {});
    const session = await createSession(owner.accessToken, { type: 'NEW_SCHEME' });

    const uploadRes = await uploadDocument(owner.accessToken, session.body.id, {
      fileName: 'random-notes.csv',
      contentType: 'text/csv',
      content: 'foo,bar\n1,2\n',
    });
    expect(uploadRes.status).toBe(201);

    await getOnboardingJobRunner().runOnce();

    const listRes = await request(app)
      .get(`/api/v1/onboarding-sessions/${session.body.id}/documents`)
      .set(authHeader(owner.accessToken));
    expect(listRes.body[0].status).toBe('NEEDS_REVIEW');
    expect(listRes.body[0].category).toBe('UNCLASSIFIED');
  });

  it('a human reclassification is recorded at maximum confidence and clears the needs-review state', async () => {
    const owner = await registerTestUser(app, {});
    const session = await createSession(owner.accessToken, { type: 'NEW_SCHEME' });
    const uploadRes = await uploadDocument(owner.accessToken, session.body.id, {
      fileName: 'random-notes.csv',
      contentType: 'text/csv',
      content: 'foo,bar\n1,2\n',
    });
    await getOnboardingJobRunner().runOnce();

    const reclassifyRes = await request(app)
      .patch(
        `/api/v1/onboarding-sessions/${session.body.id}/documents/${uploadRes.body.id}/reclassify`,
      )
      .set(authHeader(owner.accessToken))
      .send({ category: 'CREDITORS_AND_AGED_PAYABLES' });
    expect(reclassifyRes.status).toBe(200);
    expect(reclassifyRes.body.category).toBe('CREDITORS_AND_AGED_PAYABLES');
    expect(reclassifyRes.body.status).toBe('CLASSIFIED');
    expect(reclassifyRes.body.categoryConfidence).toBe('1');
  });

  it('never enqueues two job rows for the same idempotency key (duplicate-extraction prevention)', async () => {
    const owner = await registerTestUser(app, {});
    const key = `test-idempotency-${Date.now()}`;
    await enqueueJob(testPrisma, {
      organisationId: owner.organisationId,
      jobType: 'ONBOARDING_DOCUMENT_CLASSIFICATION',
      idempotencyKey: key,
      payload: { onboardingDocumentId: 'does-not-matter' },
    });
    await enqueueJob(testPrisma, {
      organisationId: owner.organisationId,
      jobType: 'ONBOARDING_DOCUMENT_CLASSIFICATION',
      idempotencyKey: key,
      payload: { onboardingDocumentId: 'does-not-matter' },
    });
    const rows = await testPrisma.processingJob.findMany({ where: { idempotencyKey: key } });
    expect(rows).toHaveLength(1);
  });

  it('reclaims a job whose lease has expired — the restart-recovery mechanism', async () => {
    const owner = await registerTestUser(app, {});
    const key = `test-lease-${Date.now()}`;
    const job = await enqueueJob(testPrisma, {
      organisationId: owner.organisationId,
      jobType: 'ONBOARDING_DOCUMENT_CLASSIFICATION',
      idempotencyKey: key,
      payload: { onboardingDocumentId: 'does-not-exist' },
    });

    // Simulate a worker that claimed this job and then crashed mid-run,
    // before its lease expired — exactly the restart scenario, without
    // actually killing the process.
    await testPrisma.processingJob.update({
      where: { id: job.id },
      data: {
        status: 'RUNNING',
        claimedByWorkerId: 'crashed-worker',
        claimedAt: new Date(Date.now() - 120000),
        leaseExpiresAt: new Date(Date.now() - 60000),
      },
    });

    await getOnboardingJobRunner().runOnce();

    const reclaimed = await testPrisma.processingJob.findUnique({ where: { id: job.id } });
    // The handler itself returns {skipped:true} for a document that
    // doesn't exist (see createClassificationJobHandler) — SUCCEEDED here
    // is proof the job was genuinely reclaimed and run, not left stuck.
    expect(reclaimed?.status).toBe('SUCCEEDED');
    expect(reclaimed?.claimedByWorkerId).not.toBe('crashed-worker');
  });

  it('retrying a FAILED document re-queues it and a subsequent successful run clears FAILED', async () => {
    const owner = await registerTestUser(app, {});
    const session = await createSession(owner.accessToken, { type: 'NEW_SCHEME' });
    const uploadRes = await uploadDocument(owner.accessToken, session.body.id, {
      fileName: 'plan.pdf',
      contentType: 'application/pdf',
      content: '%PDF-will-fail',
    });

    getObjectBytesMock.mockRejectedValueOnce(new Error('S3 transient failure'));
    await testPrisma.processingJob.updateMany({ data: { maxAttempts: 1 } });
    await getOnboardingJobRunner().runOnce();

    const failed = await testPrisma.onboardingDocument.findUnique({
      where: { id: uploadRes.body.id },
    });
    expect(failed?.status).toBe('FAILED');

    const retryRes = await request(app)
      .post(`/api/v1/onboarding-sessions/${session.body.id}/documents/${uploadRes.body.id}/retry`)
      .set(authHeader(owner.accessToken));
    expect(retryRes.status).toBe(200);
    expect(retryRes.body.status).toBe('QUEUED_FOR_CLASSIFICATION');

    getObjectBytesMock.mockResolvedValue(Buffer.from('%PDF-recovers-fine'));
    await getOnboardingJobRunner().runOnce();

    const recovered = await testPrisma.onboardingDocument.findUnique({
      where: { id: uploadRes.body.id },
    });
    expect(recovered?.status).not.toBe('FAILED');
  });
});
