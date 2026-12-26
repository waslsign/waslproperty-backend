import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import { authHeader, registerTestUser, residentAccessToken } from '../helpers/auth.js';

const app = createApp();

const validProperty = {
  name: 'Marina Heights',
  code: 'MARINA-HT',
  addressLine1: '1 Marina Blvd',
  city: 'Dubai',
  country: 'UAE',
  propertyType: 'MIXED_USE',
};

async function setupProperty(accessToken: string) {
  const res = await request(app)
    .post('/api/v1/properties')
    .set(authHeader(accessToken))
    .send(validProperty);
  return res.body.id as string;
}

async function addPropertyPerson(accessToken: string, propertyId: string, role: string) {
  const email = `person+${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
  const res = await request(app)
    .post(`/api/v1/properties/${propertyId}/memberships`)
    .set(authHeader(accessToken))
    .send({ email, firstName: 'Test', lastName: 'Person', role });
  return {
    userId: res.body.contact.userId as string,
    contactId: res.body.contactId as string,
    membershipId: res.body.id as string,
  };
}

async function assignExisting(
  accessToken: string,
  propertyId: string,
  body: Record<string, unknown>,
) {
  return request(app)
    .post(`/api/v1/properties/${propertyId}/memberships/assign`)
    .set(authHeader(accessToken))
    .send(body);
}

describe('M3: committee membership — extends PropertyMembership, date-window enforcement', () => {
  beforeEach(async () => {
    await resetDb();
  });

  it('assigns a committee position descriptively, with no capability implication', async () => {
    const owner = await registerTestUser(app);
    const propertyId = await setupProperty(owner.accessToken);
    const person = await addPropertyPerson(owner.accessToken, propertyId, 'TENANT');

    const assignRes = await assignExisting(owner.accessToken, propertyId, {
      contactId: person.contactId,
      role: 'COMMITTEE_MEMBER',
      committeePosition: 'CHAIR',
    });
    expect(assignRes.status).toBe(201);
    expect(assignRes.body.committeePosition).toBe('CHAIR');

    const token = residentAccessToken(person.userId, owner.organisationId, person.contactId);
    const capabilities = await request(app)
      .get('/api/v1/organisations/me')
      .set(authHeader(token));
    // Holding the CHAIR position grants nothing beyond ordinary
    // COMMITTEE_MEMBER capabilities — see capabilities.ts's own doc
    // comment on why committeePosition carries no capability.
    expect(capabilities.body.capabilities).toContain('committee.view');
    expect(capabilities.body.capabilities).toContain('committee.decide');
    expect(capabilities.body.capabilities).not.toContain('quotes.approve');
  });

  it('rejects a committee position on a non-committee role', async () => {
    const owner = await registerTestUser(app);
    const propertyId = await setupProperty(owner.accessToken);
    const person = await addPropertyPerson(owner.accessToken, propertyId, 'TENANT');

    const res = await assignExisting(owner.accessToken, propertyId, {
      contactId: person.contactId,
      role: 'PROPERTY_MANAGER',
      committeePosition: 'CHAIR',
    });
    expect(res.status).toBe(422);
  });

  it('a future-dated committee appointment is not yet effective', async () => {
    const owner = await registerTestUser(app);
    const propertyId = await setupProperty(owner.accessToken);
    const person = await addPropertyPerson(owner.accessToken, propertyId, 'TENANT');

    const futureStart = new Date(Date.now() + 1000 * 60 * 60 * 24 * 30); // 30 days out
    const assignRes = await assignExisting(owner.accessToken, propertyId, {
      contactId: person.contactId,
      role: 'COMMITTEE_MEMBER',
      startDate: futureStart.toISOString(),
    });
    expect(assignRes.status).toBe(201);

    const token = residentAccessToken(person.userId, owner.organisationId, person.contactId);
    // spaces.view is a COMMITTEE_MEMBER default, resolved through
    // AuthorizationService.can -> getPropertyCapabilitiesForContact, which
    // is the path effectiveMembershipWhere() now gates — not yet granted
    // since startDate hasn't arrived. (GET /properties/:id's own
    // resident-pass-through path deliberately checks only status: 'ACTIVE',
    // not the date window, so it can't be used to observe this.)
    const spacesRes = await request(app)
      .get(`/api/v1/properties/${propertyId}/spaces`)
      .set(authHeader(token));
    expect(spacesRes.status).toBe(403);
  });

  it('a past-dated (ordinary, immediate) committee appointment is effective immediately — no regression for the normal case', async () => {
    const owner = await registerTestUser(app);
    const propertyId = await setupProperty(owner.accessToken);
    const person = await addPropertyPerson(owner.accessToken, propertyId, 'TENANT');

    const assignRes = await assignExisting(owner.accessToken, propertyId, {
      contactId: person.contactId,
      role: 'COMMITTEE_MEMBER',
    });
    expect(assignRes.status).toBe(201);

    const token = residentAccessToken(person.userId, owner.organisationId, person.contactId);
    const spacesRes = await request(app)
      .get(`/api/v1/properties/${propertyId}/spaces`)
      .set(authHeader(token));
    expect(spacesRes.status).toBe(200);
  });

  it('a lapsed endDate stops granting access, even though status is still ACTIVE (expiry, not removal)', async () => {
    const owner = await registerTestUser(app);
    const propertyId = await setupProperty(owner.accessToken);
    const person = await addPropertyPerson(owner.accessToken, propertyId, 'TENANT');

    const assignRes = await assignExisting(owner.accessToken, propertyId, {
      contactId: person.contactId,
      role: 'COMMITTEE_MEMBER',
    });
    const membershipId = assignRes.body.id as string;

    // The service layer only ever accepts a future endDate (see
    // updateMembershipSchema's own doc comment) — a lapsed one is reached
    // here only by it genuinely elapsing, which this test simulates
    // directly against the row rather than waiting in real time.
    await testPrisma.propertyMembership.update({
      where: { id: membershipId },
      data: { endDate: new Date(Date.now() - 1000 * 60) },
    });

    const token = residentAccessToken(person.userId, owner.organisationId, person.contactId);
    const spacesRes = await request(app)
      .get(`/api/v1/properties/${propertyId}/spaces`)
      .set(authHeader(token));
    expect(spacesRes.status).toBe(403);

    // status is still ACTIVE — this is expiry, distinct from an explicit
    // removal via endMembership (which also sets status: ENDED).
    const row = await testPrisma.propertyMembership.findUniqueOrThrow({ where: { id: membershipId } });
    expect(row.status).toBe('ACTIVE');
  });

  it('rejects scheduling an endDate that is not in the future — ending now must go through end-membership', async () => {
    const owner = await registerTestUser(app);
    const propertyId = await setupProperty(owner.accessToken);
    const person = await addPropertyPerson(owner.accessToken, propertyId, 'TENANT');
    const assignRes = await assignExisting(owner.accessToken, propertyId, {
      contactId: person.contactId,
      role: 'COMMITTEE_MEMBER',
    });
    const membershipId = assignRes.body.id as string;

    const res = await request(app)
      .patch(`/api/v1/people/memberships/${membershipId}`)
      .set(authHeader(owner.accessToken))
      .send({ endDate: new Date(Date.now() - 1000).toISOString() });
    expect(res.status).toBe(422);
  });

  it('a person can hold committee authority on two schemes independently — ending it on one leaves the other untouched', async () => {
    const owner = await registerTestUser(app);
    const propertyA = await setupProperty(owner.accessToken);
    const propertyBRes = await request(app)
      .post('/api/v1/properties')
      .set(authHeader(owner.accessToken))
      .send({ ...validProperty, code: 'MARINA-HT-2' });
    const propertyB = propertyBRes.body.id as string;

    const person = await addPropertyPerson(owner.accessToken, propertyA, 'OWNER');
    await assignExisting(owner.accessToken, propertyA, {
      contactId: person.contactId,
      role: 'COMMITTEE_MEMBER',
    });
    const assignB = await assignExisting(owner.accessToken, propertyB, {
      contactId: person.contactId,
      role: 'COMMITTEE_MEMBER',
    });
    expect(assignB.status).toBe(201);

    const token = residentAccessToken(person.userId, owner.organisationId, person.contactId);
    expect(
      (await request(app).get(`/api/v1/properties/${propertyA}/spaces`).set(authHeader(token))).status,
    ).toBe(200);
    expect(
      (await request(app).get(`/api/v1/properties/${propertyB}/spaces`).set(authHeader(token))).status,
    ).toBe(200);

    await request(app)
      .post(`/api/v1/people/memberships/${assignB.body.id}/end`)
      .set(authHeader(owner.accessToken));

    expect(
      (await request(app).get(`/api/v1/properties/${propertyA}/spaces`).set(authHeader(token))).status,
    ).toBe(200);
    expect(
      (await request(app).get(`/api/v1/properties/${propertyB}/spaces`).set(authHeader(token))).status,
    ).toBe(403);
  });
});

describe('M3: non-committee roles are unaffected by date-window enforcement (regression)', () => {
  beforeEach(async () => {
    await resetDb();
  });

  for (const role of ['OWNER', 'TENANT', 'PROPERTY_MANAGER', 'FACILITY_MANAGER', 'AGENT']) {
    it(`${role}: an ordinary (immediate, open-ended) membership still grants access exactly as before`, async () => {
      const owner = await registerTestUser(app);
      const propertyId = await setupProperty(owner.accessToken);
      const person = await addPropertyPerson(owner.accessToken, propertyId, role);
      const token = residentAccessToken(person.userId, owner.organisationId, person.contactId);
      const res = await request(app).get(`/api/v1/properties/${propertyId}`).set(authHeader(token));
      expect(res.status).toBe(200);
    });
  }
});
