import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * M7 B2 — design §6: completion requirements configurable by organisation
 * and property (a property policy replaces the organisation's), with a
 * category-specific row winning over a general one; acceptance refuses
 * with the exact missing list; exceptions need authority, a reason and the
 * requirement's ALLOWED_WITH_AUTHORITY policy; rejected evidence does not
 * count; requirements referenced by an exception are retired, never deleted.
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

const app = createApp();
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
const PDF = Buffer.from('%PDF-1.4\n% certificate\n%%EOF\n');

let token: string;
let organisationId: string;

async function scheduledWorkOrder(category = 'HVAC') {
  const t = authHeader(token);
  const property = await request(app)
    .post('/api/v1/properties')
    .set(t)
    .send({ name: 'Marina Heights', code: `MARINA-${Math.random().toString(36).slice(2, 8)}`, addressLine1: '1 Marina Blvd', city: 'Dubai', country: 'UAE', propertyType: 'MIXED_USE' });
  const propertyId = property.body.id as string;
  const mr = await request(app)
    .post('/api/v1/maintenance-requests')
    .set(t)
    .send({ propertyId, title: 'AC leaking', description: 'The AC is leaking water.', category, priority: 'HIGH' });
  const wo = await request(app)
    .post('/api/v1/work-orders')
    .set(t)
    .send({ maintenanceRequestId: mr.body.id, title: 'Repair AC', description: 'Replace the drain pan.', priority: 'HIGH' });
  const id = wo.body.id as string;
  expect((await request(app).patch(`/api/v1/work-orders/${id}/status`).set(t).send({ status: 'READY' })).status).toBe(200);
  expect(
    (await request(app).patch(`/api/v1/work-orders/${id}/status`).set(t).send({ status: 'SCHEDULED', scheduledAt: new Date(Date.now() + 86_400_000).toISOString() }))
      .status,
  ).toBe(200);
  return { propertyId, workOrderId: id };
}

async function upload(workOrderId: string, kind: string, bytes: Buffer, contentType: string) {
  const presign = await request(app)
    .post(`/api/v1/work-orders/${workOrderId}/attachments/presign`)
    .set(authHeader(token))
    .send({ kind, fileName: 'file', contentType, fileSize: bytes.length });
  expect(presign.status, JSON.stringify(presign.body)).toBe(200);
  storage.objects.set(presign.body.storageKey, bytes);
  const res = await request(app)
    .post(`/api/v1/work-orders/${workOrderId}/attachments`)
    .set(authHeader(token))
    .send({ kind, storageKey: presign.body.storageKey, fileName: 'file', contentType, fileSize: bytes.length });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}

const putOrgPolicy = (body: Record<string, unknown>) => request(app).put('/api/v1/completion-policies/organisation').set(authHeader(token)).send(body);
const putPropertyPolicy = (propertyId: string, body: Record<string, unknown>) =>
  request(app).put(`/api/v1/completion-policies/properties/${propertyId}`).set(authHeader(token)).send(body);
const completion = (id: string) => request(app).get(`/api/v1/work-orders/${id}/completion`).set(authHeader(token));
const accept = (id: string) => request(app).post(`/api/v1/work-orders/${id}/completion/accept`).set(authHeader(token)).send({});
const grant = (id: string, requirementId: string, reason = 'Certificate posted by the installer; copy to follow.') =>
  request(app).post(`/api/v1/work-orders/${id}/completion/requirement-exceptions`).set(authHeader(token)).send({ requirementId, reason });

describe('M7 B2 — completion requirements', () => {
  beforeEach(async () => {
    await resetDb();
    storage.objects.clear();
    const session = await registerTestUser(app);
    token = session.accessToken;
    organisationId = session.organisationId;
  });

  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('applies the organisation policy, lets a category-specific row win, and refuses acceptance with the missing list', async () => {
    const org = await putOrgPolicy({
      requirements: [
        { kind: 'COMPLETION_PHOTO', minimumCount: 1 },
        { category: 'HVAC', kind: 'COMPLETION_PHOTO', minimumCount: 2 },
        { category: 'ELECTRICAL', kind: 'COMPLIANCE_CERTIFICATE' },
        { kind: 'WARRANTY', mandatory: false },
      ],
    });
    expect(org.status, JSON.stringify(org.body)).toBe(200);
    expect(org.body.configured).toBe(true);
    expect(org.body.requirements).toHaveLength(4);
    // A duplicate (category, kind) is a validation error.
    expect((await putOrgPolicy({ requirements: [{ kind: 'WARRANTY' }, { kind: 'WARRANTY' }] })).status).toBe(422);

    const { workOrderId } = await scheduledWorkOrder('HVAC');
    const view = await completion(workOrderId);
    expect(view.body.requirements.policySource).toBe('ORGANISATION');
    expect(view.body.requirements.category).toBe('HVAC');
    const items = view.body.requirements.items as Array<{ kind: string; minimumCount: number; mandatory: boolean; state: string; category: string | null }>;
    // HVAC photo row (min 2) replaced the general one; the ELECTRICAL row does not apply.
    expect(items.map((i) => [i.kind, i.category, i.minimumCount]).sort()).toEqual([
      ['COMPLETION_PHOTO', 'HVAC', 2],
      ['WARRANTY', null, 1],
    ]);

    await upload(workOrderId, 'COMPLETION_PHOTO', PNG, 'image/png');
    const refused = await accept(workOrderId);
    expect(refused.status).toBe(422);
    expect(refused.body.error.code).toBe('COMPLETION_REQUIREMENTS_UNSATISFIED');
    expect(refused.body.error.details.missing).toEqual([
      expect.objectContaining({ kind: 'COMPLETION_PHOTO', minimumCount: 2, satisfiedCount: 1, exceptionAllowed: false }),
    ]);
    // The actor gets an in-app note listing what is missing.
    expect(await testPrisma.notification.count({ where: { organisationId, title: { startsWith: 'Completion not accepted — missing evidence' } } })).toBe(1);
    expect((await testPrisma.workOrder.findUniqueOrThrow({ where: { id: workOrderId } })).status).toBe('SCHEDULED');

    await upload(workOrderId, 'COMPLETION_PHOTO', PNG, 'image/png');
    const accepted = await accept(workOrderId);
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    const snapshot = (await testPrisma.workOrderCompletionAcceptance.findUniqueOrThrow({ where: { workOrderId } })).requirementsSnapshot as Array<{ kind: string }>;
    expect(JSON.stringify(snapshot)).toContain('COMPLETION_PHOTO');
  });

  it('a property policy replaces the organisation policy; deleting it falls back', async () => {
    await putOrgPolicy({ requirements: [{ kind: 'COMPLETION_PHOTO', minimumCount: 3 }] });
    const { workOrderId, propertyId } = await scheduledWorkOrder();
    const prop = await putPropertyPolicy(propertyId, { requirements: [{ kind: 'COMPLETION_REPORT' }] });
    expect(prop.status, JSON.stringify(prop.body)).toBe(200);
    const got = await request(app).get(`/api/v1/completion-policies/properties/${propertyId}`).set(authHeader(token));
    expect(got.status).toBe(200);
    expect(got.body.effective.source).toBe('PROPERTY');
    expect(got.body.propertyPolicy.requirements.map((r: { kind: string }) => r.kind)).toEqual(['COMPLETION_REPORT']);

    const view = await completion(workOrderId);
    expect(view.body.requirements.policySource).toBe('PROPERTY');
    expect(view.body.requirements.items.map((i: { kind: string }) => i.kind)).toEqual(['COMPLETION_REPORT']);

    expect((await request(app).delete(`/api/v1/completion-policies/properties/${propertyId}`).set(authHeader(token))).status).toBe(204);
    expect((await completion(workOrderId)).body.requirements.policySource).toBe('ORGANISATION');
    expect((await request(app).delete(`/api/v1/completion-policies/properties/${propertyId}`).set(authHeader(token))).status).toBe(404);
  });

  it('rejected evidence no longer counts', async () => {
    await putOrgPolicy({ requirements: [{ kind: 'COMPLIANCE_CERTIFICATE' }] });
    const { workOrderId } = await scheduledWorkOrder();
    const certificate = await upload(workOrderId, 'COMPLIANCE_CERTIFICATE', PDF, 'application/pdf');
    expect((await completion(workOrderId)).body.requirements.allMandatorySatisfied).toBe(true);
    const reject = await request(app)
      .post(`/api/v1/work-orders/${workOrderId}/attachments/${certificate}/reject`)
      .set(authHeader(token))
      .send({ reason: 'Wrong building on the certificate' });
    expect(reject.status, JSON.stringify(reject.body)).toBe(200);
    // Write-once.
    expect((await request(app).post(`/api/v1/work-orders/${workOrderId}/attachments/${certificate}/reject`).set(authHeader(token)).send({ reason: 'again' })).status).toBe(409);
    const view = await completion(workOrderId);
    expect(view.body.requirements.allMandatorySatisfied).toBe(false);
    expect(view.body.requirements.items[0].state).toBe('MISSING');
    expect((await accept(workOrderId)).body.error.code).toBe('COMPLETION_REQUIREMENTS_UNSATISFIED');
  });

  it('grants an exception only where the requirement permits it, then retires a referenced requirement instead of deleting it', async () => {
    const { workOrderId, propertyId } = await scheduledWorkOrder();
    await putPropertyPolicy(propertyId, {
      requirements: [
        { kind: 'COMPLIANCE_CERTIFICATE', exceptionPolicy: 'ALLOWED_WITH_AUTHORITY' },
        { kind: 'COMPLETION_PHOTO' },
      ],
    });
    const items = (await completion(workOrderId)).body.requirements.items as Array<{ requirementId: string; kind: string }>;
    const certificate = items.find((i) => i.kind === 'COMPLIANCE_CERTIFICATE')!.requirementId;
    const photo = items.find((i) => i.kind === 'COMPLETION_PHOTO')!.requirementId;

    const notPermitted = await grant(workOrderId, photo);
    expect(notPermitted.status).toBe(409);
    expect(notPermitted.body.error.code).toBe('REQUIREMENT_EXCEPTION_NOT_PERMITTED');
    expect((await grant(workOrderId, certificate, 'short')).status).toBe(422);
    expect((await grant(workOrderId, 'not-a-requirement')).status).toBe(404);

    const granted = await grant(workOrderId, certificate);
    expect(granted.status, JSON.stringify(granted.body)).toBe(201);
    expect((await grant(workOrderId, certificate)).status).toBe(409);
    const view = await completion(workOrderId);
    expect(view.body.requirements.items.find((i: { kind: string }) => i.kind === 'COMPLIANCE_CERTIFICATE').state).toBe('EXCEPTED');
    expect(await testPrisma.activityEvent.count({ where: { entityId: workOrderId, eventType: 'WORK_ORDER_REQUIREMENT_EXCEPTION_GRANTED' } })).toBe(1);

    // Removing the referenced requirement retires it (kept for the audit trail).
    const replaced = await putPropertyPolicy(propertyId, { requirements: [{ kind: 'COMPLETION_PHOTO' }] });
    expect(replaced.status, JSON.stringify(replaced.body)).toBe(200);
    expect(replaced.body.requirements.map((r: { kind: string }) => r.kind)).toEqual(['COMPLETION_PHOTO']);
    const retired = await testPrisma.maintenanceCompletionRequirement.findUniqueOrThrow({ where: { id: certificate } });
    expect(retired).toMatchObject({ mandatory: false, minimumCount: 0 });
    expect((await completion(workOrderId)).body.requirements.items.map((i: { kind: string }) => i.kind)).toEqual(['COMPLETION_PHOTO']);
    // A policy whose requirements are referenced cannot be deleted.
    const del = await request(app).delete(`/api/v1/completion-policies/properties/${propertyId}`).set(authHeader(token));
    expect(del.status).toBe(409);
    // Reviving the (category, kind) reuses the same row.
    const revived = await putPropertyPolicy(propertyId, { requirements: [{ kind: 'COMPLETION_PHOTO' }, { kind: 'COMPLIANCE_CERTIFICATE' }] });
    expect(revived.body.requirements.find((r: { kind: string }) => r.kind === 'COMPLIANCE_CERTIFICATE').id).toBe(certificate);

    await upload(workOrderId, 'COMPLETION_PHOTO', PNG, 'image/png');
    expect((await accept(workOrderId)).status).toBe(200);
  });

  it('completion policies are organisation owner/admin only', async () => {
    const { propertyId } = await scheduledWorkOrder();
    const { roleToken } = await import('../helpers/m7-fixtures.js');
    const pm = await roleToken(app, token, organisationId, propertyId, 'PROPERTY_MANAGER');
    expect((await request(app).get('/api/v1/completion-policies/organisation').set(authHeader(pm))).status).toBe(403);
    expect((await request(app).put(`/api/v1/completion-policies/properties/${propertyId}`).set(authHeader(pm)).send({ requirements: [] })).status).toBe(403);
    const other = await registerTestUser(app);
    expect((await request(app).get(`/api/v1/completion-policies/properties/${propertyId}`).set(authHeader(other.accessToken))).status).toBe(404);
    const empty = await request(app).get('/api/v1/completion-policies/organisation').set(authHeader(token));
    expect(empty.status).toBe(200);
    expect(empty.body).toMatchObject({ configured: false, requirements: [] });
  });
});
