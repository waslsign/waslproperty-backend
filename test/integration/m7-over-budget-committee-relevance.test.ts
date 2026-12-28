import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * M7 B1 — design §23.2: an APPROVED committee decision only authorises an
 * over-budget issuance when it relates to the CURRENT over-budget position
 * (same governing quote terms, same budget line, and a current shortfall no
 * larger than the one the committee saw). The committee pack/request are
 * seeded directly (the committee flow itself is covered by the committee
 * suites); everything else runs through the real issuance route.
 */

vi.mock('../../src/lib/s3.js', () => ({
  putObjectBytes: vi.fn().mockResolvedValue(undefined),
  deleteObjectBestEffort: vi.fn().mockResolvedValue(true),
  presignGet: vi.fn(async (key: string) => `https://s3.example.com/${key}?download=1`),
  presignPut: vi.fn(async (key: string) => `https://s3.example.com/${key}?upload=1`),
}));

import { createApp } from '../../src/app.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import { CONFIRMED, commitmentFor, configurePolicy, issue, standardSetup } from '../helpers/m7-fixtures.js';

const app = createApp();

type Ctx = Awaited<ReturnType<typeof standardSetup>>;

/** Seeds an APPROVED quote-subject committee request whose pack saw
 * `packAvailable` available on the work order's budget line. */
async function seedApprovedCommittee(ctx: Ctx, options: { packAvailable: string; quoteAmount?: string; quoteId?: string; lineId?: string }) {
  const pack = await testPrisma.committeeSubmissionPack.create({
    data: {
      organisationId: ctx.organisationId,
      propertyId: ctx.property.id,
      maintenanceRequestId: ctx.maintenanceRequestId,
      version: 1,
      scopeDescription: 'Lift repair',
      financialAllocationSnapshot: { financialFundId: ctx.administrationFundId, financialBudgetLineId: options.lineId ?? ctx.lineId },
      budgetAvailabilitySnapshot: { planned: '50000.00', actual: '0.00', committed: '0.00', available: options.packAvailable },
      quotesSnapshot: [{ quoteId: options.quoteId ?? ctx.quoteId, contractorId: ctx.contractorId, amount: options.quoteAmount ?? '8000.00', currencyCode: 'AUD' }],
      selectedQuoteId: options.quoteId ?? ctx.quoteId,
      propertyAndLocationSnapshot: {},
      preparedByUserId: ctx.userId,
    },
  });
  return testPrisma.committeeApprovalRequest.create({
    data: {
      organisationId: ctx.organisationId,
      propertyId: ctx.property.id,
      maintenanceRequestId: ctx.maintenanceRequestId,
      submissionPackId: pack.id,
      status: 'APPROVED',
      outcome: 'QUOTE_APPROVED',
      requiredApprovalCount: 1,
      approvalPolicySnapshot: {},
      createdByUserId: ctx.userId,
      decidedAt: new Date(),
    },
  });
}

async function overBudgetScenario(planned: number) {
  const ctx = await standardSetup(app, { plannedAmount: 50000, amount: 8000 });
  await configurePolicy(app, ctx.accessToken, [{ maxAmount: null, workflowMode: 'NONE', overBudgetRequiresCommittee: true }]);
  await testPrisma.financialBudgetLine.update({ where: { id: ctx.lineId }, data: { plannedAmount: planned } });
  return ctx;
}

const issueWithOverride = (ctx: Ctx) => issue(app, ctx.accessToken, ctx.workOrderId, { ...CONFIRMED, overrideReason: 'Committee approved the overspend' });

async function expectNotIssued(ctx: Ctx) {
  expect((await testPrisma.workOrder.findUniqueOrThrow({ where: { id: ctx.workOrderId } })).status).toBe('READY');
  expect(await commitmentFor(ctx.workOrderId)).toBeNull();
}

describe('M7 B1 — over-budget committee approval relevance (§23.2)', () => {
  beforeEach(async () => {
    await resetDb();
    vi.clearAllMocks();
  });

  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('refuses (STALE) when the committee approved the quote while it was within budget and it is now over', async () => {
    const ctx = await overBudgetScenario(5000);
    const committee = await seedApprovedCommittee(ctx, { packAvailable: '50000.00' });
    const res = await issueWithOverride(ctx);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('OVER_BUDGET_COMMITTEE_APPROVAL_STALE');
    expect(res.body.error.details).toEqual({ committeeRequestId: committee.id, packShortfall: '0.00', currentShortfall: '3000.00' });
    await expectNotIssued(ctx);
  });

  it('issues when the committee approved a 2,000 overspend and the current shortfall is 1,500', async () => {
    const ctx = await overBudgetScenario(6500);
    await seedApprovedCommittee(ctx, { packAvailable: '6000.00' });
    const res = await issueWithOverride(ctx);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await commitmentFor(ctx.workOrderId))!.committedAmount.toFixed(2)).toBe('8000.00');
  });

  it('refuses (STALE) when the committee approved a 2,000 overspend and the current shortfall is 2,500', async () => {
    const ctx = await overBudgetScenario(5500);
    await seedApprovedCommittee(ctx, { packAvailable: '6000.00' });
    const res = await issueWithOverride(ctx);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('OVER_BUDGET_COMMITTEE_APPROVAL_STALE');
    expect(res.body.error.details).toMatchObject({ packShortfall: '2000.00', currentShortfall: '2500.00' });
    await expectNotIssued(ctx);
  });

  it('refuses when the approval was for different quote terms (another revision or amount) or another budget line', async () => {
    const ctx = await overBudgetScenario(6500);
    // Approval of an earlier revision: the pack selected another quote, so
    // there is no approval of the governing quote at all.
    const other = await testPrisma.contractorQuote.findUniqueOrThrow({ where: { id: ctx.quoteId } });
    const earlier = await testPrisma.contractorQuote.create({
      data: {
        organisationId: other.organisationId,
        workOrderId: null,
        contractorId: other.contractorId,
        amount: other.amount,
        currencyCode: other.currencyCode,
        status: 'REJECTED',
      },
    });
    await seedApprovedCommittee(ctx, { packAvailable: '6000.00', quoteId: earlier.id });
    const differentRevision = await issueWithOverride(ctx);
    expect(differentRevision.status).toBe(409);
    expect(differentRevision.body.error.code).toBe('OVER_BUDGET_REQUIRES_COMMITTEE');

    // Same quote id but the pack saw different terms.
    await testPrisma.committeeApprovalRequest.deleteMany({});
    await testPrisma.committeeSubmissionPack.deleteMany({});
    await seedApprovedCommittee(ctx, { packAvailable: '6000.00', quoteAmount: '7000.00' });
    const differentTerms = await issueWithOverride(ctx);
    expect(differentTerms.status).toBe(409);
    expect(differentTerms.body.error.code).toBe('OVER_BUDGET_COMMITTEE_APPROVAL_STALE');

    // Same terms, but the committee saw another budget line.
    await testPrisma.committeeApprovalRequest.deleteMany({});
    await testPrisma.committeeSubmissionPack.deleteMany({});
    await seedApprovedCommittee(ctx, { packAvailable: '6000.00', lineId: 'another-line' });
    const otherLine = await issueWithOverride(ctx);
    expect(otherLine.status).toBe(409);
    expect(otherLine.body.error.code).toBe('OVER_BUDGET_COMMITTEE_APPROVAL_STALE');
    await expectNotIssued(ctx);
  });
});
