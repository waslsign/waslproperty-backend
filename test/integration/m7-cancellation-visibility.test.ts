import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * M7 B1 — design §18.3 (M6 follow-up): the cancellation assessment needs
 * work_orders.manage + financials.view; operational notes (cancellation
 * reason, acknowledgement method) are stripped for callers without
 * work_orders.manage; the WORK_ORDER_CANCELLED activity carries no amounts
 * and is visible only to work_orders.manage + financials.view (§18.4).
 */

vi.mock('../../src/lib/s3.js', () => ({
  putObjectBytes: vi.fn().mockResolvedValue(undefined),
  deleteObjectBestEffort: vi.fn().mockResolvedValue(true),
  presignGet: vi.fn(async (key: string) => `https://s3.example.com/${key}?download=1`),
  presignPut: vi.fn(async (key: string) => `https://s3.example.com/${key}?upload=1`),
}));

import { createApp } from '../../src/app.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import { authHeader } from '../helpers/auth.js';
import { cancel, issue, roleToken, standardSetup } from '../helpers/m7-fixtures.js';

const app = createApp();

describe('M7 B1 — cancellation visibility', () => {
  beforeEach(async () => {
    await resetDb();
    vi.clearAllMocks();
  });

  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('limits the assessment, operational notes and the cancellation activity to the right roles', async () => {
    const ctx = await standardSetup(app);
    expect((await issue(app, ctx.accessToken, ctx.workOrderId)).status).toBe(200);
    const res = await cancel(app, ctx.accessToken, ctx.workOrderId, {
      reason: 'Owner dispute with contractor',
      obligationAssessment: {
        workPerformedAmount: '1234.00',
        cancellationChargesAmount: '0',
        materialsAmount: '0',
        otherObligationsAmount: '0',
      },
    });
    expect(res.status).toBe(200);

    const persona = async (role: string) => roleToken(app, ctx.accessToken, ctx.organisationId, ctx.property.id, role);
    const pm = await persona('PROPERTY_MANAGER');
    const fm = await persona('FACILITY_MANAGER');
    const committee = await persona('COMMITTEE_MEMBER');
    const lotOwner = await persona('OWNER');

    const assessment = (token: string) => request(app).get(`/api/v1/work-orders/${ctx.workOrderId}/cancellation-assessment`).set(authHeader(token));
    expect((await assessment(ctx.accessToken)).status).toBe(200);
    expect((await assessment(pm)).status).toBe(200);
    for (const token of [fm, committee, lotOwner]) expect((await assessment(token)).status).toBe(403);

    const detail = (token: string) => request(app).get(`/api/v1/work-orders/${ctx.workOrderId}`).set(authHeader(token));
    for (const token of [ctx.accessToken, pm, fm]) {
      expect((await detail(token)).body.cancellationReason).toBe('Owner dispute with contractor');
    }
    const committeeView = await detail(committee);
    expect(committeeView.status).toBe(200);
    expect(committeeView.body).toMatchObject({ status: 'CANCELLED', cancellationReason: null, acknowledgedMethod: null });
    const committeeList = await request(app).get('/api/v1/work-orders').set(authHeader(committee));
    expect(JSON.stringify(committeeList.body)).not.toContain('Owner dispute');

    const activity = await testPrisma.activityEvent.findFirstOrThrow({ where: { eventType: 'WORK_ORDER_CANCELLED', entityId: ctx.workOrderId } });
    expect(`${activity.title} ${activity.description ?? ''}`).not.toMatch(/1234|6766|8000/);
    expect(activity.description).toContain('amount retained for invoice matching');

    const feed = async (token: string) =>
      ((await request(app).get(`/api/v1/properties/${ctx.property.id}/activity`).query({ pageSize: 100 }).set(authHeader(token))).body.items as Array<{ eventType: string }>).map(
        (e) => e.eventType,
      );
    expect(await feed(pm)).toContain('WORK_ORDER_CANCELLED');
    for (const token of [fm, committee, lotOwner]) expect(await feed(token)).not.toContain('WORK_ORDER_CANCELLED');
  });
});
