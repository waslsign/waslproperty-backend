import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * M7 B2 — design §3, §6, §18.5: completion is a staff acceptance (never the
 * generic status PATCH, never a contractor report on its own); a
 * non-financial work order still completes; the reporter is told in plain
 * language and never sees contractor or financial data; resident feedback
 * is policy-gated and once only.
 */

const storage = vi.hoisted(() => ({ objects: new Map<string, Buffer>() }));
vi.mock('../../src/lib/s3.js', () => ({
  putObjectBytes: vi.fn(async (key: string, bytes: Buffer) => {
    storage.objects.set(key, Buffer.from(bytes));
  }),
  getObjectBytes: vi.fn(async (key: string) => {
    const bytes = storage.objects.get(key);
    if (!bytes) throw new Error('NoSuchKey');
    return bytes;
  }),
  deleteObjectBestEffort: vi.fn(async (key: string) => storage.objects.delete(key)),
  presignGet: vi.fn(async (key: string) => `https://s3.example.com/${key}?download=1`),
  presignPut: vi.fn(async (key: string) => `https://s3.example.com/${key}?upload=1`),
}));

import { createApp } from '../../src/app.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import { authHeader, registerTestUser } from '../helpers/auth.js';
import { commitmentFor, issue, roleToken, standardSetup } from '../helpers/m7-fixtures.js';

const app = createApp();
const PDF = Buffer.from('%PDF-1.4\n% completion certificate\n%%EOF\n');

async function nonFinancialWorkOrder(accessToken: string, reporterToken?: (propertyId: string) => Promise<string>) {
  const t = authHeader(accessToken);
  const property = await request(app)
    .post('/api/v1/properties')
    .set(t)
    .send({ name: 'Marina Heights', code: `MARINA-${Math.random().toString(36).slice(2, 8)}`, addressLine1: '1 Marina Blvd', city: 'Dubai', country: 'UAE', propertyType: 'MIXED_USE' });
  expect(property.status).toBe(201);
  const propertyId = property.body.id as string;
  const resident = reporterToken ? await reporterToken(propertyId) : null;
  const mr = await request(app)
    .post('/api/v1/maintenance-requests')
    .set(authHeader(resident ?? accessToken))
    .send({ propertyId, title: 'Bedroom AC leaking', description: 'The bedroom AC is leaking water.', category: 'HVAC', priority: 'HIGH' });
  expect(mr.status, JSON.stringify(mr.body)).toBe(201);
  const wo = await request(app)
    .post('/api/v1/work-orders')
    .set(t)
    .send({ maintenanceRequestId: mr.body.id, title: 'Repair AC', description: 'Replace the drain pan.', priority: 'HIGH' });
  expect(wo.status).toBe(201);
  return { propertyId, maintenanceRequestId: mr.body.id as string, workOrderId: wo.body.id as string, residentToken: resident };
}

const status = (token: string, id: string, body: Record<string, unknown>) =>
  request(app).patch(`/api/v1/work-orders/${id}/status`).set(authHeader(token)).send(body);
const accept = (token: string, id: string, body: Record<string, unknown> = {}) =>
  request(app).post(`/api/v1/work-orders/${id}/completion/accept`).set(authHeader(token)).send(body);
const completion = (token: string, id: string) => request(app).get(`/api/v1/work-orders/${id}/completion`).set(authHeader(token));

async function uploadEvidence(token: string, workOrderId: string, kind: string, bytes = PDF) {
  const presign = await request(app)
    .post(`/api/v1/work-orders/${workOrderId}/attachments/presign`)
    .set(authHeader(token))
    .send({ kind, fileName: 'evidence.pdf', contentType: 'application/pdf', fileSize: bytes.length });
  expect(presign.status, JSON.stringify(presign.body)).toBe(200);
  storage.objects.set(presign.body.storageKey, bytes);
  return request(app)
    .post(`/api/v1/work-orders/${workOrderId}/attachments`)
    .set(authHeader(token))
    .send({ kind, storageKey: presign.body.storageKey, fileName: 'evidence.pdf', contentType: 'application/pdf', fileSize: bytes.length });
}

describe('M7 B2 — completion lifecycle', () => {
  beforeEach(async () => {
    await resetDb();
    storage.objects.clear();
    vi.clearAllMocks();
  });

  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('refuses COMPLETED through the generic status PATCH and completes a non-financial, contractor-less work order by acceptance', async () => {
    const owner = await registerTestUser(app);
    const { workOrderId } = await nonFinancialWorkOrder(owner.accessToken);

    // Not yet issued / scheduled: acceptance is refused.
    const early = await accept(owner.accessToken, workOrderId);
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe('COMPLETION_NOT_ALLOWED_IN_STATUS');

    expect((await status(owner.accessToken, workOrderId, { status: 'READY' })).status).toBe(200);
    expect((await status(owner.accessToken, workOrderId, { status: 'SCHEDULED', scheduledAt: new Date(Date.now() + 86_400_000).toISOString() })).status).toBe(200);
    const patch = await status(owner.accessToken, workOrderId, { status: 'COMPLETED' });
    expect(patch.status).toBe(409);
    expect(patch.body.error.code).toBe('COMPLETION_ACCEPTANCE_REQUIRED');
    expect((await status(owner.accessToken, workOrderId, { status: 'IN_PROGRESS' })).status).toBe(200);
    expect((await status(owner.accessToken, workOrderId, { status: 'COMPLETED' })).body.error.code).toBe('COMPLETION_ACCEPTANCE_REQUIRED');

    const before = await completion(owner.accessToken, workOrderId);
    expect(before.status).toBe(200);
    expect(before.body.operationalStage).toBe('WORK_IN_PROGRESS');
    expect(before.body.requirements.policySource).toBe('NONE');
    expect(before.body.requirements.allMandatorySatisfied).toBe(true);

    const accepted = await accept(owner.accessToken, workOrderId, { notes: 'Checked on site.' });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(accepted.body.workOrder.status).toBe('COMPLETED');
    expect(accepted.body.workOrder.completedAt).toBeTruthy();
    expect(accepted.body.acceptance.policySource).toBe('NONE');

    const after = await completion(owner.accessToken, workOrderId);
    expect(after.body.operationalStage).toBe('COMPLETION_ACCEPTED');
    expect(after.body.acceptance.notes).toBe('Checked on site.');
    const events = await testPrisma.activityEvent.findMany({ where: { entityId: workOrderId, eventType: 'WORK_ORDER_COMPLETION_ACCEPTED' } });
    expect(events).toHaveLength(1);

    // Accepting twice is refused.
    expect((await accept(owner.accessToken, workOrderId)).body.error.code).toBe('COMPLETION_NOT_ALLOWED_IN_STATUS');
  });

  it('accepts from ISSUED on a financial work order, supersedes earlier reports and accepts the latest staff report', async () => {
    const ctx = await standardSetup(app);
    expect((await issue(app, ctx.accessToken, ctx.workOrderId)).status).toBe(200);

    const report = (notes: string) =>
      request(app)
        .post(`/api/v1/work-orders/${ctx.workOrderId}/completion/submissions`)
        .set(authHeader(ctx.accessToken))
        .send({ notes, completedOn: '2026-12-20', attachmentIds: [] });
    const first = await report('Lift repaired');
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body).toMatchObject({ kind: 'COMPLETION_REPORT', status: 'RECEIVED', channel: 'STAFF_RECORDED' });
    const second = await report('Lift repaired and tested');
    expect(second.status).toBe(201);

    const subs = await testPrisma.workOrderSubmission.findMany({ where: { workOrderId: ctx.workOrderId }, orderBy: { createdAt: 'asc' } });
    expect(subs.map((s) => s.status)).toEqual(['SUPERSEDED', 'RECEIVED']);
    expect((await completion(ctx.accessToken, ctx.workOrderId)).body.operationalStage).toBe('COMPLETION_SUBMITTED');

    // Request changes on the open report, then accept with no RECEIVED report.
    const changes = await request(app)
      .post(`/api/v1/work-orders/${ctx.workOrderId}/completion/submissions/${subs[1]!.id}/request-changes`)
      .set(authHeader(ctx.accessToken))
      .send({ reason: 'Please add the lift certificate.' });
    expect(changes.status, JSON.stringify(changes.body)).toBe(200);
    expect((await completion(ctx.accessToken, ctx.workOrderId)).body.operationalStage).toBe('CHANGES_REQUESTED');
    // The superseded / changes-requested report cannot be accepted by id.
    expect((await accept(ctx.accessToken, ctx.workOrderId, { submissionId: subs[0]!.id })).status).toBe(409);

    const third = await report('Certificate attached on site');
    const accepted = await accept(ctx.accessToken, ctx.workOrderId, { submissionId: third.body.id });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(accepted.body.workOrder.status).toBe('COMPLETED');
    const finalSubs = await testPrisma.workOrderSubmission.findMany({ where: { workOrderId: ctx.workOrderId }, orderBy: { createdAt: 'asc' } });
    // A new report supersedes the one on which changes were requested.
    expect(finalSubs.map((s) => s.status)).toEqual(['SUPERSEDED', 'SUPERSEDED', 'ACCEPTED']);

    // Commitment outstanding and no invoices yet: staff are told invoices are awaited.
    expect((await commitmentFor(ctx.workOrderId))?.status).toBe('OPEN');
    const awaiting = await testPrisma.notification.findMany({ where: { organisationId: ctx.organisationId, title: { contains: 'Awaiting invoices' } } });
    expect(awaiting.length).toBeGreaterThan(0);
  });

  it('accepts from SCHEDULED, and staff evidence is listed and downloadable', async () => {
    const owner = await registerTestUser(app);
    const { workOrderId } = await nonFinancialWorkOrder(owner.accessToken);
    await status(owner.accessToken, workOrderId, { status: 'READY' });
    await status(owner.accessToken, workOrderId, { status: 'SCHEDULED', scheduledAt: new Date(Date.now() + 86_400_000).toISOString() });

    const evidence = await uploadEvidence(owner.accessToken, workOrderId, 'COMPLETION_PHOTO', Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64)]));
    // A JPEG body declared as application/pdf is refused by magic bytes.
    expect(evidence.status).toBe(422);
    expect(evidence.body.error.code).toBe('EVIDENCE_FILE_INVALID');

    const good = await uploadEvidence(owner.accessToken, workOrderId, 'COMPLETION_REPORT');
    expect(good.status, JSON.stringify(good.body)).toBe(201);
    const progress = await request(app)
      .post(`/api/v1/work-orders/${workOrderId}/progress-updates`)
      .set(authHeader(owner.accessToken))
      .send({ notes: 'Parts ordered', attachmentIds: [good.body.id] });
    expect(progress.status, JSON.stringify(progress.body)).toBe(201);
    const download = await request(app).get(`/api/v1/work-orders/${workOrderId}/attachments/${good.body.id}/download`).set(authHeader(owner.accessToken));
    expect(download.status).toBe(200);
    expect(download.body.url).toContain('s3.example.com');

    const accepted = await accept(owner.accessToken, workOrderId);
    expect(accepted.status).toBe(200);
    const view = await completion(owner.accessToken, workOrderId);
    expect(view.body.attachments.map((a: { id: string }) => a.id)).toEqual([good.body.id]);
    expect(view.body.submissions.map((s: { kind: string }) => s.kind)).toEqual(['PROGRESS_UPDATE']);
  });

  it('tells the reporter in plain language, collects one feedback when the policy asks, and never exposes contractor or financial data', async () => {
    const owner = await registerTestUser(app);
    const { workOrderId, maintenanceRequestId, residentToken, propertyId } = await nonFinancialWorkOrder(owner.accessToken, (propertyId) =>
      roleToken(app, owner.accessToken, owner.organisationId, propertyId, 'RESIDENT'),
    );
    const resident = residentToken!;
    const contractor = await request(app)
      .post('/api/v1/contractors')
      .set(authHeader(owner.accessToken))
      .send({ name: 'Acme HVAC', email: 'ops@acmehvac.example', tradeTypes: ['HVAC'] });
    expect((await request(app).patch(`/api/v1/work-orders/${workOrderId}/contractor`).set(authHeader(owner.accessToken)).send({ contractorId: contractor.body.id })).status).toBe(200);

    // Feedback before completion is refused.
    const policy = await request(app)
      .put('/api/v1/completion-policies/organisation')
      .set(authHeader(owner.accessToken))
      .send({ notifyReporterOnAcceptance: true, requestReporterFeedback: true, requirements: [] });
    expect(policy.status, JSON.stringify(policy.body)).toBe(200);
    const tooEarly = await request(app)
      .post(`/api/v1/maintenance-requests/${maintenanceRequestId}/completion-feedback`)
      .set(authHeader(resident))
      .send({ rating: 4 });
    expect(tooEarly.status).toBe(409);

    expect((await status(owner.accessToken, workOrderId, { status: 'READY' })).status).toBe(200);
    // A contractor is assigned, so the work order is formally issued first.
    const issued = await issue(app, owner.accessToken, workOrderId);
    expect(issued.status, JSON.stringify(issued.body)).toBe(200);
    // The resident has no work-order capability at all.
    expect((await completion(resident, workOrderId)).status).toBe(403);
    const acceptedRes = await accept(owner.accessToken, workOrderId);
    expect(acceptedRes.status, JSON.stringify(acceptedRes.body)).toBe(200);

    const notifications = await request(app).get('/api/v1/notifications').set(authHeader(resident));
    expect(notifications.status).toBe(200);
    const items = notifications.body.items as Array<{ title: string; body: string | null }>;
    const done = items.find((n) => n.title.includes('completed'));
    expect(done?.title).toBe("Your request 'Bedroom AC leaking': completed");
    expect(JSON.stringify(items)).not.toMatch(/Acme/);

    const view = await request(app).get(`/api/v1/maintenance-requests/${maintenanceRequestId}`).set(authHeader(resident));
    expect(view.status).toBe(200);
    expect(view.body.residentWorkOrderStatus).toBeTruthy();
    expect(view.body.workOrderCompletedAt).toBeTruthy();
    expect(view.body.completionFeedbackRequested).toBe(true);
    expect(view.body.completionFeedback).toBeNull();
    const serialized = JSON.stringify(view.body);
    expect(serialized).not.toMatch(/Acme|acmehvac|estimatedCost|contractor/i);

    const feedback = await request(app)
      .post(`/api/v1/maintenance-requests/${maintenanceRequestId}/completion-feedback`)
      .set(authHeader(resident))
      .send({ rating: 5, comment: 'Quick and tidy.' });
    expect(feedback.status, JSON.stringify(feedback.body)).toBe(201);
    expect(feedback.body.rating).toBe(5);
    const again = await request(app)
      .post(`/api/v1/maintenance-requests/${maintenanceRequestId}/completion-feedback`)
      .set(authHeader(resident))
      .send({ rating: 1 });
    expect(again.status).toBe(409);
    const viewAfter = await request(app).get(`/api/v1/maintenance-requests/${maintenanceRequestId}`).set(authHeader(resident));
    expect(viewAfter.body.completionFeedback).toMatchObject({ rating: 5, comment: 'Quick and tidy.' });
    expect(viewAfter.body.completionFeedbackRequested).toBe(false);

    // Only the reporter may give feedback (another resident: 404).
    const other = await roleToken(app, owner.accessToken, owner.organisationId, propertyId, 'RESIDENT');
    expect((await request(app).post(`/api/v1/maintenance-requests/${maintenanceRequestId}/completion-feedback`).set(authHeader(other)).send({ rating: 3 })).status).toBe(404);
    expect(await testPrisma.activityEvent.count({ where: { eventType: 'MAINTENANCE_COMPLETION_FEEDBACK_RECEIVED' } })).toBe(1);
  });

  it('does not notify the reporter when the policy turns it off, and refuses feedback when not requested', async () => {
    const owner = await registerTestUser(app);
    const { workOrderId, maintenanceRequestId, residentToken } = await nonFinancialWorkOrder(owner.accessToken, (propertyId) =>
      roleToken(app, owner.accessToken, owner.organisationId, propertyId, 'RESIDENT'),
    );
    await request(app)
      .put('/api/v1/completion-policies/organisation')
      .set(authHeader(owner.accessToken))
      .send({ notifyReporterOnAcceptance: false, requirements: [] });
    await status(owner.accessToken, workOrderId, { status: 'READY' });
    await status(owner.accessToken, workOrderId, { status: 'SCHEDULED', scheduledAt: new Date(Date.now() + 86_400_000).toISOString() });
    expect((await accept(owner.accessToken, workOrderId)).status).toBe(200);
    const notifications = await testPrisma.notification.findMany({ where: { title: { endsWith: ': completed' } } });
    expect(notifications, JSON.stringify(notifications)).toHaveLength(0);
    const feedback = await request(app)
      .post(`/api/v1/maintenance-requests/${maintenanceRequestId}/completion-feedback`)
      .set(authHeader(residentToken!))
      .send({ rating: 4 });
    expect(feedback.status).toBe(409);
  });
});
