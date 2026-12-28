import request from 'supertest';
import { createHash } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * M6 final remediation, phase B — issuance/document storage concurrency
 * (design doc §20.3), durable regeneration + delivery (§20.4) and the
 * contractor document link (§20.8).
 *
 * Storage is an in-memory mock of src/lib/s3.js (no S3 access at all) that
 * honours the conditional-create flag and can be made to fail or to pause an
 * upload, so concurrent interleavings are forced deterministically. The
 * database is real; concurrent requests are genuinely concurrent
 * (Promise.all against the same app/pool). Email is mocked.
 */

const storage = vi.hoisted(() => {
  const objects = new Map<string, Buffer>();
  const hooks: { beforePut: null | ((key: string) => Promise<void>); failures: number } = { beforePut: null, failures: 0 };
  const putMock = vi.fn(async (key: string, bytes: Buffer, _contentType: string, options?: { ifNoneMatch?: boolean }) => {
    if (hooks.beforePut) await hooks.beforePut(key);
    if (hooks.failures > 0) {
      hooks.failures -= 1;
      throw new Error('Simulated S3 503 SlowDown');
    }
    if (options?.ifNoneMatch && objects.has(key)) throw new Error('PreconditionFailed');
    objects.set(key, Buffer.from(bytes));
  });
  const deleteMock = vi.fn(async (key: string) => {
    objects.delete(key);
    return true;
  });
  return { objects, hooks, putMock, deleteMock };
});

const { sendMock } = vi.hoisted(() => ({ sendMock: vi.fn().mockResolvedValue({}) }));

vi.mock('../../src/lib/s3.js', () => ({
  putObjectBytes: storage.putMock,
  deleteObjectBestEffort: storage.deleteMock,
  presignGet: vi.fn(async (key: string, ttl?: number) => `https://s3.example.com/${key}?ttl=${ttl ?? 300}`),
  presignPut: vi.fn(async (key: string) => `https://s3.example.com/${key}?upload=1`),
}));

vi.mock('../../src/lib/email.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/email.js')>();
  return { ...actual, emailService: { send: sendMock }, isEmailSendSuppressed: () => false };
});

import { createApp } from '../../src/app.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import { authHeader } from '../helpers/auth.js';
import { extractPdfText, issuanceFixtures } from '../helpers/workOrderIssuanceFixtures.js';
import { enqueueJob, ProcessingJobRunner } from '../../src/modules/onboarding/processing/job-runner.js';
import { createWorkOrderDocumentGenerationJobHandler, WorkOrdersService } from '../../src/modules/work-orders/work-orders.service.js';
import { WorkOrderVariationsService } from '../../src/modules/work-orders/work-order-variations.service.js';
import { generateWorkOrderIssuanceDocument, type WorkOrderIssuanceDocumentInput } from '../../src/lib/workOrderIssuanceDocument.js';

const app = createApp();
const f = issuanceFixtures(app);
const jobs = new ProcessingJobRunner(testPrisma, {
  WORK_ORDER_DOCUMENT_GENERATION: createWorkOrderDocumentGenerationJobHandler(testPrisma),
});

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Pauses every upload until `n` uploads have arrived (bounded), so the
 * racing requests have all stored their PDF before any enters its
 * transaction. */
function holdUploadsUntil(n: number) {
  let arrivals = 0;
  let release!: () => void;
  const all = new Promise<void>((resolve) => (release = resolve));
  storage.hooks.beforePut = async () => {
    arrivals += 1;
    if (arrivals >= n) release();
    await Promise.race([all, sleep(5000)]);
  };
}

async function documents(workOrderId: string) {
  return testPrisma.workOrderIssuanceDocument.findMany({ where: { workOrderId }, orderBy: { version: 'asc' } });
}

async function attemptVersions(workOrderId: string) {
  const attempts = await testPrisma.workOrderIssuanceDeliveryAttempt.findMany({
    where: { issuanceDocument: { workOrderId } },
    orderBy: { attemptedAt: 'asc' },
  });
  return attempts.map((a) => a.documentVersion);
}

async function expectNotIssued(workOrderId: string) {
  const wo = await testPrisma.workOrder.findUniqueOrThrow({ where: { id: workOrderId } });
  expect(wo.status).toBe('READY');
  expect(await testPrisma.workOrderIssuanceDocument.count({ where: { workOrderId } })).toBe(0);
  expect(await testPrisma.purchaseCommitment.count({ where: { workOrderId } })).toBe(0);
}

async function approve(token: string, variationId: string) {
  return request(app).post(`/api/v1/work-order-variations/${variationId}/approve`).set(authHeader(token)).send({});
}

function tokenFromEmail(callIndex: number): string {
  const text = (sendMock.mock.calls[callIndex]![0] as { text: string }).text;
  return /\/external\/work-order-documents\/([0-9a-f]{64})/.exec(text)![1]!;
}

describe('M6 final remediation — document storage concurrency, durable regeneration and contractor links', () => {
  beforeEach(async () => {
    await resetDb();
    vi.clearAllMocks();
    storage.objects.clear();
    storage.hooks.beforePut = null;
    storage.hooks.failures = 0;
    sendMock.mockResolvedValue({});
  });

  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  describe('§20.3 issuance and document storage concurrency', () => {
    it('two simultaneous issuances with different site instructions: exactly one wins, its snapshot and stored PDF carry its instructions, the loser’s object is deleted and the winner’s never overwritten', async () => {
      const ctx = await f.standardSetup();
      holdUploadsUntil(2);
      const [a, b] = await Promise.all([
        f.issue(ctx.accessToken, ctx.workOrderId, { siteDetailsConfirmed: true, siteAccessInstructions: 'Gate A: ring the bell' }),
        f.issue(ctx.accessToken, ctx.workOrderId, { siteDetailsConfirmed: true, siteAccessInstructions: 'Gate B: loading dock' }),
      ]);
      expect([a.status, b.status].sort()).toEqual([200, 409]);
      const winner = a.status === 200 ? 'Gate A: ring the bell' : 'Gate B: loading dock';
      const loser = a.status === 200 ? 'Gate B: loading dock' : 'Gate A: ring the bell';

      const docs = await documents(ctx.workOrderId);
      expect(docs).toHaveLength(1);
      const doc = docs[0]!;
      expect((doc.snapshot as unknown as WorkOrderIssuanceDocumentInput).siteAccessInstructions).toBe(winner);

      // Two uploads, two different immutable keys, both conditional creates.
      const putKeys = storage.putMock.mock.calls.map((c) => c[0]);
      expect(putKeys).toHaveLength(2);
      expect(new Set(putKeys).size).toBe(2);
      for (const key of putKeys) expect(key).toMatch(/^work-order-issuance\/[^/]+\/[^/]+\/v1-[0-9a-f-]{36}\.pdf$/);
      for (const call of storage.putMock.mock.calls) expect(call[3]).toEqual({ ifNoneMatch: true });

      // Only the winner's object remains; the loser deleted only its own key.
      expect([...storage.objects.keys()]).toEqual([doc.storageKey]);
      expect(storage.deleteMock).toHaveBeenCalledTimes(1);
      expect(storage.deleteMock.mock.calls[0]![0]).not.toBe(doc.storageKey);

      const stored = storage.objects.get(doc.storageKey!)!;
      expect(sha256(stored)).toBe(doc.pdfSha256);
      expect(stored.length).toBe(doc.pdfSizeBytes);
      const text = extractPdfText(stored);
      expect(text).toContain(winner);
      expect(text).not.toContain(loser);
      expect(await testPrisma.purchaseCommitment.count({ where: { workOrderId: ctx.workOrderId } })).toBe(1);
    });

    it('issuance racing a quote revision: a revision committed while the PDF was being stored makes issuance refuse (409 ISSUANCE_TERMS_CHANGED) and delete its object; run truly concurrently, exactly one of the two succeeds', async () => {
      const ctx = await f.standardSetup();
      let reviseStatus = 0;
      storage.hooks.beforePut = async () => {
        storage.hooks.beforePut = null;
        const revise = await request(app)
          .post(`/api/v1/quotes/${ctx.quoteId}/revise`)
          .set(authHeader(ctx.accessToken))
          .send({ amount: 9000 });
        reviseStatus = revise.status;
      };
      const issued = await f.issue(ctx.accessToken, ctx.workOrderId);
      expect([200, 201]).toContain(reviseStatus);
      expect(issued.status).toBe(409);
      expect(issued.body.error.code).toBe('ISSUANCE_TERMS_CHANGED');
      await expectNotIssued(ctx.workOrderId);
      expect(storage.objects.size).toBe(0);
      expect(storage.deleteMock).toHaveBeenCalledTimes(1);

      // Genuinely concurrent on a fresh work order: never both, never neither.
      const second = await f.buildReadyWorkOrder(ctx.accessToken, ctx.property.id, 8000, ctx.allocation);
      const [issueRes, reviseRes] = await Promise.all([
        f.issue(ctx.accessToken, second.workOrderId),
        request(app).post(`/api/v1/quotes/${second.quoteId}/revise`).set(authHeader(ctx.accessToken)).send({ amount: 9000 }),
      ]);
      const successes = [issueRes.status === 200, reviseRes.status < 300].filter(Boolean).length;
      expect(successes, `issue ${issueRes.status} / revise ${reviseRes.status}`).toBe(1);
      const wo = await testPrisma.workOrder.findUniqueOrThrow({ where: { id: second.workOrderId } });
      if (issueRes.status === 200) {
        expect(wo.status).toBe('ISSUED');
        const [doc] = await documents(second.workOrderId);
        expect((doc!.snapshot as unknown as WorkOrderIssuanceDocumentInput).governingQuoteDescription).toMatch(/\(original\)$/);
      } else {
        expect(wo.status).toBe('READY');
        expect(await testPrisma.workOrderIssuanceDocument.count({ where: { workOrderId: second.workOrderId } })).toBe(0);
      }
      // Every object left in storage is referenced by a document row.
      const referenced = new Set((await testPrisma.workOrderIssuanceDocument.findMany({ select: { storageKey: true } })).map((d) => d.storageKey));
      for (const key of storage.objects.keys()) expect(referenced.has(key)).toBe(true);
    });

    it('issuance racing a variation approval: an approval committed while the PDF was being stored makes issuance refuse; truly concurrent, the commitment and the latest document always equal the authorised total', async () => {
      const ctx = await f.standardSetup();
      const variationId = await f.createVariation(ctx.accessToken, ctx.workOrderId, 2000);
      let approveStatus = 0;
      storage.hooks.beforePut = async () => {
        storage.hooks.beforePut = null;
        approveStatus = (await approve(ctx.accessToken, variationId)).status;
      };
      const issued = await f.issue(ctx.accessToken, ctx.workOrderId);
      expect(approveStatus).toBe(200);
      expect(issued.status).toBe(409);
      expect(issued.body.error.code).toBe('ISSUANCE_TERMS_CHANGED');
      await expectNotIssued(ctx.workOrderId);
      expect(storage.objects.size).toBe(0);

      const retried = await f.issue(ctx.accessToken, ctx.workOrderId);
      expect(retried.status).toBe(200);
      const commitment = await testPrisma.purchaseCommitment.findUniqueOrThrow({ where: { workOrderId: ctx.workOrderId } });
      expect(commitment.committedAmount.toFixed(2)).toBe('10000.00');
      expect(((await documents(ctx.workOrderId))[0]!.snapshot as unknown as WorkOrderIssuanceDocumentInput).totalAmount).toBe('10000.00');

      // Truly concurrent.
      const second = await f.buildReadyWorkOrder(ctx.accessToken, ctx.property.id, 8000, ctx.allocation);
      const secondVariation = await f.createVariation(ctx.accessToken, second.workOrderId, 2000);
      const [issueRes, approveRes] = await Promise.all([f.issue(ctx.accessToken, second.workOrderId), approve(ctx.accessToken, secondVariation)]);
      expect(approveRes.status).toBe(200);
      if (issueRes.status !== 200) {
        expect(issueRes.status).toBe(409);
        expect((await f.issue(ctx.accessToken, second.workOrderId)).status).toBe(200);
      }
      await jobs.runOnce();
      const secondCommitment = await testPrisma.purchaseCommitment.findUniqueOrThrow({ where: { workOrderId: second.workOrderId } });
      expect(secondCommitment.committedAmount.toFixed(2)).toBe('10000.00');
      const latest = (await documents(second.workOrderId)).filter((d) => d.status === 'GENERATED').pop()!;
      expect((latest.snapshot as unknown as WorkOrderIssuanceDocumentInput).totalAmount).toBe('10000.00');
    });

    it('concurrent regeneration: two variations authorised at once produce distinct PENDING versions with cumulative snapshots and distinct objects; only the latest is delivered', async () => {
      const ctx = await f.standardSetup();
      expect((await f.issue(ctx.accessToken, ctx.workOrderId)).status).toBe(200);
      const v1 = await f.createVariation(ctx.accessToken, ctx.workOrderId, 1000);
      const v2 = await f.createVariation(ctx.accessToken, ctx.workOrderId, 2000);
      const results = await Promise.all([approve(ctx.accessToken, v1), approve(ctx.accessToken, v2)]);
      expect(results.map((r) => r.status)).toEqual([200, 200]);

      let docs = await documents(ctx.workOrderId);
      expect(docs.map((d) => [d.version, d.status])).toEqual([
        [1, 'GENERATED'],
        [2, 'PENDING'],
        [3, 'PENDING'],
      ]);
      const totals = docs.map((d) => (d.snapshot as unknown as WorkOrderIssuanceDocumentInput).totalAmount);
      expect(['9000.00', '10000.00']).toContain(totals[1]);
      expect(totals[2]).toBe('11000.00');
      const commitment = await testPrisma.purchaseCommitment.findUniqueOrThrow({ where: { workOrderId: ctx.workOrderId } });
      expect(commitment.committedAmount.toFixed(2)).toBe('11000.00');

      await jobs.runOnce();
      docs = await documents(ctx.workOrderId);
      expect(docs.map((d) => d.status)).toEqual(['GENERATED', 'GENERATED', 'GENERATED']);
      expect(new Set(docs.map((d) => d.storageKey)).size).toBe(3);
      for (const d of docs) expect(sha256(storage.objects.get(d.storageKey!)!)).toBe(d.pdfSha256);
      expect(storage.deleteMock).not.toHaveBeenCalled();
      expect(docs[1]!.autoDeliveryClaimedAt).toBeNull();
      expect(await attemptVersions(ctx.workOrderId)).toEqual([1, 3]);
    });

    it('a failed database transaction after a successful upload deletes the uploaded object and writes nothing — also when the delete itself fails (logged, original error returned)', async () => {
      // 8,000 against a 5,000 RESTRICT budget line.
      const ctx = await f.standardSetup(5000, 8000);
      const noReason = await f.issue(ctx.accessToken, ctx.workOrderId);
      expect(noReason.status).toBe(409);
      expect(noReason.body.error.code).toBe('BUDGET_OVERRIDE_REASON_REQUIRED');
      expect(storage.putMock).toHaveBeenCalledTimes(1);
      expect(storage.deleteMock).toHaveBeenCalledWith(storage.putMock.mock.calls[0]![0]);
      expect(storage.objects.size).toBe(0);
      await expectNotIssued(ctx.workOrderId);

      const pm = await f.roleToken(ctx.accessToken, ctx.organisationId, ctx.property.id, 'PROPERTY_MANAGER');
      storage.deleteMock.mockResolvedValueOnce(false);
      const withReason = await f.issue(pm, ctx.workOrderId, { siteDetailsConfirmed: true, overrideReason: 'Urgent safety repair' });
      expect(withReason.status).toBe(403);
      expect(withReason.body.error.code).toBe('BUDGET_OVERRIDE_REQUIRES_APPROVAL');
      expect(storage.deleteMock).toHaveBeenCalledTimes(2);
      await expectNotIssued(ctx.workOrderId);
    });

    it('the persisted snapshot is exactly what the stored PDF was rendered from (hash, size and re-render match)', async () => {
      const ctx = await f.standardSetup();
      expect((await f.issue(ctx.accessToken, ctx.workOrderId, { siteDetailsConfirmed: true, siteContactName: 'Jane Doe', siteAccessInstructions: 'Use the loading dock.' })).status).toBe(200);
      const [doc] = await documents(ctx.workOrderId);
      const stored = storage.objects.get(doc!.storageKey!)!;
      expect(sha256(stored)).toBe(doc!.pdfSha256);
      expect(stored.length).toBe(doc!.pdfSizeBytes);
      const rerendered = await generateWorkOrderIssuanceDocument(doc!.snapshot as unknown as WorkOrderIssuanceDocumentInput);
      expect(sha256(rerendered.bytes)).toBe(doc!.pdfSha256);
      expect(extractPdfText(stored)).toContain('Use the loading dock.');
    });
  });

  describe('§20.4 durable regeneration and delivery', () => {
    it('a transient storage failure is retried by the job and then succeeds; while pending, resend is refused and the version cannot be downloaded', async () => {
      const ctx = await f.standardSetup();
      expect((await f.issue(ctx.accessToken, ctx.workOrderId)).status).toBe(200);
      const variationId = await f.createVariation(ctx.accessToken, ctx.workOrderId, 2000);
      expect((await approve(ctx.accessToken, variationId)).status).toBe(200);

      const list = await request(app).get(`/api/v1/work-orders/${ctx.workOrderId}/issuance/documents`).set(authHeader(ctx.accessToken));
      expect(list.body).toMatchObject({ latestVersion: 2, currentVersion: 1, pendingVersion: 2, failedVersion: null });
      const pendingDoc = list.body.documents.find((d: { version: number }) => d.version === 2);
      expect(pendingDoc).toMatchObject({ status: 'PENDING', isCurrent: false, generatedAt: null });
      const resend = await request(app).post(`/api/v1/work-orders/${ctx.workOrderId}/issuance/resend`).set(authHeader(ctx.accessToken));
      expect(resend.status).toBe(409);
      expect(resend.body.error.code).toBe('REVISED_DOCUMENT_PENDING');
      const download = await request(app)
        .get(`/api/v1/work-orders/${ctx.workOrderId}/issuance/documents/${pendingDoc.id}/download`)
        .set(authHeader(ctx.accessToken));
      expect(download.status).toBe(409);

      storage.hooks.failures = 1;
      await jobs.runOnce();
      const job = await testPrisma.processingJob.findFirstOrThrow({ where: { idempotencyKey: `wo-doc:${pendingDoc.id}` } });
      expect(job).toMatchObject({ status: 'PENDING', attempts: 1 });
      expect(job.lastError).toContain('Simulated S3 503');
      expect((await documents(ctx.workOrderId))[1]!.status).toBe('PENDING');

      await jobs.runOnce();
      expect((await testPrisma.processingJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe('SUCCEEDED');
      const docs = await documents(ctx.workOrderId);
      expect(docs[1]).toMatchObject({ status: 'GENERATED', generationError: null });
      expect(await attemptVersions(ctx.workOrderId)).toEqual([1, 2]);
      const after = await request(app).get(`/api/v1/work-orders/${ctx.workOrderId}/issuance/documents`).set(authHeader(ctx.accessToken));
      expect(after.body).toMatchObject({ latestVersion: 2, currentVersion: 2, pendingVersion: null, failedVersion: null });
    });

    it('a permanent failure marks the version FAILED (resend refused) and retry-generation recovers it: generated and delivered', async () => {
      const ctx = await f.standardSetup();
      expect((await f.issue(ctx.accessToken, ctx.workOrderId)).status).toBe(200);
      const variationId = await f.createVariation(ctx.accessToken, ctx.workOrderId, 2000);
      expect((await approve(ctx.accessToken, variationId)).status).toBe(200);

      storage.hooks.failures = 3;
      for (let i = 0; i < 3; i += 1) await jobs.runOnce();
      const failed = (await documents(ctx.workOrderId))[1]!;
      expect(failed.status).toBe('FAILED');
      expect(failed.generationError).toContain('Simulated S3 503');
      expect((await testPrisma.processingJob.findFirstOrThrow({ where: { idempotencyKey: `wo-doc:${failed.id}` } })).status).toBe('DEAD_LETTER');
      expect(await testPrisma.activityEvent.count({ where: { entityId: ctx.workOrderId, eventType: 'WORK_ORDER_DOCUMENT_GENERATION_FAILED' } })).toBe(1);

      const list = await request(app).get(`/api/v1/work-orders/${ctx.workOrderId}/issuance/documents`).set(authHeader(ctx.accessToken));
      expect(list.body).toMatchObject({ currentVersion: 1, pendingVersion: null, failedVersion: 2 });
      const resend = await request(app).post(`/api/v1/work-orders/${ctx.workOrderId}/issuance/resend`).set(authHeader(ctx.accessToken));
      expect(resend.status).toBe(409);
      expect(resend.body.error.code).toBe('REVISED_DOCUMENT_FAILED');

      // Retry of a non-failed version is refused.
      const v1 = (await documents(ctx.workOrderId))[0]!;
      expect((await request(app).post(`/api/v1/work-orders/${ctx.workOrderId}/issuance/documents/${v1.id}/retry-generation`).set(authHeader(ctx.accessToken))).status).toBe(409);

      const retry = await request(app)
        .post(`/api/v1/work-orders/${ctx.workOrderId}/issuance/documents/${failed.id}/retry-generation`)
        .set(authHeader(ctx.accessToken));
      expect(retry.status).toBe(200);
      expect(retry.body).toMatchObject({ pendingVersion: 2, failedVersion: null });
      expect(await testPrisma.processingJob.count({ where: { idempotencyKey: `wo-doc:${failed.id}:retry-1` } })).toBe(1);

      await jobs.runOnce();
      const recovered = (await documents(ctx.workOrderId))[1]!;
      expect(recovered.status).toBe('GENERATED');
      expect(sha256(storage.objects.get(recovered.storageKey!)!)).toBe(recovered.pdfSha256);
      expect(await attemptVersions(ctx.workOrderId)).toEqual([1, 2]);
      expect((await request(app).post(`/api/v1/work-orders/${ctx.workOrderId}/issuance/resend`).set(authHeader(ctx.accessToken))).body.documentVersion).toBe(2);
    });

    it('duplicate job execution and duplicate authorisation never duplicate a version, a delivery, a stored object or a commitment adjustment', async () => {
      const ctx = await f.standardSetup();
      expect((await f.issue(ctx.accessToken, ctx.workOrderId)).status).toBe(200);
      const variationId = await f.createVariation(ctx.accessToken, ctx.workOrderId, 2000);
      expect((await approve(ctx.accessToken, variationId)).status).toBe(200);
      expect((await approve(ctx.accessToken, variationId)).status).toBe(409);
      const pending = (await documents(ctx.workOrderId))[1]!;

      // Re-enqueueing with the same idempotency key is a no-op.
      const again = await enqueueJob(testPrisma, {
        organisationId: ctx.organisationId,
        jobType: 'WORK_ORDER_DOCUMENT_GENERATION',
        idempotencyKey: `wo-doc:${pending.id}`,
        payload: { documentId: pending.id },
      });
      expect(await testPrisma.processingJob.count({ where: { jobType: 'WORK_ORDER_DOCUMENT_GENERATION' } })).toBe(1);
      expect(again.payload).toEqual({ documentId: pending.id });

      // Two executions of the same job body at once (e.g. a lease expired
      // mid-run and another worker reclaimed it).
      const service = new WorkOrdersService(testPrisma);
      holdUploadsUntil(2);
      const outcomes = await Promise.all([service.runDocumentGeneration(pending.id), service.runDocumentGeneration(pending.id)]);
      expect(outcomes.map((o) => o.outcome).sort()).toEqual(['ALREADY_GENERATED', 'GENERATED_AND_DELIVERED']);
      storage.hooks.beforePut = null;
      // ...and the runner picking the job up afterwards is a no-op too.
      await jobs.runOnce();

      const docs = await documents(ctx.workOrderId);
      expect(docs.map((d) => d.version)).toEqual([1, 2]);
      expect(await attemptVersions(ctx.workOrderId)).toEqual([1, 2]);
      const v2Objects = [...storage.objects.keys()].filter((k) => /\/v2-/.test(k));
      expect(v2Objects).toEqual([docs[1]!.storageKey]);
      const commitment = await testPrisma.purchaseCommitment.findUniqueOrThrow({
        where: { workOrderId: ctx.workOrderId },
        include: { events: true },
      });
      expect(commitment.committedAmount.toFixed(2)).toBe('10000.00');
      expect(commitment.events.filter((e) => e.eventType === 'ADJUSTED')).toHaveLength(1);
    });

    it('a superseded version is generated but never delivered; the latest one is', async () => {
      const ctx = await f.standardSetup();
      expect((await f.issue(ctx.accessToken, ctx.workOrderId)).status).toBe(200);
      for (const delta of [1000, 500]) {
        const id = await f.createVariation(ctx.accessToken, ctx.workOrderId, delta);
        expect((await approve(ctx.accessToken, id)).status).toBe(200);
      }
      await jobs.runOnce();
      const docs = await documents(ctx.workOrderId);
      expect(docs.map((d) => d.status)).toEqual(['GENERATED', 'GENERATED', 'GENERATED']);
      expect(await attemptVersions(ctx.workOrderId)).toEqual([1, 3]);
      const activity = await testPrisma.activityEvent.findMany({
        where: { entityId: ctx.workOrderId, eventType: 'WORK_ORDER_DOCUMENT_GENERATED' },
        orderBy: { createdAt: 'asc' },
      });
      expect(activity.map((a) => a.description)).toEqual([
        'Not delivered — superseded by a later version.',
        'Delivered to the contractor automatically.',
      ]);
    });

    it('all four authorisation paths (NONE, APPROVAL_ONLY, committee decision, WaslSign callback) record the PENDING version and its job inside the authorising transaction', async () => {
      const ctx = await f.standardSetup();
      expect((await f.issue(ctx.accessToken, ctx.workOrderId)).status).toBe(200);
      const variations = new WorkOrderVariationsService(testPrisma);
      const expectPendingVersion = async (version: number, total: string) => {
        const doc = (await documents(ctx.workOrderId)).find((d) => d.version === version)!;
        expect(doc.status).toBe('PENDING');
        expect((doc.snapshot as unknown as WorkOrderIssuanceDocumentInput).totalAmount).toBe(total);
        // Site details carried forward from the previous snapshot.
        expect(await testPrisma.processingJob.count({ where: { idempotencyKey: `wo-doc:${doc.id}` } })).toBe(1);
        const commitment = await testPrisma.purchaseCommitment.findUniqueOrThrow({ where: { workOrderId: ctx.workOrderId } });
        expect(commitment.committedAmount.toFixed(2)).toBe(total);
      };

      // NONE
      const none = await f.createVariation(ctx.accessToken, ctx.workOrderId, 100);
      expect((await approve(ctx.accessToken, none)).status).toBe(200);
      await expectPendingVersion(2, '8100.00');

      // APPROVAL_ONLY
      const approvalOnly = await f.createVariation(ctx.accessToken, ctx.workOrderId, 200);
      expect((await request(app).patch(`/api/v1/work-order-variations/${approvalOnly}/workflow-mode`).set(authHeader(ctx.accessToken)).send({ workflowMode: 'APPROVAL_ONLY' })).status).toBe(200);
      expect((await approve(ctx.accessToken, approvalOnly)).status).toBe(200);
      await expectPendingVersion(3, '8300.00');

      // Committee decision (the service CommitteeDecisionService calls once a tally resolves).
      const committee = await f.createVariation(ctx.accessToken, ctx.workOrderId, 300);
      expect((await request(app).patch(`/api/v1/work-order-variations/${committee}/workflow-mode`).set(authHeader(ctx.accessToken)).send({ workflowMode: 'APPROVAL_ONLY' })).status).toBe(200);
      await variations.approveViaCommitteeDecision(ctx.organisationId, committee, ctx.userId);
      await expectPendingVersion(4, '8600.00');

      // WaslSign completion callback.
      const signed = await f.createVariation(ctx.accessToken, ctx.workOrderId, 400);
      await testPrisma.workOrderVariation.update({
        where: { id: signed },
        data: { workflowMode: 'SIGNATURE_ONLY', signatureStatus: 'PENDING', waslSignAgreementId: 'agr-phase-b-1' },
      });
      const callback = await variations.handleWaslSignCallback({
        eventId: `evt-${signed}`,
        eventType: 'SIGNED',
        sourceEntityId: signed,
        waslSignAgreementId: 'agr-phase-b-1',
      });
      expect(callback.handled).toBe(true);
      await expectPendingVersion(5, '9000.00');

      const snapshots = (await documents(ctx.workOrderId)).map((d) => d.snapshot as unknown as WorkOrderIssuanceDocumentInput);
      expect(new Set(snapshots.map((s) => JSON.stringify([s.siteContactName, s.siteAccessInstructions, s.conditions]))).size).toBe(1);

      await jobs.runOnce();
      expect((await documents(ctx.workOrderId)).every((d) => d.status === 'GENERATED')).toBe(true);
      expect(await attemptVersions(ctx.workOrderId)).toEqual([1, 5]);
    });
  });

  describe('§20.8 contractor document link', () => {
    it('emails an application link (never an S3 URL); the link authorises then returns a 60-second URL for exactly its version, audits access, flags supersession, and dies on revocation, contractor change and cancellation', async () => {
      const ctx = await f.standardSetup();
      expect((await f.issue(ctx.accessToken, ctx.workOrderId)).status).toBe(200);
      const email = sendMock.mock.calls[0]![0] as { html: string; text: string };
      expect(email.html).toContain('/external/work-order-documents/');
      expect(email.html).not.toContain('s3.example.com');
      expect(email.text).not.toContain('s3.example.com');
      const raw1 = tokenFromEmail(0);

      // Hash-only at rest.
      const tokenRow = await testPrisma.workOrderDocumentAccessToken.findFirstOrThrow({ where: { workOrderId: ctx.workOrderId } });
      expect(tokenRow.tokenHash).toBe(createHash('sha256').update(raw1).digest('hex'));
      expect(JSON.stringify(tokenRow)).not.toContain(raw1);
      expect(tokenRow.expiresAt.getTime() - tokenRow.createdAt.getTime()).toBeGreaterThanOrEqual(30 * 24 * 3600 * 1000 - 5000);

      const meta = await request(app).get(`/api/v1/work-order-documents/${raw1}`);
      expect(meta.status).toBe(200);
      expect(meta.body).toMatchObject({ documentVersion: 1, superseded: false, latestVersion: 1 });
      expect(JSON.stringify(meta.body)).not.toContain('8000');
      const download = await request(app).post(`/api/v1/work-order-documents/${raw1}/download`);
      expect(download.status).toBe(200);
      const v1 = (await documents(ctx.workOrderId))[0]!;
      expect(download.body.url).toBe(`https://s3.example.com/${v1.storageKey}?ttl=60`);
      expect(download.body.expiresInSeconds).toBe(60);
      const accessed = await testPrisma.workOrderDocumentAccessToken.findUniqueOrThrow({ where: { id: tokenRow.id } });
      expect(accessed.accessCount).toBe(1);
      expect(accessed.lastAccessedAt).not.toBeNull();
      expect(await testPrisma.activityEvent.count({ where: { entityId: ctx.workOrderId, eventType: 'WORK_ORDER_DOCUMENT_ACCESSED' } })).toBe(1);

      const attempts = await request(app).get(`/api/v1/work-orders/${ctx.workOrderId}/issuance/delivery-attempts`).set(authHeader(ctx.accessToken));
      expect(attempts.body[0]).toMatchObject({ documentId: v1.id, documentVersion: 1, status: 'SENT', accessToken: { state: 'ACTIVE', accessCount: 1 } });

      // A revised version: the v1 link still opens v1 (historical), flagged superseded.
      const variationId = await f.createVariation(ctx.accessToken, ctx.workOrderId, 2000);
      expect((await approve(ctx.accessToken, variationId)).status).toBe(200);
      await jobs.runOnce();
      const raw2 = tokenFromEmail(1);
      expect((await request(app).get(`/api/v1/work-order-documents/${raw1}`)).body).toMatchObject({ documentVersion: 1, superseded: true, latestVersion: 2 });
      expect((await request(app).post(`/api/v1/work-order-documents/${raw1}/download`)).body.url).toContain(v1.storageKey!);
      expect((await request(app).get(`/api/v1/work-order-documents/${raw2}`)).body).toMatchObject({ documentVersion: 2, superseded: false });

      // Staff revoke one link.
      const listed = await request(app).get(`/api/v1/work-orders/${ctx.workOrderId}/issuance/access-tokens`).set(authHeader(ctx.accessToken));
      expect(listed.status).toBe(200);
      expect(listed.body).toHaveLength(2);
      expect(JSON.stringify(listed.body)).not.toContain(raw1);
      const v1TokenId = listed.body.find((t: { documentVersion: number }) => t.documentVersion === 1).id;
      const revoke = await request(app).post(`/api/v1/work-orders/${ctx.workOrderId}/issuance/access-tokens/revoke`).set(authHeader(ctx.accessToken)).send({ tokenId: v1TokenId });
      expect(revoke.body).toEqual({ revokedCount: 1 });
      expect((await request(app).get(`/api/v1/work-order-documents/${raw1}`)).status).toBe(404);
      expect((await request(app).post(`/api/v1/work-order-documents/${raw1}/download`)).status).toBe(404);
      expect((await request(app).get(`/api/v1/work-order-documents/${raw2}`)).status).toBe(200);

      // Staff still download every historical version.
      expect((await request(app).get(`/api/v1/work-orders/${ctx.workOrderId}/issuance/documents/${v1.id}/download`).set(authHeader(ctx.accessToken))).status).toBe(200);

      // Cancellation revokes every remaining link in the same transaction.
      const cancel = await request(app)
        .post(`/api/v1/work-orders/${ctx.workOrderId}/cancel`)
        .set(authHeader(ctx.accessToken))
        .send({ reason: 'No longer required', obligationAssessment: { workPerformedAmount: '0', cancellationChargesAmount: '0', materialsAmount: '0', otherObligationsAmount: '0' } });
      expect(cancel.status).toBe(200);
      expect((await request(app).get(`/api/v1/work-order-documents/${raw2}`)).status).toBe(404);
      const revoked = await testPrisma.workOrderDocumentAccessToken.findMany({ where: { workOrderId: ctx.workOrderId } });
      expect(revoked.map((t) => t.revokedReason).sort()).toEqual(['CANCELLED', 'STAFF_REVOKED']);
      // Nothing is sent for a cancelled work order.
      expect((await request(app).post(`/api/v1/work-orders/${ctx.workOrderId}/issuance/resend`).set(authHeader(ctx.accessToken))).status).toBe(409);
    });

    it('revokes the links when the contractor changes', async () => {
      const ctx = await f.standardSetup();
      // Assign a different contractor before issuance? Links only exist after
      // delivery — so issue, then reassign through the contractor endpoint.
      expect((await f.issue(ctx.accessToken, ctx.workOrderId)).status).toBe(200);
      const raw = tokenFromEmail(0);
      const other = await request(app)
        .post('/api/v1/contractors')
        .set(authHeader(ctx.accessToken))
        .send({ name: 'Other Lift Co', email: `other-${Math.random().toString(36).slice(2, 8)}@lift.example`, tradeTypes: ['STRUCTURAL'] });
      const reassign = await request(app).patch(`/api/v1/work-orders/${ctx.workOrderId}/contractor`).set(authHeader(ctx.accessToken)).send({ contractorId: other.body.id });
      expect(reassign.status).toBe(200);
      expect((await request(app).get(`/api/v1/work-order-documents/${raw}`)).status).toBe(404);
      const token = await testPrisma.workOrderDocumentAccessToken.findFirstOrThrow({ where: { workOrderId: ctx.workOrderId } });
      expect(token.revokedReason).toBe('CONTRACTOR_CHANGED');
    });
  });
});
