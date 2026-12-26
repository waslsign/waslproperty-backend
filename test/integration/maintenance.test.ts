import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import {
  authHeader,
  createPlainUser,
  registerTestUser,
  residentAccessToken,
} from '../helpers/auth.js';

const app = createApp();

const validProperty = {
  name: 'Wasl Heights',
  code: 'WASL-HTS',
  addressLine1: '1 Wasl Blvd',
  city: 'Dubai',
  country: 'UAE',
  propertyType: 'MIXED_USE',
};

const validSpace = {
  name: 'Office 1204',
  code: '1204',
  spaceType: 'OFFICE',
};

const validRequestPayload = {
  title: 'Bedroom AC leaking',
  description: 'The bedroom AC is leaking water and has stopped cooling.',
  category: 'HVAC',
  priority: 'HIGH',
};

async function setupPropertyAndSpace(accessToken: string) {
  const propertyRes = await request(app)
    .post('/api/v1/properties')
    .set(authHeader(accessToken))
    .send(validProperty);
  const spaceRes = await request(app)
    .post(`/api/v1/properties/${propertyRes.body.id}/spaces`)
    .set(authHeader(accessToken))
    .send(validSpace);
  return { propertyId: propertyRes.body.id as string, spaceId: spaceRes.body.id as string };
}

/** Creates a resident (plain user + Add Person link) tied to a space and
 * returns a ready-to-use access token for them. */
async function setupResidentOnSpace(
  ownerToken: string,
  organisationId: string,
  propertyId: string,
  spaceId: string | undefined,
  role: 'TENANT' | 'OWNER' | 'RESIDENT' = 'TENANT',
) {
  const resident = await createPlainUser();
  const addRes = await request(app)
    .post(`/api/v1/properties/${propertyId}/memberships`)
    .set(authHeader(ownerToken))
    .send({
      email: resident.email,
      firstName: 'Resi',
      lastName: 'Dent',
      role,
      spaceId,
    });

  const contactId = addRes.body.contactId as string;
  const accessToken = residentAccessToken(resident.userId, organisationId, contactId);
  return { userId: resident.userId, accessToken };
}

describe('maintenance requests', () => {
  beforeEach(async () => {
    await resetDb();
  });

  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('requires authentication', async () => {
    const res = await request(app).get('/api/v1/maintenance-requests');
    expect(res.status).toBe(401);
  });

  it('lets an active resident create a request for their own space, reporter taken from the token', async () => {
    const { accessToken: ownerToken, organisationId } = await registerTestUser(app);
    const { propertyId, spaceId } = await setupPropertyAndSpace(ownerToken);
    const resident = await setupResidentOnSpace(ownerToken, organisationId, propertyId, spaceId);

    const res = await request(app)
      .post('/api/v1/maintenance-requests')
      .set(authHeader(resident.accessToken))
      .send({ propertyId, spaceId, ...validRequestPayload });

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('NEW');
    expect(res.body.reportedBy.id).toBe(resident.userId);
    expect(res.body.title).toBe('Bedroom AC leaking');

    // Never trusts a client-supplied reporter.
    const tampered = await request(app)
      .post('/api/v1/maintenance-requests')
      .set(authHeader(resident.accessToken))
      .send({ propertyId, spaceId, ...validRequestPayload, reportedByUserId: 'someone-else' });
    expect(tampered.status).toBe(201);
    expect(tampered.body.reportedBy.id).toBe(resident.userId);
  });

  it('lets staff create a request for any property in their organisation', async () => {
    const { accessToken: ownerToken } = await registerTestUser(app);
    const { propertyId } = await setupPropertyAndSpace(ownerToken);

    const res = await request(app)
      .post('/api/v1/maintenance-requests')
      .set(authHeader(ownerToken))
      .send({ propertyId, ...validRequestPayload });

    expect(res.status).toBe(201);
    expect(res.body.space).toBeNull();
  });

  it('rejects a resident creating a request for a property they are not associated with', async () => {
    const { accessToken: ownerToken, organisationId } = await registerTestUser(app);
    const { propertyId: propertyAId, spaceId: spaceAId } = await setupPropertyAndSpace(ownerToken);

    // A second, unrelated property in the same org.
    const propertyBRes = await request(app)
      .post('/api/v1/properties')
      .set(authHeader(ownerToken))
      .send({ ...validProperty, code: 'OTHER-CODE' });

    const resident = await setupResidentOnSpace(ownerToken, organisationId, propertyAId, spaceAId);

    const res = await request(app)
      .post('/api/v1/maintenance-requests')
      .set(authHeader(resident.accessToken))
      .send({ propertyId: propertyBRes.body.id, ...validRequestPayload });

    expect(res.status).toBe(403);
  });

  it('rejects a space that does not belong to the given property, even for a resident of that property', async () => {
    const { accessToken: ownerToken, organisationId } = await registerTestUser(app);
    const { propertyId, spaceId } = await setupPropertyAndSpace(ownerToken);

    const otherPropertyRes = await request(app)
      .post('/api/v1/properties')
      .set(authHeader(ownerToken))
      .send({ ...validProperty, code: 'OTHER-CODE' });
    const otherSpaceRes = await request(app)
      .post(`/api/v1/properties/${otherPropertyRes.body.id}/spaces`)
      .set(authHeader(ownerToken))
      .send(validSpace);

    const resident = await setupResidentOnSpace(ownerToken, organisationId, propertyId, spaceId);

    const res = await request(app)
      .post('/api/v1/maintenance-requests')
      .set(authHeader(resident.accessToken))
      .send({ propertyId, spaceId: otherSpaceRes.body.id, ...validRequestPayload });

    expect(res.status).toBe(404);
  });

  it('rejects a resident reporting against a different unit in the same property', async () => {
    const { accessToken: ownerToken, organisationId } = await registerTestUser(app);
    const { propertyId, spaceId } = await setupPropertyAndSpace(ownerToken);
    const otherSpaceRes = await request(app)
      .post(`/api/v1/properties/${propertyId}/spaces`)
      .set(authHeader(ownerToken))
      .send({ name: 'Office 1205', code: '1205', spaceType: 'OFFICE' });

    const resident = await setupResidentOnSpace(ownerToken, organisationId, propertyId, spaceId);

    const res = await request(app)
      .post('/api/v1/maintenance-requests')
      .set(authHeader(resident.accessToken))
      .send({ propertyId, spaceId: otherSpaceRes.body.id, ...validRequestPayload });

    expect(res.status).toBe(403);
  });

  it('lets a manager list all requests for the organisation and a resident see only their own', async () => {
    const { accessToken: ownerToken, organisationId } = await registerTestUser(app);
    const { propertyId, spaceId } = await setupPropertyAndSpace(ownerToken);
    const residentA = await setupResidentOnSpace(ownerToken, organisationId, propertyId, spaceId);

    const secondSpaceRes = await request(app)
      .post(`/api/v1/properties/${propertyId}/spaces`)
      .set(authHeader(ownerToken))
      .send({ name: 'Office 1205', code: '1205', spaceType: 'OFFICE' });
    const residentB = await setupResidentOnSpace(
      ownerToken,
      organisationId,
      propertyId,
      secondSpaceRes.body.id,
    );

    await request(app)
      .post('/api/v1/maintenance-requests')
      .set(authHeader(residentA.accessToken))
      .send({ propertyId, spaceId, ...validRequestPayload });
    await request(app)
      .post('/api/v1/maintenance-requests')
      .set(authHeader(residentB.accessToken))
      .send({
        propertyId,
        spaceId: secondSpaceRes.body.id,
        ...validRequestPayload,
        title: 'Leaky tap',
      });

    const managerList = await request(app)
      .get('/api/v1/maintenance-requests')
      .set(authHeader(ownerToken));
    expect(managerList.body.total).toBe(2);

    const residentAList = await request(app)
      .get('/api/v1/maintenance-requests')
      .set(authHeader(residentA.accessToken));
    expect(residentAList.body.total).toBe(1);
    expect(residentAList.body.items[0].title).toBe('Bedroom AC leaking');

    // A resident cannot see anyone else's requests even by passing filters.
    const residentASnooping = await request(app)
      .get(`/api/v1/maintenance-requests?propertyId=${propertyId}`)
      .set(authHeader(residentA.accessToken));
    expect(residentASnooping.body.total).toBe(1);
  });

  it('filters by a comma-separated list of statuses (used by dashboard deep-links)', async () => {
    const { accessToken } = await registerTestUser(app);
    const { propertyId, spaceId } = await setupPropertyAndSpace(accessToken);
    const newReq = await request(app)
      .post('/api/v1/maintenance-requests')
      .set(authHeader(accessToken))
      .send({ ...validRequestPayload, propertyId, spaceId });
    const closedReq = await request(app)
      .post('/api/v1/maintenance-requests')
      .set(authHeader(accessToken))
      .send({ ...validRequestPayload, propertyId, spaceId });
    await request(app)
      .patch(`/api/v1/maintenance-requests/${closedReq.body.id}/status`)
      .set(authHeader(accessToken))
      .send({ status: 'CANCELLED' });

    const singleStatus = await request(app)
      .get('/api/v1/maintenance-requests?status=NEW')
      .set(authHeader(accessToken));
    expect(singleStatus.status).toBe(200);
    expect(singleStatus.body.items.map((r: { id: string }) => r.id)).toEqual([newReq.body.id]);

    const multiStatus = await request(app)
      .get('/api/v1/maintenance-requests?status=NEW,CANCELLED')
      .set(authHeader(accessToken));
    expect(multiStatus.status).toBe(200);
    expect(multiStatus.body.items.map((r: { id: string }) => r.id).sort()).toEqual(
      [newReq.body.id, closedReq.body.id].sort(),
    );
  });

  it('is organisation-isolated for both list and detail', async () => {
    const orgA = await registerTestUser(app);
    const orgB = await registerTestUser(app);
    const { propertyId, spaceId } = await setupPropertyAndSpace(orgA.accessToken);

    const createRes = await request(app)
      .post('/api/v1/maintenance-requests')
      .set(authHeader(orgA.accessToken))
      .send({ propertyId, spaceId, ...validRequestPayload });

    const listRes = await request(app)
      .get('/api/v1/maintenance-requests')
      .set(authHeader(orgB.accessToken));
    expect(listRes.body.total).toBe(0);

    const detailRes = await request(app)
      .get(`/api/v1/maintenance-requests/${createRes.body.id}`)
      .set(authHeader(orgB.accessToken));
    expect(detailRes.status).toBe(404);
  });

  it('lets the reporting resident view their own request but not another resident’s', async () => {
    const { accessToken: ownerToken, organisationId } = await registerTestUser(app);
    const { propertyId, spaceId } = await setupPropertyAndSpace(ownerToken);
    const residentA = await setupResidentOnSpace(ownerToken, organisationId, propertyId, spaceId);
    const secondSpaceRes = await request(app)
      .post(`/api/v1/properties/${propertyId}/spaces`)
      .set(authHeader(ownerToken))
      .send({ name: 'Office 1205', code: '1205', spaceType: 'OFFICE' });
    const residentB = await setupResidentOnSpace(
      ownerToken,
      organisationId,
      propertyId,
      secondSpaceRes.body.id,
    );

    const createRes = await request(app)
      .post('/api/v1/maintenance-requests')
      .set(authHeader(residentA.accessToken))
      .send({ propertyId, spaceId, ...validRequestPayload });

    const ownView = await request(app)
      .get(`/api/v1/maintenance-requests/${createRes.body.id}`)
      .set(authHeader(residentA.accessToken));
    expect(ownView.status).toBe(200);

    const otherView = await request(app)
      .get(`/api/v1/maintenance-requests/${createRes.body.id}`)
      .set(authHeader(residentB.accessToken));
    expect(otherView.status).toBe(404);
  });

  describe('status transitions', () => {
    it('allows the documented forward path and rejects invalid jumps', async () => {
      const { accessToken: ownerToken } = await registerTestUser(app);
      const { propertyId, spaceId } = await setupPropertyAndSpace(ownerToken);
      const createRes = await request(app)
        .post('/api/v1/maintenance-requests')
        .set(authHeader(ownerToken))
        .send({ propertyId, spaceId, ...validRequestPayload });
      const id = createRes.body.id as string;

      const invalidJump = await request(app)
        .patch(`/api/v1/maintenance-requests/${id}/status`)
        .set(authHeader(ownerToken))
        .send({ status: 'RESOLVED' });
      expect(invalidJump.status).toBe(409);

      const toUnderReview = await request(app)
        .patch(`/api/v1/maintenance-requests/${id}/status`)
        .set(authHeader(ownerToken))
        .send({ status: 'UNDER_REVIEW' });
      expect(toUnderReview.status).toBe(200);
      expect(toUnderReview.body.status).toBe('UNDER_REVIEW');

      const toInProgress = await request(app)
        .patch(`/api/v1/maintenance-requests/${id}/status`)
        .set(authHeader(ownerToken))
        .send({ status: 'IN_PROGRESS' });
      expect(toInProgress.status).toBe(200);

      const toResolved = await request(app)
        .patch(`/api/v1/maintenance-requests/${id}/status`)
        .set(authHeader(ownerToken))
        .send({ status: 'RESOLVED' });
      expect(toResolved.status).toBe(200);
      expect(toResolved.body.resolvedAt).not.toBeNull();

      const toClosed = await request(app)
        .patch(`/api/v1/maintenance-requests/${id}/status`)
        .set(authHeader(ownerToken))
        .send({ status: 'CLOSED' });
      expect(toClosed.status).toBe(200);
      expect(toClosed.body.closedAt).not.toBeNull();

      // Terminal — no further transitions.
      const afterClosed = await request(app)
        .patch(`/api/v1/maintenance-requests/${id}/status`)
        .set(authHeader(ownerToken))
        .send({ status: 'CANCELLED' });
      expect(afterClosed.status).toBe(409);
    });

    it('allows cancellation from a non-terminal state', async () => {
      const { accessToken: ownerToken } = await registerTestUser(app);
      const { propertyId, spaceId } = await setupPropertyAndSpace(ownerToken);
      const createRes = await request(app)
        .post('/api/v1/maintenance-requests')
        .set(authHeader(ownerToken))
        .send({ propertyId, spaceId, ...validRequestPayload });

      const res = await request(app)
        .patch(`/api/v1/maintenance-requests/${createRes.body.id}/status`)
        .set(authHeader(ownerToken))
        .send({ status: 'CANCELLED' });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('CANCELLED');
    });

    it('rejects a resident performing a manager status transition', async () => {
      const { accessToken: ownerToken, organisationId } = await registerTestUser(app);
      const { propertyId, spaceId } = await setupPropertyAndSpace(ownerToken);
      const resident = await setupResidentOnSpace(ownerToken, organisationId, propertyId, spaceId);

      const createRes = await request(app)
        .post('/api/v1/maintenance-requests')
        .set(authHeader(resident.accessToken))
        .send({ propertyId, spaceId, ...validRequestPayload });

      const res = await request(app)
        .patch(`/api/v1/maintenance-requests/${createRes.body.id}/status`)
        .set(authHeader(resident.accessToken))
        .send({ status: 'UNDER_REVIEW' });

      expect(res.status).toBe(403);
    });
  });

  describe('activity', () => {
    it('writes activity on creation, visible on both property and space activity feeds', async () => {
      const { accessToken: ownerToken } = await registerTestUser(app);
      const { propertyId, spaceId } = await setupPropertyAndSpace(ownerToken);

      const createRes = await request(app)
        .post('/api/v1/maintenance-requests')
        .set(authHeader(ownerToken))
        .send({ propertyId, spaceId, ...validRequestPayload });

      const propertyActivity = await request(app)
        .get(`/api/v1/properties/${propertyId}/activity`)
        .set(authHeader(ownerToken));
      expect(
        propertyActivity.body.items.some(
          (e: { eventType: string }) => e.eventType === 'MAINTENANCE_REQUEST_CREATED',
        ),
      ).toBe(true);

      const spaceActivity = await request(app)
        .get(`/api/v1/spaces/${spaceId}/activity`)
        .set(authHeader(ownerToken));
      expect(
        spaceActivity.body.items.some(
          (e: { eventType: string }) => e.eventType === 'MAINTENANCE_REQUEST_CREATED',
        ),
      ).toBe(true);

      // A single ActivityEvent row serves both feeds — not two rows.
      const entityActivity = await request(app)
        .get(`/api/v1/properties/${propertyId}/activity?entityId=${createRes.body.id}`)
        .set(authHeader(ownerToken));
      expect(entityActivity.body.total).toBe(1);
    });

    it('writes activity on a status transition', async () => {
      const { accessToken: ownerToken } = await registerTestUser(app);
      const { propertyId, spaceId } = await setupPropertyAndSpace(ownerToken);
      const createRes = await request(app)
        .post('/api/v1/maintenance-requests')
        .set(authHeader(ownerToken))
        .send({ propertyId, spaceId, ...validRequestPayload });

      await request(app)
        .patch(`/api/v1/maintenance-requests/${createRes.body.id}/status`)
        .set(authHeader(ownerToken))
        .send({ status: 'UNDER_REVIEW' });

      const activity = await request(app)
        .get(`/api/v1/properties/${propertyId}/activity?entityId=${createRes.body.id}`)
        .set(authHeader(ownerToken));

      expect(activity.body.total).toBe(2);
      expect(activity.body.items[0].eventType).toBe('MAINTENANCE_REQUEST_STATUS_CHANGED');
      expect(activity.body.items[0].title).toBe('Maintenance request moved to Under Review');
    });

    it('writes activity on a general update', async () => {
      const { accessToken: ownerToken } = await registerTestUser(app);
      const { propertyId, spaceId } = await setupPropertyAndSpace(ownerToken);
      const createRes = await request(app)
        .post('/api/v1/maintenance-requests')
        .set(authHeader(ownerToken))
        .send({ propertyId, spaceId, ...validRequestPayload });

      const res = await request(app)
        .patch(`/api/v1/maintenance-requests/${createRes.body.id}`)
        .set(authHeader(ownerToken))
        .send({ priority: 'URGENT' });
      expect(res.status).toBe(200);
      expect(res.body.priority).toBe('URGENT');

      const activity = await request(app)
        .get(`/api/v1/properties/${propertyId}/activity?entityId=${createRes.body.id}`)
        .set(authHeader(ownerToken));
      expect(
        activity.body.items.some(
          (e: { eventType: string }) => e.eventType === 'MAINTENANCE_REQUEST_UPDATED',
        ),
      ).toBe(true);
    });
  });

  describe('filters', () => {
    it('scopes propertyId/status/priority filters to the caller organisation and access', async () => {
      const { accessToken: ownerToken } = await registerTestUser(app);
      const { propertyId, spaceId } = await setupPropertyAndSpace(ownerToken);

      await request(app)
        .post('/api/v1/maintenance-requests')
        .set(authHeader(ownerToken))
        .send({ propertyId, spaceId, ...validRequestPayload });
      await request(app)
        .post('/api/v1/maintenance-requests')
        .set(authHeader(ownerToken))
        .send({
          propertyId,
          ...validRequestPayload,
          category: 'PLUMBING',
          priority: 'LOW',
          title: 'Leaky tap',
        });

      const byPriority = await request(app)
        .get('/api/v1/maintenance-requests?priority=LOW')
        .set(authHeader(ownerToken));
      expect(byPriority.body.total).toBe(1);
      expect(byPriority.body.items[0].title).toBe('Leaky tap');

      const byPriorityCsv = await request(app)
        .get('/api/v1/maintenance-requests?priority=LOW,HIGH')
        .set(authHeader(ownerToken));
      expect(byPriorityCsv.body.total).toBe(2);

      const bySpace = await request(app)
        .get(`/api/v1/maintenance-requests?spaceId=${spaceId}`)
        .set(authHeader(ownerToken));
      expect(bySpace.body.total).toBe(1);
      expect(bySpace.body.items[0].title).toBe('Bedroom AC leaking');
    });
  });

  describe('assignment (M1)', () => {
    /** Creates a PROPERTY_MANAGER persona with an active membership on the
     * given property, returning a ready-to-use access token and userId. */
    async function setupPropertyManager(
      ownerToken: string,
      organisationId: string,
      propertyId: string,
    ) {
      const manager = await createPlainUser();
      const addRes = await request(app)
        .post(`/api/v1/properties/${propertyId}/memberships`)
        .set(authHeader(ownerToken))
        .send({
          email: manager.email,
          firstName: 'Priya',
          lastName: 'Manager',
          role: 'PROPERTY_MANAGER',
        });
      const contactId = addRes.body.contactId as string;
      const accessToken = residentAccessToken(manager.userId, organisationId, contactId);
      return { userId: manager.userId, accessToken };
    }

    it('lets staff assign a request to a property manager with access, and notifies them', async () => {
      const { accessToken: ownerToken, organisationId } = await registerTestUser(app);
      const { propertyId } = await setupPropertyAndSpace(ownerToken);
      const manager = await setupPropertyManager(ownerToken, organisationId, propertyId);

      const createRes = await request(app)
        .post('/api/v1/maintenance-requests')
        .set(authHeader(ownerToken))
        .send({ propertyId, ...validRequestPayload });

      const res = await request(app)
        .patch(`/api/v1/maintenance-requests/${createRes.body.id}/assign`)
        .set(authHeader(ownerToken))
        .send({ assignedToUserId: manager.userId });

      expect(res.status).toBe(200);
      expect(res.body.assignedTo.id).toBe(manager.userId);

      const activity = await request(app)
        .get(`/api/v1/properties/${propertyId}/activity`)
        .set(authHeader(ownerToken));
      expect(
        activity.body.items.some(
          (item: { eventType: string }) => item.eventType === 'MAINTENANCE_REQUEST_ASSIGNED',
        ),
      ).toBe(true);
    });

    it('rejects assigning to a user with no access to the property', async () => {
      const { accessToken: ownerToken } = await registerTestUser(app);
      const { propertyId } = await setupPropertyAndSpace(ownerToken);
      const outsider = await createPlainUser();

      const createRes = await request(app)
        .post('/api/v1/maintenance-requests')
        .set(authHeader(ownerToken))
        .send({ propertyId, ...validRequestPayload });

      const res = await request(app)
        .patch(`/api/v1/maintenance-requests/${createRes.body.id}/assign`)
        .set(authHeader(ownerToken))
        .send({ assignedToUserId: outsider.userId });

      expect(res.status).toBe(422);
    });

    it('rejects assigning to a user from a different organisation', async () => {
      const { accessToken: ownerToken } = await registerTestUser(app);
      const { propertyId } = await setupPropertyAndSpace(ownerToken);
      const { userId: otherOrgUserId } = await registerTestUser(app, {
        organisationName: 'A Different Org',
      });

      const createRes = await request(app)
        .post('/api/v1/maintenance-requests')
        .set(authHeader(ownerToken))
        .send({ propertyId, ...validRequestPayload });

      const res = await request(app)
        .patch(`/api/v1/maintenance-requests/${createRes.body.id}/assign`)
        .set(authHeader(ownerToken))
        .send({ assignedToUserId: otherOrgUserId });

      expect(res.status).toBe(422);
    });

    it('rejects a resident attempting to assign a request', async () => {
      const { accessToken: ownerToken, organisationId } = await registerTestUser(app);
      const { propertyId, spaceId } = await setupPropertyAndSpace(ownerToken);
      const resident = await setupResidentOnSpace(ownerToken, organisationId, propertyId, spaceId);
      const manager = await setupPropertyManager(ownerToken, organisationId, propertyId);

      const createRes = await request(app)
        .post('/api/v1/maintenance-requests')
        .set(authHeader(resident.accessToken))
        .send({ propertyId, spaceId, ...validRequestPayload });

      const res = await request(app)
        .patch(`/api/v1/maintenance-requests/${createRes.body.id}/assign`)
        .set(authHeader(resident.accessToken))
        .send({ assignedToUserId: manager.userId });

      expect(res.status).toBe(403);
    });

    it('unassigns a request by passing assignedToUserId: null', async () => {
      const { accessToken: ownerToken, organisationId } = await registerTestUser(app);
      const { propertyId } = await setupPropertyAndSpace(ownerToken);
      const manager = await setupPropertyManager(ownerToken, organisationId, propertyId);

      const createRes = await request(app)
        .post('/api/v1/maintenance-requests')
        .set(authHeader(ownerToken))
        .send({ propertyId, ...validRequestPayload, assignedToUserId: manager.userId });
      expect(createRes.body.assignedTo.id).toBe(manager.userId);

      const res = await request(app)
        .patch(`/api/v1/maintenance-requests/${createRes.body.id}/assign`)
        .set(authHeader(ownerToken))
        .send({ assignedToUserId: null });

      expect(res.status).toBe(200);
      expect(res.body.assignedTo).toBeNull();
    });

    it('lets a staff creator log a job on behalf of a named reporter with separate contact details', async () => {
      const { accessToken: ownerToken } = await registerTestUser(app);
      const { propertyId } = await setupPropertyAndSpace(ownerToken);

      const res = await request(app)
        .post('/api/v1/maintenance-requests')
        .set(authHeader(ownerToken))
        .send({
          propertyId,
          ...validRequestPayload,
          reportedOnBehalfOfName: 'Omar Owner',
          reportedOnBehalfOfContact: 'omar@example.com',
        });

      expect(res.status).toBe(201);
      expect(res.body.reportedOnBehalfOfName).toBe('Omar Owner');
      expect(res.body.reportedOnBehalfOfContact).toBe('omar@example.com');
      // The logging staff member's own identity is untouched.
      expect(res.body.reportedBy).not.toBeNull();
    });

    it('ignores staff-only fields when a resident creates their own request', async () => {
      const { accessToken: ownerToken, organisationId } = await registerTestUser(app);
      const { propertyId, spaceId } = await setupPropertyAndSpace(ownerToken);
      const resident = await setupResidentOnSpace(ownerToken, organisationId, propertyId, spaceId);
      const manager = await setupPropertyManager(ownerToken, organisationId, propertyId);

      const res = await request(app)
        .post('/api/v1/maintenance-requests')
        .set(authHeader(resident.accessToken))
        .send({
          propertyId,
          spaceId,
          ...validRequestPayload,
          assignedToUserId: manager.userId,
          reportedOnBehalfOfName: 'Someone Else',
        });

      expect(res.status).toBe(201);
      expect(res.body.assignedTo).toBeNull();
      expect(res.body.reportedOnBehalfOfName).toBeNull();
    });

    it('rejects assigning or editing a CLOSED request (REQ-11-04)', async () => {
      const { accessToken: ownerToken, organisationId } = await registerTestUser(app);
      const { propertyId } = await setupPropertyAndSpace(ownerToken);
      const manager = await setupPropertyManager(ownerToken, organisationId, propertyId);

      const createRes = await request(app)
        .post('/api/v1/maintenance-requests')
        .set(authHeader(ownerToken))
        .send({ propertyId, ...validRequestPayload });
      const id = createRes.body.id as string;

      for (const status of ['UNDER_REVIEW', 'IN_PROGRESS', 'RESOLVED', 'CLOSED']) {
        const transition = await request(app)
          .patch(`/api/v1/maintenance-requests/${id}/status`)
          .set(authHeader(ownerToken))
          .send({ status });
        expect(transition.status).toBe(200);
      }

      const assignRes = await request(app)
        .patch(`/api/v1/maintenance-requests/${id}/assign`)
        .set(authHeader(ownerToken))
        .send({ assignedToUserId: manager.userId });
      expect(assignRes.status).toBe(409);

      const updateRes = await request(app)
        .patch(`/api/v1/maintenance-requests/${id}`)
        .set(authHeader(ownerToken))
        .send({ title: 'Edited after close' });
      expect(updateRes.status).toBe(409);
    });
  });

  describe('financial allocation (M2)', () => {
    async function registerAuOrg() {
      const session = await registerTestUser(app, { organisationName: 'Darling Harbour Strata' });
      const patchRes = await request(app)
        .patch('/api/v1/organisations/me')
        .set(authHeader(session.accessToken))
        .send({ countryCode: 'AU' });
      expect(patchRes.status).toBe(200);
      return session;
    }

    /** A single-lot strata property with financial management ACTIVE, one
     * EXPENSE account, and an APPROVED+ACTIVE budget line on it — the
     * precondition for exercising allocateFinancials/getBudgetAvailability
     * for real (mirrors purchase-commitments.test.ts's own scheme setup). */
    async function createSchemeWithApprovedBudgetLine(accessToken: string) {
      const propertyRes = await request(app)
        .post('/api/v1/properties')
        .set(authHeader(accessToken))
        .send({
          name: 'Darling Harbour Towers',
          code: `STRATA-${Date.now()}-${Math.random().toString(36).slice(2)}`,
          addressLine1: '88 Harbour Street',
          city: 'Sydney',
          state: 'NSW',
          country: 'Australia',
          propertyType: 'RESIDENTIAL',
        });
      expect(propertyRes.status).toBe(201);
      const propertyId = propertyRes.body.id as string;

      expect(
        (
          await request(app)
            .post(`/api/v1/properties/${propertyId}/strata/enable`)
            .set(authHeader(accessToken))
            .send({ strataPlanNumber: 'SP90001' })
        ).status,
      ).toBe(200);

      const lotsRes = await request(app)
        .put(`/api/v1/properties/${propertyId}/strata/lots`)
        .set(authHeader(accessToken))
        .send({ lots: [{ kind: 'new', name: 'Lot 1', code: 'L1', unitsOfEntitlement: 100 }] });
      expect(lotsRes.status).toBe(200);
      const lots = lotsRes.body.lots as Array<{ spaceId: string }>;

      expect(
        (await request(app).post(`/api/v1/properties/${propertyId}/strata/complete`).set(authHeader(accessToken)))
          .status,
      ).toBe(200);

      expect(
        (
          await request(app)
            .post(`/api/v1/properties/${propertyId}/financials`)
            .set(authHeader(accessToken))
            .send({ financialYearStartDate: '2026-07-01', financialYearEndDate: '2027-06-30', cutoverDate: '2026-10-01' })
        ).status,
      ).toBe(200);

      const fundRes = await request(app)
        .post(`/api/v1/properties/${propertyId}/financials/funds`)
        .set(authHeader(accessToken))
        .send({ fundType: 'ADMINISTRATION' });
      expect(fundRes.status).toBe(200);
      const capitalWorksRes = await request(app)
        .post(`/api/v1/properties/${propertyId}/financials/funds`)
        .set(authHeader(accessToken))
        .send({ fundType: 'CAPITAL_WORKS' });
      expect(capitalWorksRes.status).toBe(200);
      const administrationFundId = (capitalWorksRes.body.funds as Array<{ id: string; fundType: string }>).find(
        (f) => f.fundType === 'ADMINISTRATION',
      )!.id;

      expect(
        (
          await request(app)
            .put(`/api/v1/properties/${propertyId}/financials/lot-positions`)
            .set(authHeader(accessToken))
            .send({ positions: [{ spaceId: lots[0]!.spaceId, amountOwing: 0, creditBalance: 0, asOfDate: '2026-10-01' }] })
        ).status,
      ).toBe(200);

      const expenseRes = await request(app)
        .post(`/api/v1/properties/${propertyId}/financials/accounts`)
        .set(authHeader(accessToken))
        .send({ code: '500000', name: 'Repairs & Maintenance', classification: 'EXPENSE' });
      expect(expenseRes.status).toBe(201);
      const expense = expenseRes.body as { id: string };

      const incomeRes = await request(app)
        .post(`/api/v1/properties/${propertyId}/financials/accounts`)
        .set(authHeader(accessToken))
        .send({ code: '400000', name: 'Levy Income', classification: 'INCOME' });
      expect(incomeRes.status).toBe(201);
      const income = incomeRes.body as { id: string };

      const inactiveExpenseRes = await request(app)
        .post(`/api/v1/properties/${propertyId}/financials/accounts`)
        .set(authHeader(accessToken))
        .send({ code: '500100', name: 'Decommissioned Repairs Account', classification: 'EXPENSE' });
      expect(inactiveExpenseRes.status).toBe(201);
      const inactiveExpense = inactiveExpenseRes.body as { id: string };
      expect(
        (
          await request(app)
            .post(`/api/v1/properties/${propertyId}/financials/accounts/${inactiveExpense.id}/deactivate`)
            .set(authHeader(accessToken))
        ).status,
      ).toBe(200);

      expect(
        (
          await request(app)
            .post(`/api/v1/properties/${propertyId}/financials/periods`)
            .set(authHeader(accessToken))
            .send({ startDate: '2026-07-01', endDate: '2026-12-31' })
        ).status,
      ).toBe(201);

      expect(
        (await request(app).post(`/api/v1/properties/${propertyId}/financials/activate`).set(authHeader(accessToken)))
          .status,
      ).toBe(200);

      const budgetRes = await request(app)
        .post(`/api/v1/properties/${propertyId}/financials/budgets`)
        .set(authHeader(accessToken))
        .send({ financialYearStartDate: '2026-07-01', financialYearEndDate: '2027-06-30' });
      expect(budgetRes.status).toBe(201);
      const budgetId = budgetRes.body.id as string;

      const lineRes = await request(app)
        .post(`/api/v1/properties/${propertyId}/financials/budgets/${budgetId}/lines`)
        .set(authHeader(accessToken))
        .send({ financialFundId: administrationFundId, accountId: expense.id, category: 'Repairs', plannedAmount: 1000 });
      expect(lineRes.status).toBe(201);
      const lineId = (lineRes.body.lines as Array<{ id: string; accountId: string | null }>).find(
        (l) => l.accountId === expense.id,
      )!.id;

      expect(
        (await request(app).post(`/api/v1/properties/${propertyId}/financials/budgets/${budgetId}/approve`).set(authHeader(accessToken)))
          .status,
      ).toBe(200);
      expect(
        (await request(app).post(`/api/v1/properties/${propertyId}/financials/budgets/${budgetId}/activate`).set(authHeader(accessToken)))
          .status,
      ).toBe(200);

      const capitalWorksFundId = (capitalWorksRes.body.funds as Array<{ id: string; fundType: string }>).find(
        (f) => f.fundType === 'CAPITAL_WORKS',
      )!.id;

      return { propertyId, administrationFundId, capitalWorksFundId, expense, income, inactiveExpense, lineId };
    }

    async function createPropertyRoleToken(
      ownerAccessToken: string,
      organisationId: string,
      propertyId: string,
      role: string,
    ) {
      const user = await createPlainUser();
      await request(app)
        .post(`/api/v1/properties/${propertyId}/memberships`)
        .set(authHeader(ownerAccessToken))
        .send({ email: user.email, firstName: 'P', lastName: 'M', role });
      const contact = await testPrisma.propertyContact.findFirstOrThrow({
        where: { organisationId, email: user.email },
      });
      return residentAccessToken(user.userId, organisationId, contact.id);
    }

    async function createRequest(accessToken: string, propertyId: string) {
      const res = await request(app)
        .post('/api/v1/maintenance-requests')
        .set(authHeader(accessToken))
        .send({ propertyId, ...validRequestPayload });
      expect(res.status).toBe(201);
      return res.body.id as string;
    }

    async function allocate(accessToken: string, requestId: string, body: Record<string, unknown>) {
      return request(app)
        .patch(`/api/v1/maintenance-requests/${requestId}/financial-allocation`)
        .set(authHeader(accessToken))
        .send(body);
    }

    async function getAvailability(accessToken: string, requestId: string) {
      return request(app)
        .get(`/api/v1/maintenance-requests/${requestId}/budget-availability`)
        .set(authHeader(accessToken));
    }

    it('allocates a request to a fund/account/budget line and reports availability', async () => {
      const { accessToken, organisationId } = await registerAuOrg();
      const scheme = await createSchemeWithApprovedBudgetLine(accessToken);
      const requestId = await createRequest(accessToken, scheme.propertyId);

      const res = await allocate(accessToken, requestId, {
        financialBudgetLineId: scheme.lineId,
        expenseAccountId: scheme.expense.id,
        estimatedExpenditure: '350.00',
      });
      expect(res.status).toBe(200);
      expect(res.body.financialBudgetLine.id).toBe(scheme.lineId);
      expect(res.body.financialFund.id).toBe(scheme.administrationFundId);
      expect(res.body.expenseAccount.id).toBe(scheme.expense.id);
      expect(res.body.estimatedExpenditure).toBe('350.00');

      const availability = await getAvailability(accessToken, requestId);
      expect(availability.status).toBe(200);
      expect(availability.body.available).toBe('1000.00');
      void organisationId;
    });

    it('rejects a budget line / account from a different property (cross-property isolation)', async () => {
      const { accessToken } = await registerAuOrg();
      const schemeA = await createSchemeWithApprovedBudgetLine(accessToken);
      const schemeB = await createSchemeWithApprovedBudgetLine(accessToken);
      const requestId = await createRequest(accessToken, schemeA.propertyId);

      const crossBudgetLine = await allocate(accessToken, requestId, { financialBudgetLineId: schemeB.lineId });
      expect(crossBudgetLine.status).toBe(404);

      const crossAccount = await allocate(accessToken, requestId, { expenseAccountId: schemeB.expense.id });
      expect(crossAccount.status).toBe(404);

      const crossFund = await allocate(accessToken, requestId, { financialFundId: schemeB.administrationFundId });
      expect(crossFund.status).toBe(404);
    });

    it('rejects a non-EXPENSE account and a deactivated EXPENSE account', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createSchemeWithApprovedBudgetLine(accessToken);
      const requestId = await createRequest(accessToken, scheme.propertyId);

      const nonExpense = await allocate(accessToken, requestId, { expenseAccountId: scheme.income.id });
      expect(nonExpense.status).toBe(422);

      const deactivated = await allocate(accessToken, requestId, { expenseAccountId: scheme.inactiveExpense.id });
      expect(deactivated.status).toBe(409);
    });

    it('rejects a fund that does not match the selected budget line’s own fund', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createSchemeWithApprovedBudgetLine(accessToken);
      const requestId = await createRequest(accessToken, scheme.propertyId);

      // scheme.capitalWorksFundId is a different fund on the same
      // property, unrelated to scheme.lineId (which belongs to the
      // administration fund).
      const res = await allocate(accessToken, requestId, {
        financialBudgetLineId: scheme.lineId,
        financialFundId: scheme.capitalWorksFundId,
      });
      expect(res.status).toBe(422);
    });

    it('rejects allocating or reading a CLOSED request’s financials', async () => {
      const { accessToken } = await registerAuOrg();
      const scheme = await createSchemeWithApprovedBudgetLine(accessToken);
      const requestId = await createRequest(accessToken, scheme.propertyId);

      for (const status of ['UNDER_REVIEW', 'IN_PROGRESS', 'RESOLVED', 'CLOSED']) {
        const transition = await request(app)
          .patch(`/api/v1/maintenance-requests/${requestId}/status`)
          .set(authHeader(accessToken))
          .send({ status });
        expect(transition.status).toBe(200);
      }

      const res = await allocate(accessToken, requestId, { financialBudgetLineId: scheme.lineId });
      expect(res.status).toBe(409);
    });

    it('never exposes financial allocation to a caller with maintenance.manage but no financials.view — in getById and list alike', async () => {
      const { accessToken: ownerToken, organisationId } = await registerAuOrg();
      const scheme = await createSchemeWithApprovedBudgetLine(ownerToken);
      const requestId = await createRequest(ownerToken, scheme.propertyId);
      await allocate(ownerToken, requestId, {
        financialBudgetLineId: scheme.lineId,
        expenseAccountId: scheme.expense.id,
        estimatedExpenditure: '200.00',
      });

      const facilityManagerToken = await createPropertyRoleToken(ownerToken, organisationId, scheme.propertyId, 'FACILITY_MANAGER');

      const getRes = await request(app)
        .get(`/api/v1/maintenance-requests/${requestId}`)
        .set(authHeader(facilityManagerToken));
      expect(getRes.status).toBe(200);
      expect(getRes.body.financialBudgetLine).toBeNull();
      expect(getRes.body.expenseAccount).toBeNull();
      expect(getRes.body.estimatedExpenditure).toBeNull();

      const listRes = await request(app)
        .get('/api/v1/maintenance-requests')
        .set(authHeader(facilityManagerToken));
      expect(listRes.status).toBe(200);
      const item = listRes.body.items.find((i: { id: string }) => i.id === requestId);
      expect(item.financialBudgetLine).toBeNull();
      expect(item.estimatedExpenditure).toBeNull();

      const availabilityRes = await getAvailability(facilityManagerToken, requestId);
      expect(availabilityRes.status).toBe(403);
    });

    it('M3: a committee member holds no financials.view by default, so sees financial allocation stripped just like any other non-financials holder', async () => {
      const { accessToken: ownerToken, organisationId } = await registerAuOrg();
      const scheme = await createSchemeWithApprovedBudgetLine(ownerToken);
      const requestId = await createRequest(ownerToken, scheme.propertyId);
      await allocate(ownerToken, requestId, {
        financialBudgetLineId: scheme.lineId,
        expenseAccountId: scheme.expense.id,
        estimatedExpenditure: '200.00',
      });

      const committeeToken = await createPropertyRoleToken(ownerToken, organisationId, scheme.propertyId, 'COMMITTEE_MEMBER');

      // Before M3, COMMITTEE_MEMBER held financials.view by default. M3
      // removed it — the financial context a committee member needs for a
      // specific decision now travels with that decision's submission
      // pack (committee.view), not through a blanket grant of the
      // financial module. See the M3 architecture design doc §6.6.
      const getRes = await request(app)
        .get(`/api/v1/maintenance-requests/${requestId}`)
        .set(authHeader(committeeToken));
      expect(getRes.status).toBe(200);
      expect(getRes.body.financialBudgetLine).toBeNull();
      expect(getRes.body.estimatedExpenditure).toBeNull();

      const availabilityRes = await getAvailability(committeeToken, requestId);
      expect(availabilityRes.status).toBe(403);
    });

    it('M3: an organisation may still explicitly opt a committee member back into financials.view via an OrganisationRolePermission override', async () => {
      const { accessToken: ownerToken, organisationId } = await registerAuOrg();
      const scheme = await createSchemeWithApprovedBudgetLine(ownerToken);
      const requestId = await createRequest(ownerToken, scheme.propertyId);
      await allocate(ownerToken, requestId, {
        financialBudgetLineId: scheme.lineId,
        expenseAccountId: scheme.expense.id,
        estimatedExpenditure: '200.00',
      });

      const grantOverride = await request(app)
        .put('/api/v1/organisations/me/role-permissions/COMMITTEE_MEMBER')
        .set(authHeader(ownerToken))
        .send({ overrides: [{ capability: 'financials.view', granted: true }] });
      expect(grantOverride.status).toBe(200);

      const committeeToken = await createPropertyRoleToken(ownerToken, organisationId, scheme.propertyId, 'COMMITTEE_MEMBER');

      const getRes = await request(app)
        .get(`/api/v1/maintenance-requests/${requestId}`)
        .set(authHeader(committeeToken));
      expect(getRes.status).toBe(200);
      expect(getRes.body.financialBudgetLine.id).toBe(scheme.lineId);
      expect(getRes.body.estimatedExpenditure).toBe('200.00');

      const availabilityRes = await getAvailability(committeeToken, requestId);
      expect(availabilityRes.status).toBe(200);
    });

    it('leaves a financial-management-disabled property’s maintenance workflow completely unchanged', async () => {
      const { accessToken: ownerToken } = await registerTestUser(app);
      const { propertyId } = await setupPropertyAndSpace(ownerToken);

      const createRes = await request(app)
        .post('/api/v1/maintenance-requests')
        .set(authHeader(ownerToken))
        .send({ propertyId, ...validRequestPayload });
      expect(createRes.status).toBe(201);
      expect(createRes.body.financialBudgetLine).toBeNull();
      const requestId = createRes.body.id as string;

      const statusRes = await request(app)
        .patch(`/api/v1/maintenance-requests/${requestId}/status`)
        .set(authHeader(ownerToken))
        .send({ status: 'UNDER_REVIEW' });
      expect(statusRes.status).toBe(200);

      // No fund/account/budget line exists on this property at all — an
      // allocation attempt fails cleanly (404 on the given id), never a
      // crash, and availability is explicitly "no allocation", never a
      // misleading $0.
      const allocRes = await allocate(ownerToken, requestId, { financialFundId: 'nonexistent-fund-id' });
      expect(allocRes.status).toBe(404);

      const availabilityRes = await getAvailability(ownerToken, requestId);
      expect(availabilityRes.status).toBe(200);
      expect(availabilityRes.body.noAllocation).toBe(true);
    });
  });
});
