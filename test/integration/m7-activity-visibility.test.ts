import request from 'supertest';
import type { ActivityEventType } from '@prisma/client';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * M7 B1 — design §18.4 (defect D5): the activity feed hides event types the
 * caller is not entitled to on the event's property. Events are seeded
 * directly so every persona is checked against the same fixed set.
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
import { createActiveScheme, registerAuOrg, roleToken } from '../helpers/m7-fixtures.js';
import { ACTIVITY_EVENT_VISIBILITY } from '../../src/modules/activity/activity-visibility.js';

const app = createApp();

const SEEDED: ActivityEventType[] = [
  'PROPERTY_CREATED',
  'WORK_ORDER_CREATED',
  'WORK_ORDER_PROGRESS_RECORDED',
  'WORK_ORDER_CANCELLED',
  'WORK_ORDER_INVOICE_APPROVED',
  'PURCHASE_COMMITMENT_CREATED',
  'SUPPLIER_INVOICE_APPROVED',
  'GST_REGISTRATION_DECLARED',
  'MAINTENANCE_COMPLETION_FEEDBACK_RECEIVED',
];

describe('M7 B1 — activity visibility filter', () => {
  beforeEach(async () => {
    await resetDb();
    vi.clearAllMocks();
  });

  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('maps the M7 event types to their required capabilities', () => {
    expect(ACTIVITY_EVENT_VISIBILITY.WORK_ORDER_CANCELLED).toEqual(['work_orders.manage', 'financials.view']);
    expect(ACTIVITY_EVENT_VISIBILITY.WORK_ORDER_INVOICE_APPROVED).toEqual(['work_orders.view', 'financials.view']);
    expect(ACTIVITY_EVENT_VISIBILITY.PURCHASE_COMMITMENT_CREATED).toEqual(['financials.view']);
    expect(ACTIVITY_EVENT_VISIBILITY.WORK_ORDER_PROGRESS_RECORDED).toEqual(['work_orders.manage']);
    expect(ACTIVITY_EVENT_VISIBILITY.WORK_ORDER_CREATED).toEqual(['work_orders.view']);
    expect(ACTIVITY_EVENT_VISIBILITY.MAINTENANCE_COMPLETION_FEEDBACK_RECEIVED).toEqual(['maintenance.manage']);
    expect(ACTIVITY_EVENT_VISIBILITY.PROPERTY_CREATED).toBeUndefined();
  });

  it('shows each persona only the event types it may see on the property', async () => {
    const session = await registerAuOrg(app);
    const scheme = await createActiveScheme(app, session.accessToken);
    const propertyId = scheme.property.id;
    await testPrisma.activityEvent.deleteMany({ where: { propertyId } });
    await testPrisma.activityEvent.createMany({
      data: SEEDED.map((eventType) => ({ organisationId: session.organisationId, propertyId, eventType, title: `seed ${eventType}` })),
    });

    const persona = (role: string) => roleToken(app, session.accessToken, session.organisationId, propertyId, role);
    const tokens = {
      orgOwner: session.accessToken,
      pm: await persona('PROPERTY_MANAGER'),
      fm: await persona('FACILITY_MANAGER'),
      committee: await persona('COMMITTEE_MEMBER'),
      lotOwner: await persona('OWNER'),
    };
    // Membership creation may itself record activity; compare only the seeded set.
    const seen = async (token: string) => {
      const res = await request(app).get(`/api/v1/properties/${propertyId}/activity`).query({ pageSize: 100 }).set(authHeader(token));
      expect(res.status).toBe(200);
      const types = (res.body.items as Array<{ eventType: ActivityEventType; title: string }>).filter((e) => e.title.startsWith('seed ')).map((e) => e.eventType);
      expect(res.body.total).toBeGreaterThanOrEqual(types.length);
      return types.sort();
    };
    const expected = (types: ActivityEventType[]) => [...types].sort();

    expect(await seen(tokens.orgOwner)).toEqual(expected(SEEDED));
    expect(await seen(tokens.pm)).toEqual(expected(SEEDED));
    expect(await seen(tokens.fm)).toEqual(
      expected(['PROPERTY_CREATED', 'WORK_ORDER_CREATED', 'WORK_ORDER_PROGRESS_RECORDED', 'MAINTENANCE_COMPLETION_FEEDBACK_RECEIVED']),
    );
    expect(await seen(tokens.committee)).toEqual(expected(['PROPERTY_CREATED', 'WORK_ORDER_CREATED']));
    expect(await seen(tokens.lotOwner)).toEqual(
      expected(['PROPERTY_CREATED', 'PURCHASE_COMMITMENT_CREATED', 'SUPPLIER_INVOICE_APPROVED', 'GST_REGISTRATION_DECLARED']),
    );
  });
});
