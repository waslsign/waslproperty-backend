import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import { authHeader, registerTestUser } from '../helpers/auth.js';

const app = createApp();

/** Registers a new org and, via PATCH /organisations/me, sets its
 * jurisdiction to AU so STRATA_MANAGEMENT is enabled — same helper shape
 * as strata-foundation.test.ts's own registerAuOrg. */
async function registerAuOrg(overrides: Parameters<typeof registerTestUser>[1] = {}) {
  const session = await registerTestUser(app, overrides);
  const patchRes = await request(app)
    .patch('/api/v1/organisations/me')
    .set(authHeader(session.accessToken))
    .send({ countryCode: 'AU' });
  expect(patchRes.status).toBe(200);
  return session;
}

async function createSession(accessToken: string) {
  const res = await request(app)
    .post('/api/v1/onboarding-sessions')
    .set(authHeader(accessToken))
    .send({ type: 'NEW_SCHEME' });
  expect(res.status).toBe(201);
  return res.body as { id: string };
}

/** Seeds an OnboardingDocument + its already-extracted fields directly —
 * this test is about OnboardingPromotionService's merge/confirm logic,
 * not the real upload/OCR/AI pipeline (covered elsewhere). */
async function seedDocument(
  organisationId: string,
  uploadedByUserId: string,
  sessionId: string,
  category: string,
  fields: Array<{ fieldPath: string; value: unknown }>,
) {
  const document = await testPrisma.onboardingDocument.create({
    data: {
      organisationId,
      onboardingSessionId: sessionId,
      uploadedByUserId,
      storageKey: `test/${sessionId}/${Math.random().toString(36).slice(2)}`,
      fileName: `${category}.pdf`,
      contentType: 'application/pdf',
      fileSize: 100,
      fileHash: Math.random().toString(36).slice(2).padEnd(64, '0'),
      category: category as never,
      status: 'CLASSIFIED',
      extractionStatus: 'EXTRACTED',
    },
  });
  for (const field of fields) {
    await testPrisma.onboardingExtractedField.create({
      data: {
        organisationId,
        onboardingDocumentId: document.id,
        fieldPath: field.fieldPath,
        value: field.value as never,
        confidenceScore: '0.95',
        confidence: 'HIGH',
        sourceType: 'OCR',
        extractionMethod: 'test-seed',
      },
    });
  }
  return document;
}

beforeEach(async () => {
  await resetDb();
});

afterAll(async () => {
  await testPrisma.$disconnect();
});

describe('OnboardingPromotionService — Scheme & Lots', () => {
  it('suggests a clean identity and lot list when every document agrees, merging lots by lot number across differently-named fields', async () => {
    const owner = await registerAuOrg();
    const session = await createSession(owner.accessToken);

    await seedDocument(owner.organisationId, owner.userId, session.id, 'REGISTERED_STRATA_PLAN', [
      { fieldPath: 'plan.schemeName', value: 'Strata Plan 98390' },
      { fieldPath: 'plan.address', value: '25 Smith Street, Bondi, NSW 2026' },
      { fieldPath: 'plan.planNumber', value: 'SP98390' },
      { fieldPath: 'entitlementSchedule.declaredTotal', value: 1000 },
      { fieldPath: 'entitlementSchedule.lots[0].lotNumber', value: '1' },
      { fieldPath: 'entitlementSchedule.lots[0].unitsOfEntitlement', value: 600 },
      { fieldPath: 'entitlementSchedule.lots[1].lotNumber', value: '2' },
      { fieldPath: 'entitlementSchedule.lots[1].unitsOfEntitlement', value: 400 },
    ]);
    // A separate Lot Entitlement Schedule CSV, same lots, same values,
    // field named unitEntitlement (no "s") — a different name for the
    // same concept, which the merge must still match by lot number.
    await seedDocument(owner.organisationId, owner.userId, session.id, 'LOT_ENTITLEMENT_SCHEDULE', [
      { fieldPath: 'lots[0].lotNumber', value: '1' },
      { fieldPath: 'lots[0].unitEntitlement', value: 600 },
      { fieldPath: 'lots[1].lotNumber', value: '2' },
      { fieldPath: 'lots[1].unitEntitlement', value: 400 },
    ]);

    const res = await request(app)
      .get(`/api/v1/onboarding-sessions/${session.id}/scheme-draft`)
      .set(authHeader(owner.accessToken));

    expect(res.status).toBe(200);
    expect(res.body.identity.strataPlanNumber).toMatchObject({ suggested: 'SP98390', conflict: false });
    expect(res.body.identity.declaredUnitsOfEntitlement).toMatchObject({ suggested: 1000, conflict: false });
    expect(res.body.identity.addressLine1.suggested).toBe('25 Smith Street');
    expect(res.body.identity.city.suggested).toBe('Bondi');
    expect(res.body.identity.state.suggested).toBe('NSW');
    expect(res.body.identity.postalCode.suggested).toBe('2026');
    expect(res.body.lots).toHaveLength(2);
    const lot1 = res.body.lots.find((l: { lotNumber: string }) => l.lotNumber === '1');
    expect(lot1).toMatchObject({ unitsOfEntitlement: 600, conflict: false, spaceId: null });
  });

  it('flags genuine disagreement between documents instead of picking a value', async () => {
    const owner = await registerAuOrg();
    const session = await createSession(owner.accessToken);

    await seedDocument(owner.organisationId, owner.userId, session.id, 'REGISTERED_STRATA_PLAN', [
      { fieldPath: 'plan.schemeName', value: 'Strata Plan 98390' },
      { fieldPath: 'entitlementSchedule.lots[0].lotNumber', value: '1' },
      { fieldPath: 'entitlementSchedule.lots[0].unitsOfEntitlement', value: 600 },
    ]);
    await seedDocument(owner.organisationId, owner.userId, session.id, 'NON_FINANCIAL_INTAKE_FORM', [
      { fieldPath: 'schemeName', value: 'A Completely Different Name' },
    ]);
    await seedDocument(owner.organisationId, owner.userId, session.id, 'LOT_ENTITLEMENT_SCHEDULE', [
      { fieldPath: 'lots[0].lotNumber', value: '1' },
      { fieldPath: 'lots[0].unitEntitlement', value: 999 },
    ]);

    const res = await request(app)
      .get(`/api/v1/onboarding-sessions/${session.id}/scheme-draft`)
      .set(authHeader(owner.accessToken));

    expect(res.status).toBe(200);
    expect(res.body.identity.strataSchemeName.conflict).toBe(true);
    expect(res.body.identity.strataSchemeName.suggested).toBeNull();
    const lot1 = res.body.lots.find((l: { lotNumber: string }) => l.lotNumber === '1');
    expect(lot1.conflict).toBe(true);
    expect(lot1.unitsOfEntitlement).toBeNull();
  });

  it('confirms a scheme into a real, operationally INACTIVE property with its lots, and is idempotent on resubmission', async () => {
    const owner = await registerAuOrg();
    const session = await createSession(owner.accessToken);

    const confirmBody = {
      name: 'Strata Plan 98390',
      code: 'SP98390',
      addressLine1: '25 Smith Street',
      city: 'Bondi',
      state: 'NSW',
      postalCode: '2026',
      country: 'Australia',
      propertyType: 'RESIDENTIAL',
      strataSchemeName: 'Strata Plan 98390',
      strataPlanNumber: 'SP98390',
      declaredUnitsOfEntitlement: 1000,
      lots: [
        { kind: 'new', name: 'Lot 1', code: 'LOT-1', spaceType: 'APARTMENT', lotNumber: '1', unitsOfEntitlement: 600 },
        { kind: 'new', name: 'Lot 2', code: 'LOT-2', spaceType: 'APARTMENT', lotNumber: '2', unitsOfEntitlement: 400 },
      ],
    };

    const firstRes = await request(app)
      .post(`/api/v1/onboarding-sessions/${session.id}/confirm-scheme`)
      .set(authHeader(owner.accessToken))
      .send(confirmBody);
    expect(firstRes.status).toBe(200);
    expect(firstRes.body.property.status).toBe('INACTIVE');
    // Phase 6 sequencing fix: strataStatus flips to ACTIVE as soon as the
    // scheme is confirmed (decoupled from Property.status, which stays
    // INACTIVE until actual activation) — see OnboardingSessionService.activate.
    expect(firstRes.body.property.strataStatus).toBe('ACTIVE');
    expect(firstRes.body.session.propertyId).toBe(firstRes.body.property.id);

    const propertyCountAfterFirst = await testPrisma.property.count({
      where: { organisationId: owner.organisationId },
    });
    expect(propertyCountAfterFirst).toBe(1);
    const spacesAfterFirst = await testPrisma.space.findMany({
      where: { propertyId: firstRes.body.property.id },
    });
    expect(spacesAfterFirst).toHaveLength(2);

    // Resubmitting with the real spaceIds this time (as the frontend would
    // after folding the first response back into its draft) must not
    // create a second property or duplicate lots.
    const secondBody = {
      ...confirmBody,
      lots: spacesAfterFirst.map((s) => ({
        kind: 'existing',
        spaceId: s.id,
        lotNumber: s.lotNumber,
        unitsOfEntitlement: Number(s.entitlementValue),
      })),
    };
    const secondRes = await request(app)
      .post(`/api/v1/onboarding-sessions/${session.id}/confirm-scheme`)
      .set(authHeader(owner.accessToken))
      .send(secondBody);
    expect(secondRes.status).toBe(200);
    expect(secondRes.body.property.id).toBe(firstRes.body.property.id);

    const propertyCountAfterSecond = await testPrisma.property.count({
      where: { organisationId: owner.organisationId },
    });
    expect(propertyCountAfterSecond).toBe(1);
    const spacesAfterSecond = await testPrisma.space.findMany({
      where: { propertyId: firstRes.body.property.id },
    });
    expect(spacesAfterSecond).toHaveLength(2);

    // Phase 6 sequencing fix: strataStatus was already flipped ACTIVE by
    // the first confirm-scheme call; completeSetup() is idempotent, so
    // resubmitting (even with an identical lot list) leaves it ACTIVE,
    // never erroring or duplicating.
    expect(secondRes.body.property.strataStatus).toBe('ACTIVE');
  });

  it('two truly concurrent confirm-scheme calls for the same session create exactly one property', async () => {
    const owner = await registerAuOrg();
    const session = await createSession(owner.accessToken);

    const confirmBody = {
      name: 'Race Condition Towers',
      code: `RACE-${Math.random().toString(36).slice(2)}`,
      addressLine1: '1 Race St',
      city: 'Sydney',
      country: 'Australia',
      propertyType: 'RESIDENTIAL',
      lots: [{ kind: 'new', name: 'Lot 1', code: 'LOT-1', spaceType: 'APARTMENT', unitsOfEntitlement: 100 }],
    };
    // Each concurrent call sends a distinct property `code` (the DB-level
    // uniqueness check inside PropertiesService.create would otherwise
    // itself serialise the two calls, masking whether the session-level
    // claim logic is what's actually doing the work).
    const [resA, resB] = await Promise.all([
      request(app)
        .post(`/api/v1/onboarding-sessions/${session.id}/confirm-scheme`)
        .set(authHeader(owner.accessToken))
        .send({ ...confirmBody, code: `${confirmBody.code}-A` }),
      request(app)
        .post(`/api/v1/onboarding-sessions/${session.id}/confirm-scheme`)
        .set(authHeader(owner.accessToken))
        .send({ ...confirmBody, code: `${confirmBody.code}-B` }),
    ]);

    // Both calls submit the exact same lot code (a realistic double-click/
    // multi-tab duplicate submission) — exactly one of them wins the
    // whole sequence (property claimed + lot created); the other safely
    // loses with a clean 409 (duplicate lot code) rather than a crash or
    // a silently duplicated lot. Which one wins is unpredictable — what
    // must hold is that there's exactly one winner, agreeing on exactly
    // one property, never two.
    const statuses = [resA.status, resB.status].sort();
    expect(statuses).toEqual([200, 409]);
    const winner = resA.status === 200 ? resA : resB;

    const sessionAfter = await testPrisma.onboardingSession.findUniqueOrThrow({
      where: { id: session.id },
    });
    expect(sessionAfter.propertyId).toBe(winner.body.property.id);

    const spacesForWinner = await testPrisma.space.findMany({
      where: { propertyId: winner.body.property.id },
    });
    expect(spacesForWinner).toHaveLength(1);
  });
});

describe('OnboardingPromotionService — People & Ownership', () => {
  async function confirmSimpleScheme(accessToken: string, sessionId: string) {
    const res = await request(app)
      .post(`/api/v1/onboarding-sessions/${sessionId}/confirm-scheme`)
      .set(authHeader(accessToken))
      .send({
        name: 'Test Scheme',
        code: `TEST-${Math.random().toString(36).slice(2)}`,
        addressLine1: '1 Test St',
        city: 'Sydney',
        country: 'Australia',
        propertyType: 'RESIDENTIAL',
        lots: [
          { kind: 'new', name: 'Lot 1', code: 'LOT-1', spaceType: 'APARTMENT', lotNumber: '1', unitsOfEntitlement: 500 },
          { kind: 'new', name: 'Lot 2', code: 'LOT-2', spaceType: 'APARTMENT', lotNumber: '2', unitsOfEntitlement: 500 },
        ],
      });
    expect(res.status).toBe(200);
    return res.body as { property: { id: string }; session: { id: string } };
  }

  it('rejects the people draft/confirm before the scheme has been confirmed', async () => {
    const owner = await registerAuOrg();
    const session = await createSession(owner.accessToken);

    const draftRes = await request(app)
      .get(`/api/v1/onboarding-sessions/${session.id}/people-draft`)
      .set(authHeader(owner.accessToken));
    expect(draftRes.status).toBe(409);
  });

  it('creates owners (including a joint-ownership lot and an owner with no email), and ends an owner removed from a later resubmission', async () => {
    const owner = await registerAuOrg();
    const session = await createSession(owner.accessToken);
    const { property } = await confirmSimpleScheme(owner.accessToken, session.id);

    const spaces = await testPrisma.space.findMany({ where: { propertyId: property.id } });
    const lot1 = spaces.find((s) => s.lotNumber === '1')!;
    const lot2 = spaces.find((s) => s.lotNumber === '2')!;

    const confirmRes = await request(app)
      .post(`/api/v1/onboarding-sessions/${session.id}/confirm-people`)
      .set(authHeader(owner.accessToken))
      .send({
        owners: [
          { firstName: 'Alice', lastName: 'Owner', email: 'alice@example.com', spaceId: lot1.id, ownershipSharePercent: 60 },
          { firstName: 'Bob', lastName: 'Owner', email: 'bob@example.com', spaceId: lot1.id, ownershipSharePercent: 40 },
          { firstName: 'Carol', lastName: 'NoEmail', spaceId: lot2.id },
        ],
      });
    expect(confirmRes.status).toBe(200);
    expect(confirmRes.body.memberships).toHaveLength(3);

    const carolMembership = confirmRes.body.memberships.find(
      (m: { contact: { firstName: string } }) => m.contact.firstName === 'Carol',
    );
    expect(carolMembership.contact.email).toBeNull();

    const activeOwners = await testPrisma.propertyMembership.findMany({
      where: { propertyId: property.id, role: 'OWNER', status: 'ACTIVE' },
    });
    expect(activeOwners).toHaveLength(3);

    // Resubmit without Bob — he must be ended (soft), never hard-deleted.
    const secondConfirm = await request(app)
      .post(`/api/v1/onboarding-sessions/${session.id}/confirm-people`)
      .set(authHeader(owner.accessToken))
      .send({
        owners: [
          { firstName: 'Alice', lastName: 'Owner', email: 'alice@example.com', spaceId: lot1.id, ownershipSharePercent: 60 },
          { firstName: 'Carol', lastName: 'NoEmail', spaceId: lot2.id },
        ],
      });
    expect(secondConfirm.status).toBe(200);

    const bobMembership = await testPrisma.propertyMembership.findFirst({
      where: { propertyId: property.id, contact: { firstName: 'Bob' } },
    });
    expect(bobMembership?.status).toBe('ENDED');
    expect(bobMembership?.endDate).not.toBeNull();

    const stillActiveOwners = await testPrisma.propertyMembership.findMany({
      where: { propertyId: property.id, role: 'OWNER', status: 'ACTIVE' },
    });
    expect(stillActiveOwners).toHaveLength(2);
  });

  it('rejects known ownership shares that already exceed 100%, even while another owner on the same lot has no share recorded', async () => {
    const owner = await registerAuOrg();
    const session = await createSession(owner.accessToken);
    const { property } = await confirmSimpleScheme(owner.accessToken, session.id);
    const lot1 = await testPrisma.space.findFirstOrThrow({ where: { propertyId: property.id, lotNumber: '1' } });

    const res = await request(app)
      .post(`/api/v1/onboarding-sessions/${session.id}/confirm-people`)
      .set(authHeader(owner.accessToken))
      .send({
        owners: [
          { firstName: 'Alice', lastName: 'Owner', email: 'alice@example.com', spaceId: lot1.id, ownershipSharePercent: 70 },
          { firstName: 'Dave', lastName: 'Unknown', email: 'dave@example.com', spaceId: lot1.id, ownershipSharePercent: 60 },
          // A third owner with NO share recorded must not make the above
          // 70+60 overflow "unverifiable" — it's already invalid on its own.
          { firstName: 'Eve', lastName: 'Mystery', email: 'eve@example.com', spaceId: lot1.id },
        ],
      });

    expect(res.status).toBe(422);
  });

  it('does not duplicate an email-less owner on a resubmission that corrects an earlier rejected request', async () => {
    const owner = await registerAuOrg();
    const session = await createSession(owner.accessToken);
    const { property } = await confirmSimpleScheme(owner.accessToken, session.id);
    const lot1 = await testPrisma.space.findFirstOrThrow({ where: { propertyId: property.id, lotNumber: '1' } });

    // The first request is itself invalid (160% total) — it fails, but
    // only after Jane and John were already upserted earlier in the loop
    // (confirmPeople processes owners sequentially, not inside one outer
    // transaction, per the "resumable" rather than fully-atomic design).
    const firstAttempt = await request(app)
      .post(`/api/v1/onboarding-sessions/${session.id}/confirm-people`)
      .set(authHeader(owner.accessToken))
      .send({
        owners: [
          { firstName: 'Jane', lastName: 'Doe', spaceId: lot1.id, ownershipSharePercent: 60 },
          { firstName: 'John', lastName: 'Smith', email: 'john.smith@example.com', spaceId: lot1.id, ownershipSharePercent: 40 },
          { firstName: 'Pat', lastName: 'Lee', spaceId: lot1.id, ownershipSharePercent: 60 },
        ],
      });
    expect(firstAttempt.status).toBe(422);

    // Retry with the corrected (valid) owner list — Jane has no email, so
    // the only way to recognise she's the SAME person as before is by
    // (spaceId, name); without that, this resubmission would create a
    // second "Jane Doe" contact/membership instead of reusing the first.
    const retry = await request(app)
      .post(`/api/v1/onboarding-sessions/${session.id}/confirm-people`)
      .set(authHeader(owner.accessToken))
      .send({
        owners: [
          { firstName: 'Jane', lastName: 'Doe', spaceId: lot1.id, ownershipSharePercent: 60 },
          { firstName: 'John', lastName: 'Smith', email: 'john.smith@example.com', spaceId: lot1.id, ownershipSharePercent: 40 },
        ],
      });
    expect(retry.status).toBe(200);

    const activeOwners = await testPrisma.propertyMembership.findMany({
      where: { propertyId: property.id, spaceId: lot1.id, role: 'OWNER', status: 'ACTIVE' },
      include: { contact: true },
    });
    expect(activeOwners).toHaveLength(2);
    const janeContacts = new Set(
      activeOwners.filter((m) => m.contact.firstName === 'Jane').map((m) => m.contactId),
    );
    expect(janeContacts.size).toBe(1);
  });
});

describe('StrataService.removeLot', () => {
  it('removes a lot with zero dependents, and rejects one that already has an owner', async () => {
    const owner = await registerAuOrg();
    const session = await createSession(owner.accessToken);
    const confirmRes = await request(app)
      .post(`/api/v1/onboarding-sessions/${session.id}/confirm-scheme`)
      .set(authHeader(owner.accessToken))
      .send({
        name: 'Removable Lots Scheme',
        code: `REMOVE-${Math.random().toString(36).slice(2)}`,
        addressLine1: '1 Remove St',
        city: 'Sydney',
        country: 'Australia',
        propertyType: 'RESIDENTIAL',
        lots: [
          { kind: 'new', name: 'Lot 1', code: 'LOT-1', spaceType: 'APARTMENT', lotNumber: '1', unitsOfEntitlement: 500 },
          { kind: 'new', name: 'Lot 2 (mistake)', code: 'LOT-2', spaceType: 'APARTMENT', lotNumber: '2', unitsOfEntitlement: 500 },
        ],
      });
    const propertyId = confirmRes.body.property.id as string;
    const spaces = await testPrisma.space.findMany({ where: { propertyId } });
    const lot1 = spaces.find((s) => s.lotNumber === '1')!;
    const lot2 = spaces.find((s) => s.lotNumber === '2')!;

    await request(app)
      .post(`/api/v1/onboarding-sessions/${session.id}/confirm-people`)
      .set(authHeader(owner.accessToken))
      .send({ owners: [{ firstName: 'Alice', lastName: 'Owner', email: 'alice@example.com', spaceId: lot1.id }] });

    const blockedRes = await request(app)
      .delete(`/api/v1/properties/${propertyId}/strata/lots/${lot1.id}`)
      .set(authHeader(owner.accessToken));
    expect(blockedRes.status).toBe(409);
    expect(await testPrisma.space.findUnique({ where: { id: lot1.id } })).not.toBeNull();

    const removedRes = await request(app)
      .delete(`/api/v1/properties/${propertyId}/strata/lots/${lot2.id}`)
      .set(authHeader(owner.accessToken));
    expect(removedRes.status).toBe(204);
    expect(await testPrisma.space.findUnique({ where: { id: lot2.id } })).toBeNull();
  });
});

describe('Operational isolation of a draft onboarding property', () => {
  it('excludes a freshly confirmed scheme from the properties list and blocks a maintenance request against it', async () => {
    const owner = await registerAuOrg();
    const session = await createSession(owner.accessToken);
    const confirmRes = await request(app)
      .post(`/api/v1/onboarding-sessions/${session.id}/confirm-scheme`)
      .set(authHeader(owner.accessToken))
      .send({
        name: 'Isolated Scheme',
        code: `ISO-${Math.random().toString(36).slice(2)}`,
        addressLine1: '1 Isolated St',
        city: 'Sydney',
        country: 'Australia',
        propertyType: 'RESIDENTIAL',
        lots: [{ kind: 'new', name: 'Lot 1', code: 'LOT-1', spaceType: 'APARTMENT', unitsOfEntitlement: 100 }],
      });
    const propertyId = confirmRes.body.property.id as string;

    const listRes = await request(app)
      .get('/api/v1/properties')
      .set(authHeader(owner.accessToken));
    expect(listRes.body.items.map((p: { id: string }) => p.id)).not.toContain(propertyId);

    const getByIdRes = await request(app)
      .get(`/api/v1/properties/${propertyId}`)
      .set(authHeader(owner.accessToken));
    expect(getByIdRes.status).toBe(404);

    const maintenanceRes = await request(app)
      .post('/api/v1/maintenance-requests')
      .set(authHeader(owner.accessToken))
      .send({
        propertyId,
        title: 'Should never be allowed',
        description: 'This property is still mid-onboarding',
        category: 'OTHER',
        priority: 'LOW',
      });
    expect(maintenanceRes.status).toBe(404);
  });
});
