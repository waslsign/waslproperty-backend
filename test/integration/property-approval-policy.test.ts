import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import { authHeader, registerTestUser, residentAccessToken } from '../helpers/auth.js';
import { ApprovalPolicyService } from '../../src/modules/approval-policy/approval-policy.service.js';

/**
 * M3 — PropertyApprovalPolicy / CommitteeApprovalPolicy routes (HTTP level)
 * and ApprovalPolicyService.resolveWithPolicyContext's precedence/merge
 * algorithm (direct service level, against the full matrix in the M3
 * architecture design doc §5.2) — deliberately tested before any caller is
 * wired onto it, per the design doc's own sequencing note (§17 step 4).
 */

const app = createApp();

function validProperty(overrides: Partial<{ code: string }> = {}) {
  return {
    name: 'Marina Heights',
    code: overrides.code ?? `MARINA-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    addressLine1: '1 Marina Blvd',
    city: 'Dubai',
    country: 'UAE',
    propertyType: 'MIXED_USE',
  };
}

async function createProperty(accessToken: string) {
  const res = await request(app).post('/api/v1/properties').set(authHeader(accessToken)).send(validProperty());
  expect(res.status).toBe(201);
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
  };
}

describe('M3: property approval policy & committee approval policy routes', () => {
  beforeEach(async () => {
    await resetDb();
  });

  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('OWNER can configure, read, and disable a property approval policy', async () => {
    const owner = await registerTestUser(app);
    const propertyId = await createProperty(owner.accessToken);

    const putRes = await request(app)
      .put(`/api/v1/properties/${propertyId}/approval-policy`)
      .set(authHeader(owner.accessToken))
      .send({
        currencyCode: 'AED',
        enabled: true,
        rules: [
          { maxAmount: 2000, workflowMode: 'APPROVAL_ONLY', requiresCommittee: false },
          {
            maxAmount: null,
            workflowMode: 'APPROVAL_ONLY',
            requiresCommittee: true,
            requiredApprovalCount: 2,
          },
        ],
      });
    expect(putRes.status).toBe(200);
    expect(putRes.body.rules).toHaveLength(2);
    expect(putRes.body.rules[1].requiresCommittee).toBe(true);
    expect(putRes.body.rules[1].requiredApprovalCount).toBe(2);

    const getRes = await request(app)
      .get(`/api/v1/properties/${propertyId}/approval-policy`)
      .set(authHeader(owner.accessToken));
    expect(getRes.status).toBe(200);
    expect(getRes.body.enabled).toBe(true);

    const disableRes = await request(app)
      .post(`/api/v1/properties/${propertyId}/approval-policy/disable`)
      .set(authHeader(owner.accessToken));
    expect(disableRes.status).toBe(200);
    expect(disableRes.body.enabled).toBe(false);
  });

  it('OWNER can configure and read committee approval policy settings', async () => {
    const owner = await registerTestUser(app);
    const propertyId = await createProperty(owner.accessToken);

    const putRes = await request(app)
      .put(`/api/v1/properties/${propertyId}/committee-approval-policy`)
      .set(authHeader(owner.accessToken))
      .send({
        enabled: true,
        defaultRequiredApprovalCount: 3,
        requestExpiryDays: 10,
        emergencyRatificationGraceDays: 5,
      });
    expect(putRes.status).toBe(200);
    expect(putRes.body.defaultRequiredApprovalCount).toBe(3);

    const getRes = await request(app)
      .get(`/api/v1/properties/${propertyId}/committee-approval-policy`)
      .set(authHeader(owner.accessToken));
    expect(getRes.status).toBe(200);
    expect(getRes.body.requestExpiryDays).toBe(10);
  });

  it('a committee member (strata.view only) can read but not write either policy', async () => {
    const owner = await registerTestUser(app);
    const propertyId = await createProperty(owner.accessToken);
    const person = await addPropertyPerson(owner.accessToken, propertyId, 'COMMITTEE_MEMBER');
    const token = residentAccessToken(person.userId, owner.organisationId, person.contactId);

    const getRes = await request(app)
      .get(`/api/v1/properties/${propertyId}/approval-policy`)
      .set(authHeader(token));
    expect(getRes.status).toBe(200);

    const putRes = await request(app)
      .put(`/api/v1/properties/${propertyId}/approval-policy`)
      .set(authHeader(token))
      .send({ currencyCode: 'AED', enabled: true, rules: [{ maxAmount: null, workflowMode: 'NONE' }] });
    expect(putRes.status).toBe(403);

    const putCommitteeRes = await request(app)
      .put(`/api/v1/properties/${propertyId}/committee-approval-policy`)
      .set(authHeader(token))
      .send({ enabled: true, defaultRequiredApprovalCount: 1, requestExpiryDays: 14, emergencyRatificationGraceDays: 7 });
    expect(putCommitteeRes.status).toBe(403);
  });

  it('rejects a property approval policy for a property outside the caller\'s organisation', async () => {
    const orgA = await registerTestUser(app);
    const orgB = await registerTestUser(app);
    const propertyId = await createProperty(orgA.accessToken);

    const res = await request(app)
      .put(`/api/v1/properties/${propertyId}/approval-policy`)
      .set(authHeader(orgB.accessToken))
      .send({ currencyCode: 'AED', enabled: true, rules: [{ maxAmount: null, workflowMode: 'NONE' }] });
    expect(res.status).toBe(404);
  });
});

describe('M3: ApprovalPolicyService.resolveWithPolicyContext — precedence and merge', () => {
  beforeEach(async () => {
    await resetDb();
  });

  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  const service = new ApprovalPolicyService(testPrisma);

  async function seedOrgAndProperty() {
    const owner = await registerTestUser(testApp());
    return owner;
  }

  function testApp() {
    return app;
  }

  async function createPropertyRaw(organisationId: string) {
    return testPrisma.property.create({
      data: {
        organisationId,
        name: 'Test Scheme',
        code: `SCHEME-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        addressLine1: '1 Test St',
        city: 'Dubai',
        country: 'UAE',
        propertyType: 'MIXED_USE',
        publicReference: `REF-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      },
    });
  }

  async function seedOrgPolicy(
    organisationId: string,
    actorUserId: string,
    rules: Array<{
      minAmount: string;
      maxAmount: string | null;
      workflowMode: 'NONE' | 'APPROVAL_ONLY' | 'SIGNATURE_ONLY' | 'APPROVAL_THEN_SIGNATURE';
      requiresCommittee?: boolean;
      requiredApprovalCount?: number | null;
      delegatedAuthorityLimit?: string | null;
      emergencyBypassAllowed?: boolean;
      overBudgetRequiresCommittee?: boolean;
    }>,
    currencyCode = 'AED',
  ) {
    const policy = await testPrisma.organisationApprovalPolicy.create({
      data: { organisationId, currencyCode, enabled: true, createdByUserId: actorUserId },
    });
    await testPrisma.approvalPolicyRule.createMany({
      data: rules.map((r) => ({
        organisationId,
        policyId: policy.id,
        minAmount: r.minAmount,
        maxAmount: r.maxAmount,
        workflowMode: r.workflowMode,
        requiresCommittee: r.requiresCommittee ?? false,
        requiredApprovalCount: r.requiredApprovalCount ?? null,
        delegatedAuthorityLimit: r.delegatedAuthorityLimit ?? null,
        emergencyBypassAllowed: r.emergencyBypassAllowed ?? false,
        overBudgetRequiresCommittee: r.overBudgetRequiresCommittee ?? false,
      })),
    });
    return policy;
  }

  async function seedPropertyPolicy(
    organisationId: string,
    propertyId: string,
    actorUserId: string,
    rules: Array<{
      minAmount: string;
      maxAmount: string | null;
      workflowMode: 'NONE' | 'APPROVAL_ONLY' | 'SIGNATURE_ONLY' | 'APPROVAL_THEN_SIGNATURE';
      requiresCommittee?: boolean;
      requiredApprovalCount?: number | null;
      delegatedAuthorityLimit?: string | null;
      emergencyBypassAllowed?: boolean;
      overBudgetRequiresCommittee?: boolean;
    }>,
    currencyCode = 'AED',
  ) {
    const policy = await testPrisma.propertyApprovalPolicy.create({
      data: { organisationId, propertyId, currencyCode, enabled: true, createdByUserId: actorUserId },
    });
    await testPrisma.propertyApprovalPolicyRule.createMany({
      data: rules.map((r) => ({
        organisationId,
        propertyId,
        policyId: policy.id,
        minAmount: r.minAmount,
        maxAmount: r.maxAmount,
        workflowMode: r.workflowMode,
        requiresCommittee: r.requiresCommittee ?? false,
        requiredApprovalCount: r.requiredApprovalCount ?? null,
        delegatedAuthorityLimit: r.delegatedAuthorityLimit ?? null,
        emergencyBypassAllowed: r.emergencyBypassAllowed ?? false,
        overBudgetRequiresCommittee: r.overBudgetRequiresCommittee ?? false,
      })),
    });
    return policy;
  }

  it('no policy at either level: unconstrained, committee never required', async () => {
    const owner = await seedOrgAndProperty();
    const property = await createPropertyRaw(owner.organisationId);

    const result = await service.resolveWithPolicyContext({
      organisationId: owner.organisationId,
      propertyId: property.id,
      amount: 5000,
      currencyCode: 'AED',
      procurementPath: 'REQUEST_QUOTES',
      isVariation: false,
    });

    expect(result.policyConfigured).toBe(false);
    expect(result.workflowMode).toBeNull();
    expect(result.committeeApprovalRequired).toBe(false);
    expect(result.requiredApprovalCount).toBeNull();
  });

  it('org-only policy: committee requirement flows through untouched by an absent property override', async () => {
    const owner = await seedOrgAndProperty();
    const property = await createPropertyRaw(owner.organisationId);
    await seedOrgPolicy(owner.organisationId, owner.userId, [
      { minAmount: '0.00', maxAmount: '1000.00', workflowMode: 'NONE' },
      {
        minAmount: '1000.01',
        maxAmount: null,
        workflowMode: 'APPROVAL_ONLY',
        requiresCommittee: true,
        requiredApprovalCount: 2,
      },
    ]);

    const result = await service.resolveWithPolicyContext({
      organisationId: owner.organisationId,
      propertyId: property.id,
      amount: 5000,
      currencyCode: 'AED',
      procurementPath: 'REQUEST_QUOTES',
      isVariation: false,
    });

    expect(result.workflowMode).toBe('APPROVAL_ONLY');
    expect(result.committeeApprovalRequired).toBe(true);
    expect(result.requiredApprovalCount).toBe(2);
    expect(result.organisationRuleId).not.toBeNull();
    expect(result.propertyRuleId).toBeNull();
  });

  it('property-only policy: resolved purely from the property band when no org policy exists', async () => {
    const owner = await seedOrgAndProperty();
    const property = await createPropertyRaw(owner.organisationId);
    await seedPropertyPolicy(owner.organisationId, property.id, owner.userId, [
      {
        minAmount: '0.00',
        maxAmount: null,
        workflowMode: 'SIGNATURE_ONLY',
        requiresCommittee: true,
        requiredApprovalCount: 1,
      },
    ]);

    const result = await service.resolveWithPolicyContext({
      organisationId: owner.organisationId,
      propertyId: property.id,
      amount: 500,
      currencyCode: 'AED',
      procurementPath: 'REQUEST_QUOTES',
      isVariation: false,
    });

    expect(result.workflowMode).toBe('SIGNATURE_ONLY');
    expect(result.committeeApprovalRequired).toBe(true);
    expect(result.propertyRuleId).not.toBeNull();
    expect(result.organisationRuleId).toBeNull();
  });

  it('requiresCommittee is OR: property mandates committee even though the org band does not', async () => {
    const owner = await seedOrgAndProperty();
    const property = await createPropertyRaw(owner.organisationId);
    await seedOrgPolicy(owner.organisationId, owner.userId, [
      { minAmount: '0.00', maxAmount: null, workflowMode: 'APPROVAL_ONLY', requiresCommittee: false },
    ]);
    await seedPropertyPolicy(owner.organisationId, property.id, owner.userId, [
      {
        minAmount: '0.00',
        maxAmount: null,
        workflowMode: 'APPROVAL_ONLY',
        requiresCommittee: true,
        requiredApprovalCount: 3,
      },
    ]);

    const result = await service.resolveWithPolicyContext({
      organisationId: owner.organisationId,
      propertyId: property.id,
      amount: 10000,
      currencyCode: 'AED',
      procurementPath: 'REQUEST_QUOTES',
      isVariation: false,
    });

    expect(result.committeeApprovalRequired).toBe(true);
    expect(result.requiredApprovalCount).toBe(3);
  });

  it('requiredApprovalCount falls back to CommitteeApprovalPolicy.defaultRequiredApprovalCount when both bands leave it null', async () => {
    const owner = await seedOrgAndProperty();
    const property = await createPropertyRaw(owner.organisationId);
    await seedOrgPolicy(owner.organisationId, owner.userId, [
      { minAmount: '0.00', maxAmount: null, workflowMode: 'APPROVAL_ONLY', requiresCommittee: true },
    ]);
    await testPrisma.committeeApprovalPolicy.create({
      data: {
        organisationId: owner.organisationId,
        propertyId: property.id,
        enabled: true,
        defaultRequiredApprovalCount: 4,
        createdByUserId: owner.userId,
      },
    });

    const result = await service.resolveWithPolicyContext({
      organisationId: owner.organisationId,
      propertyId: property.id,
      amount: 10000,
      currencyCode: 'AED',
      procurementPath: 'REQUEST_QUOTES',
      isVariation: false,
    });

    expect(result.committeeApprovalRequired).toBe(true);
    expect(result.requiredApprovalCount).toBe(4);
  });

  it('workflowMode: the stronger of two comparable modes wins (property stronger than org)', async () => {
    const owner = await seedOrgAndProperty();
    const property = await createPropertyRaw(owner.organisationId);
    await seedOrgPolicy(owner.organisationId, owner.userId, [
      { minAmount: '0.00', maxAmount: null, workflowMode: 'APPROVAL_ONLY' },
    ]);
    await seedPropertyPolicy(owner.organisationId, property.id, owner.userId, [
      { minAmount: '0.00', maxAmount: null, workflowMode: 'APPROVAL_THEN_SIGNATURE' },
    ]);

    const result = await service.resolveWithPolicyContext({
      organisationId: owner.organisationId,
      propertyId: property.id,
      amount: 100,
      currencyCode: 'AED',
      procurementPath: 'REQUEST_QUOTES',
      isVariation: false,
    });

    expect(result.workflowMode).toBe('APPROVAL_THEN_SIGNATURE');
  });

  it('workflowMode: incomparable modes (APPROVAL_ONLY vs SIGNATURE_ONLY) combine to APPROVAL_THEN_SIGNATURE, never dropping a gate', async () => {
    const owner = await seedOrgAndProperty();
    const property = await createPropertyRaw(owner.organisationId);
    await seedOrgPolicy(owner.organisationId, owner.userId, [
      { minAmount: '0.00', maxAmount: null, workflowMode: 'APPROVAL_ONLY' },
    ]);
    await seedPropertyPolicy(owner.organisationId, property.id, owner.userId, [
      { minAmount: '0.00', maxAmount: null, workflowMode: 'SIGNATURE_ONLY' },
    ]);

    const result = await service.resolveWithPolicyContext({
      organisationId: owner.organisationId,
      propertyId: property.id,
      amount: 100,
      currencyCode: 'AED',
      procurementPath: 'REQUEST_QUOTES',
      isVariation: false,
    });

    expect(result.workflowMode).toBe('APPROVAL_THEN_SIGNATURE');
  });

  it('delegated authority carve-out applies only when every committee-requiring side agrees the amount is within its own limit', async () => {
    const owner = await seedOrgAndProperty();
    const property = await createPropertyRaw(owner.organisationId);
    await seedOrgPolicy(owner.organisationId, owner.userId, [
      {
        minAmount: '0.00',
        maxAmount: null,
        workflowMode: 'APPROVAL_ONLY',
        requiresCommittee: true,
        delegatedAuthorityLimit: '3000.00',
      },
    ]);
    await seedPropertyPolicy(owner.organisationId, property.id, owner.userId, [
      {
        minAmount: '0.00',
        maxAmount: null,
        workflowMode: 'APPROVAL_ONLY',
        requiresCommittee: true,
        delegatedAuthorityLimit: '5000.00',
      },
    ]);

    const withinBoth = await service.resolveWithPolicyContext({
      organisationId: owner.organisationId,
      propertyId: property.id,
      amount: 2000,
      currencyCode: 'AED',
      procurementPath: 'REQUEST_QUOTES',
      isVariation: false,
    });
    expect(withinBoth.delegatedAuthorityApplies).toBe(true);
    expect(withinBoth.committeeApprovalRequired).toBe(false);

    // Within the property's own limit but over the org's own limit — the
    // org side itself required committee approval for this band and did
    // not agree to delegate at this amount, so the carve-out cannot apply
    // even though the property side would have allowed it.
    const overOrgLimitOnly = await service.resolveWithPolicyContext({
      organisationId: owner.organisationId,
      propertyId: property.id,
      amount: 4000,
      currencyCode: 'AED',
      procurementPath: 'REQUEST_QUOTES',
      isVariation: false,
    });
    expect(overOrgLimitOnly.delegatedAuthorityApplies).toBe(false);
    expect(overOrgLimitOnly.committeeApprovalRequired).toBe(true);
  });

  it('delegated authority never applies when a committee-requiring side has no limit configured at all', async () => {
    const owner = await seedOrgAndProperty();
    const property = await createPropertyRaw(owner.organisationId);
    await seedOrgPolicy(owner.organisationId, owner.userId, [
      {
        minAmount: '0.00',
        maxAmount: null,
        workflowMode: 'APPROVAL_ONLY',
        requiresCommittee: true,
        delegatedAuthorityLimit: null,
      },
    ]);

    const result = await service.resolveWithPolicyContext({
      organisationId: owner.organisationId,
      propertyId: property.id,
      amount: 1,
      currencyCode: 'AED',
      procurementPath: 'REQUEST_QUOTES',
      isVariation: false,
    });

    expect(result.delegatedAuthorityApplies).toBe(false);
    expect(result.committeeApprovalRequired).toBe(true);
  });

  it('emergencyBypassAllowed is AND: one level disallowing it blocks the bypass even if the other allows it', async () => {
    const owner = await seedOrgAndProperty();
    const property = await createPropertyRaw(owner.organisationId);
    await seedOrgPolicy(owner.organisationId, owner.userId, [
      {
        minAmount: '0.00',
        maxAmount: null,
        workflowMode: 'APPROVAL_ONLY',
        requiresCommittee: true,
        emergencyBypassAllowed: true,
      },
    ]);
    await seedPropertyPolicy(owner.organisationId, property.id, owner.userId, [
      {
        minAmount: '0.00',
        maxAmount: null,
        workflowMode: 'APPROVAL_ONLY',
        requiresCommittee: true,
        emergencyBypassAllowed: false,
      },
    ]);

    const result = await service.resolveWithPolicyContext({
      organisationId: owner.organisationId,
      propertyId: property.id,
      amount: 1000,
      currencyCode: 'AED',
      procurementPath: 'EMERGENCY_WORK',
      isVariation: false,
    });

    expect(result.committeeApprovalRequired).toBe(true);
    expect(result.emergencyBypassApplied).toBe(false);
  });

  it('emergencyBypassAllowed: an unconfigured property side defers entirely to the org side', async () => {
    const owner = await seedOrgAndProperty();
    const property = await createPropertyRaw(owner.organisationId);
    await seedOrgPolicy(owner.organisationId, owner.userId, [
      {
        minAmount: '0.00',
        maxAmount: null,
        workflowMode: 'APPROVAL_ONLY',
        requiresCommittee: true,
        emergencyBypassAllowed: true,
      },
    ]);

    const result = await service.resolveWithPolicyContext({
      organisationId: owner.organisationId,
      propertyId: property.id,
      amount: 1000,
      currencyCode: 'AED',
      procurementPath: 'EMERGENCY_WORK',
      isVariation: false,
    });

    expect(result.committeeApprovalRequired).toBe(true);
    expect(result.emergencyBypassApplied).toBe(true);
  });

  it('overBudgetRequiresCommittee forces committee approval on top of an otherwise-unconstrained band, as an unconditional OR', async () => {
    const owner = await seedOrgAndProperty();
    const property = await createPropertyRaw(owner.organisationId);
    await seedOrgPolicy(owner.organisationId, owner.userId, [
      {
        minAmount: '0.00',
        maxAmount: null,
        workflowMode: 'NONE',
        requiresCommittee: false,
        overBudgetRequiresCommittee: true,
      },
    ]);

    const inBudget = await service.resolveWithPolicyContext({
      organisationId: owner.organisationId,
      propertyId: property.id,
      amount: 100,
      currencyCode: 'AED',
      procurementPath: 'REQUEST_QUOTES',
      isVariation: false,
      budgetImpact: { available: '500.00', wouldGoNegative: false },
    });
    expect(inBudget.committeeApprovalRequired).toBe(false);

    const overBudget = await service.resolveWithPolicyContext({
      organisationId: owner.organisationId,
      propertyId: property.id,
      amount: 600,
      currencyCode: 'AED',
      procurementPath: 'REQUEST_QUOTES',
      isVariation: false,
      budgetImpact: { available: '500.00', wouldGoNegative: true },
    });
    expect(overBudget.committeeApprovalRequired).toBe(true);
    expect(overBudget.overBudgetTriggeredCommittee).toBe(true);
    // Not suppressible by delegated authority — the budget-impact check is
    // an unconditional OR on top of the amount-band outcome (§5.2).
    expect(overBudget.delegatedAuthorityApplies).toBe(false);
  });

  it('a currency mismatch at the org level leaves that side unconstrained, never silently coerced', async () => {
    const owner = await seedOrgAndProperty();
    const property = await createPropertyRaw(owner.organisationId);
    await seedOrgPolicy(
      owner.organisationId,
      owner.userId,
      [{ minAmount: '0.00', maxAmount: null, workflowMode: 'APPROVAL_THEN_SIGNATURE', requiresCommittee: true }],
      'USD',
    );

    const result = await service.resolveWithPolicyContext({
      organisationId: owner.organisationId,
      propertyId: property.id,
      amount: 100,
      currencyCode: 'AED',
      procurementPath: 'REQUEST_QUOTES',
      isVariation: false,
    });

    expect(result.currencyMismatch).toBe(true);
    expect(result.workflowMode).toBeNull();
    expect(result.committeeApprovalRequired).toBe(false);
  });
});
