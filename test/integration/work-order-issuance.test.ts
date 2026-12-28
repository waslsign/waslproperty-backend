import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * M6 — Formal Work Order Issuance and Financial Commitments. Setup
 * mirrors purchase-commitments.test.ts's scheme/budget shape (same
 * createActiveScheme/createBudgetWithLine helpers, duplicated here per
 * this codebase's existing per-file self-containment convention — see
 * e.g. quotes.test.ts/purchase-commitments.test.ts both redefining
 * `validProperty` independently) plus a real quote-approval-to-READY
 * path (not the "free work order" shortcut purchase-commitments.test.ts
 * uses), since issuance specifically needs a governing quote to exist.
 */

const { sendMock, suppressedMock, putObjectBytesMock, presignGetMock } = vi.hoisted(() => ({
  sendMock: vi.fn().mockResolvedValue({}),
  // NODE_ENV=test always suppresses real email; the mocked send stands in
  // for the provider, so by default the suite exercises the "real send"
  // branch and opts into the kill-switch branch explicitly.
  suppressedMock: vi.fn(() => false),
  putObjectBytesMock: vi.fn().mockResolvedValue(undefined),
  presignGetMock: vi.fn(async (key: string) => `https://s3.example.com/${key}?download=1`),
}));

vi.mock('../../src/lib/email.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/email.js')>();
  return { ...actual, emailService: { send: sendMock }, isEmailSendSuppressed: suppressedMock };
});

vi.mock('../../src/lib/s3.js', () => ({
  putObjectBytes: putObjectBytesMock,
  deleteObjectBestEffort: vi.fn().mockResolvedValue(true),
  presignGet: presignGetMock,
  presignPut: vi.fn(async (key: string) => `https://s3.example.com/${key}?upload=1`),
}));

import { Prisma } from '@prisma/client';
import { createApp } from '../../src/app.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import { authHeader, createPlainUser, registerTestUser, residentAccessToken } from '../helpers/auth.js';
import { PurchaseCommitmentService } from '../../src/modules/financials/purchase-commitment.service.js';
import { ProcessingJobRunner } from '../../src/modules/onboarding/processing/job-runner.js';
import { createWorkOrderDocumentGenerationJobHandler } from '../../src/modules/work-orders/work-orders.service.js';

const app = createApp();

/** M6 final remediation (design doc §20.4) — the durable document job,
 * driven synchronously (the live server's poller never runs in tests). */
const documentJobs = new ProcessingJobRunner(testPrisma, {
  WORK_ORDER_DOCUMENT_GENERATION: createWorkOrderDocumentGenerationJobHandler(testPrisma),
});

/** M6 final remediation (design doc §20.1) — issuance requires the manager's
 * explicit confirmation of the site details; every issuance call in this
 * file that previously sent `{}` now sends this (otherwise it would fail
 * schema validation with 422 before reaching the behaviour under test). */
const CONFIRMED = { siteDetailsConfirmed: true };

const validProperty = {
  name: 'Darling Harbour Towers',
  code: 'DARLING-01',
  addressLine1: '88 Harbour Street',
  city: 'Sydney',
  state: 'NSW',
  country: 'Australia',
  propertyType: 'RESIDENTIAL',
};

async function registerAuOrg() {
  const session = await registerTestUser(app, {});
  const patchRes = await request(app)
    .patch('/api/v1/organisations/me')
    .set(authHeader(session.accessToken))
    .send({ countryCode: 'AU' });
  expect(patchRes.status).toBe(200);
  return session;
}

async function createProperty(accessToken: string) {
  const res = await request(app)
    .post('/api/v1/properties')
    .set(authHeader(accessToken))
    .send({ ...validProperty, code: `DARLING-${Date.now()}-${Math.random().toString(36).slice(2)}` });
  expect(res.status).toBe(201);
  return res.body as { id: string };
}

async function createActiveScheme(accessToken: string) {
  const property = await createProperty(accessToken);
  expect((await request(app).post(`/api/v1/properties/${property.id}/strata/enable`).set(authHeader(accessToken)).send({ strataPlanNumber: 'SP90001' })).status).toBe(200);
  const setLotsRes = await request(app)
    .put(`/api/v1/properties/${property.id}/strata/lots`)
    .set(authHeader(accessToken))
    .send({ lots: [{ kind: 'new', name: 'Lot 1', code: 'L1', unitsOfEntitlement: 100 }] });
  expect(setLotsRes.status).toBe(200);
  expect((await request(app).post(`/api/v1/properties/${property.id}/strata/complete`).set(authHeader(accessToken))).status).toBe(200);
  expect(
    (
      await request(app)
        .post(`/api/v1/properties/${property.id}/financials`)
        .set(authHeader(accessToken))
        .send({ financialYearStartDate: '2026-07-01', financialYearEndDate: '2027-06-30', cutoverDate: '2026-10-01' })
    ).status,
  ).toBe(200);
  await request(app)
    .post(`/api/v1/properties/${property.id}/financials/funds`)
    .set(authHeader(accessToken))
    .send({ fundType: 'ADMINISTRATION' });
  const fundRes = await request(app)
    .post(`/api/v1/properties/${property.id}/financials/funds`)
    .set(authHeader(accessToken))
    .send({ fundType: 'CAPITAL_WORKS' });
  expect(fundRes.status).toBe(200);
  const administrationFundId = (fundRes.body.funds as Array<{ id: string; fundType: string }>).find(
    (f) => f.fundType === 'ADMINISTRATION',
  )!.id;
  const lots = setLotsRes.body.lots as Array<{ spaceId: string }>;
  expect(
    (
      await request(app)
        .put(`/api/v1/properties/${property.id}/financials/lot-positions`)
        .set(authHeader(accessToken))
        .send({ positions: [{ spaceId: lots[0]!.spaceId, amountOwing: 0, creditBalance: 0, asOfDate: '2026-10-01' }] })
    ).status,
  ).toBe(200);
  const expenseRes = await request(app)
    .post(`/api/v1/properties/${property.id}/financials/accounts`)
    .set(authHeader(accessToken))
    .send({ code: '500000', name: 'Repairs & Maintenance', classification: 'EXPENSE' });
  expect(expenseRes.status).toBe(201);
  expect(
    (
      await request(app)
        .post(`/api/v1/properties/${property.id}/financials/periods`)
        .set(authHeader(accessToken))
        .send({ startDate: '2026-07-01', endDate: '2027-06-30' })
    ).status,
  ).toBe(201);
  expect((await request(app).post(`/api/v1/properties/${property.id}/financials/activate`).set(authHeader(accessToken))).status).toBe(200);

  return { property, administrationFundId, expense: expenseRes.body as { id: string } };
}

async function createBudgetWithLine(
  accessToken: string,
  propertyId: string,
  financialFundId: string,
  accountId: string,
  plannedAmount: number,
) {
  const budgetRes = await request(app)
    .post(`/api/v1/properties/${propertyId}/financials/budgets`)
    .set(authHeader(accessToken))
    .send({ financialYearStartDate: '2026-07-01', financialYearEndDate: '2027-06-30' });
  expect(budgetRes.status).toBe(201);
  const budgetId = budgetRes.body.id as string;

  const lineRes = await request(app)
    .post(`/api/v1/properties/${propertyId}/financials/budgets/${budgetId}/lines`)
    .set(authHeader(accessToken))
    .send({ financialFundId, accountId, category: 'Repairs', plannedAmount });
  expect(lineRes.status).toBe(201);
  const lineId = (lineRes.body.lines as Array<{ id: string; accountId: string | null }>).find(
    (l) => l.accountId === accountId,
  )!.id;

  expect((await request(app).post(`/api/v1/properties/${propertyId}/financials/budgets/${budgetId}/approve`).set(authHeader(accessToken))).status).toBe(200);
  expect((await request(app).post(`/api/v1/properties/${propertyId}/financials/budgets/${budgetId}/activate`).set(authHeader(accessToken))).status).toBe(200);

  return { budgetId, lineId };
}

/** Takes a brand-new work order all the way to READY with a real,
 * approved governing quote (workflowMode NONE, explicitly selected —
 * see quotes.test.ts's own "with no policy configured..." test for why
 * NONE can never be selected without first configuring a policy that
 * permits it). Financial allocation is attached to the maintenance
 * request before the work order is even created, exactly like a real
 * manager would via the M2 financial-allocation action. */
async function buildReadyWorkOrderWithQuote(
  accessToken: string,
  propertyId: string,
  financialFundId: string,
  financialBudgetLineId: string,
  amount: number,
) {
  await request(app)
    .put('/api/v1/organisations/me/approval-policy')
    .set(authHeader(accessToken))
    .send({ currencyCode: 'AUD', enabled: true, rules: [{ maxAmount: null, workflowMode: 'NONE' }] });

  const requestRes = await request(app)
    .post('/api/v1/maintenance-requests')
    .set(authHeader(accessToken))
    .send({ propertyId, title: 'Fix the lift', description: 'Lift is stuck on level 3', category: 'STRUCTURAL', priority: 'HIGH' });
  expect(requestRes.status).toBe(201);

  // M6 final remediation (design doc §20.5) — a financially managed
  // work order now needs a COMPLETE allocation (fund, expense account,
  // budget line, currency, open period) to be issued, so the fixture also
  // allocates the budget line's own expense account. Fixture completeness
  // only; no assertion below changes because of it.
  const line = await testPrisma.financialBudgetLine.findUniqueOrThrow({ where: { id: financialBudgetLineId } });
  const allocationRes = await request(app)
    .patch(`/api/v1/maintenance-requests/${requestRes.body.id}/financial-allocation`)
    .set(authHeader(accessToken))
    .send({ financialFundId, financialBudgetLineId, expenseAccountId: line.accountId, estimatedExpenditure: String(amount) });
  expect(allocationRes.status).toBe(200);

  const contractorRes = await request(app)
    .post('/api/v1/contractors')
    .set(authHeader(accessToken))
    .send({ name: 'Acme Lift Co', email: 'ops@acmelift.com', tradeTypes: ['STRUCTURAL'] });
  expect(contractorRes.status).toBe(201);

  const woRes = await request(app)
    .post('/api/v1/work-orders')
    .set(authHeader(accessToken))
    .send({ maintenanceRequestId: requestRes.body.id, title: 'Lift repair', description: 'Engage a lift technician', priority: 'HIGH' });
  expect(woRes.status).toBe(201);
  const workOrderId = woRes.body.id as string;

  const assignRes = await request(app)
    .patch(`/api/v1/work-orders/${workOrderId}/contractor`)
    .set(authHeader(accessToken))
    .send({ contractorId: contractorRes.body.id });
  expect(assignRes.status).toBe(200);

  const costRes = await request(app)
    .patch(`/api/v1/work-orders/${workOrderId}/cost`)
    .set(authHeader(accessToken))
    .send({ estimatedCost: amount });
  expect(costRes.status).toBe(200);
  const quoteId = costRes.body.quotes[0].id as string;

  // Advances the quote past REQUESTED so it's revisable later (reviseQuote
  // requires SUBMITTED+ — see REVISABLE_STATUSES) — a real manager
  // confirms/submits a Direct Work quote's details before anything else.
  const submitRes = await request(app).patch(`/api/v1/quotes/${quoteId}/submit`).set(authHeader(accessToken)).send({});
  expect(submitRes.status).toBe(200);

  const setMode = await request(app)
    .patch(`/api/v1/quotes/${quoteId}/workflow-mode`)
    .set(authHeader(accessToken))
    .send({ workflowMode: 'NONE' });
  expect(setMode.status).toBe(200);

  const readyRes = await request(app)
    .patch(`/api/v1/work-orders/${workOrderId}/status`)
    .set(authHeader(accessToken))
    .send({ status: 'READY' });
  expect(readyRes.status).toBe(200);
  expect(readyRes.body.status).toBe('READY');

  return { workOrderId, quoteId, maintenanceRequestId: requestRes.body.id as string, contractorId: contractorRes.body.id as string };
}

describe('Work order issuance (M6)', () => {
  beforeEach(async () => {
    await resetDb();
    vi.clearAllMocks();
    suppressedMock.mockReturnValue(false);
    sendMock.mockResolvedValue({});
  });

  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('issues a READY work order: creates the formal document, an exact-amount commitment, and a successful delivery attempt', async () => {
    const { accessToken } = await registerAuOrg();
    const { property, administrationFundId, expense } = await createActiveScheme(accessToken);
    const { lineId } = await createBudgetWithLine(accessToken, property.id, administrationFundId, expense.id, 50000);

    const { workOrderId } = await buildReadyWorkOrderWithQuote(
      accessToken,
      property.id,
      administrationFundId,
      lineId,
      8000,
    );

    const preview = await request(app)
      .get(`/api/v1/work-orders/${workOrderId}/issuance/preview`)
      .set(authHeader(accessToken));
    expect(preview.status).toBe(200);
    expect(preview.body.document.totalAmount).toBe('8000.00');
    expect(preview.body.eligibility.eligible).toBe(true);

    const issueRes = await request(app)
      .post(`/api/v1/work-orders/${workOrderId}/issuance`)
      .set(authHeader(accessToken))
      .send({ siteContactName: 'Jane Doe', siteAccessInstructions: 'Use the loading dock.', siteDetailsConfirmed: true });
    expect(issueRes.status).toBe(200);
    expect(issueRes.body.status).toBe('ISSUED');
    expect(issueRes.body.issuedAt).toBeTruthy();
    expect(issueRes.body.siteContactName).toBe('Jane Doe');

    expect(putObjectBytesMock).toHaveBeenCalledTimes(1);
    expect(sendMock).toHaveBeenCalledTimes(1);

    const commitmentRes = await request(app)
      .get(`/api/v1/purchase-commitments/by-work-order/${workOrderId}`)
      .set(authHeader(accessToken));
    expect(commitmentRes.status).toBe(200);
    expect(commitmentRes.body.committedAmount).toBe('8000.00');
    expect(commitmentRes.body.status).toBe('OPEN');

    const attemptsRes = await request(app)
      .get(`/api/v1/work-orders/${workOrderId}/issuance/delivery-attempts`)
      .set(authHeader(accessToken));
    expect(attemptsRes.status).toBe(200);
    expect(attemptsRes.body).toHaveLength(1);
    expect(attemptsRes.body[0].status).toBe('SENT');

    // Re-issuing an already-ISSUED work order must fail, never create a
    // second commitment or document (§9 — idempotency/duplicate
    // prevention).
    const secondIssue = await request(app)
      .post(`/api/v1/work-orders/${workOrderId}/issuance`)
      .set(authHeader(accessToken))
      .send(CONFIRMED);
    expect(secondIssue.status).toBe(409);

    // A manual resend creates another delivery attempt, never another
    // work order or commitment.
    const resendRes = await request(app)
      .post(`/api/v1/work-orders/${workOrderId}/issuance/resend`)
      .set(authHeader(accessToken));
    expect(resendRes.status).toBe(200);
    expect(resendRes.body.status).toBe('SENT');
    const attemptsAfterResend = await request(app)
      .get(`/api/v1/work-orders/${workOrderId}/issuance/delivery-attempts`)
      .set(authHeader(accessToken));
    expect(attemptsAfterResend.body).toHaveLength(2);

    const commitmentAfterResend = await request(app)
      .get(`/api/v1/purchase-commitments/by-work-order/${workOrderId}`)
      .set(authHeader(accessToken));
    expect(commitmentAfterResend.body.id).toBe(commitmentRes.body.id);
  });

  it('refuses to revise the governing quote once the work order is issued, directing the caller to a variation instead', async () => {
    const { accessToken } = await registerAuOrg();
    const { property, administrationFundId, expense } = await createActiveScheme(accessToken);
    const { lineId } = await createBudgetWithLine(accessToken, property.id, administrationFundId, expense.id, 50000);
    const { workOrderId, quoteId } = await buildReadyWorkOrderWithQuote(
      accessToken,
      property.id,
      administrationFundId,
      lineId,
      8000,
    );

    const issueRes = await request(app)
      .post(`/api/v1/work-orders/${workOrderId}/issuance`)
      .set(authHeader(accessToken))
      .send(CONFIRMED);
    expect(issueRes.status).toBe(200);

    const reviseRes = await request(app)
      .post(`/api/v1/quotes/${quoteId}/revise`)
      .set(authHeader(accessToken))
      .send({ amount: 9000 });
    expect(reviseRes.status).toBe(409);
    expect(reviseRes.body.error.message).toMatch(/already been issued/i);
  });

  it('blocks issuing a work order that is not Ready, and blocks the generic status endpoint from reaching Issued directly', async () => {
    const { accessToken } = await registerAuOrg();
    const { property, administrationFundId, expense } = await createActiveScheme(accessToken);
    const { lineId } = await createBudgetWithLine(accessToken, property.id, administrationFundId, expense.id, 50000);
    const requestRes = await request(app)
      .post('/api/v1/maintenance-requests')
      .set(authHeader(accessToken))
      .send({ propertyId: property.id, title: 'Fix the lift', description: 'Lift is stuck', category: 'STRUCTURAL', priority: 'LOW' });
    const woRes = await request(app)
      .post('/api/v1/work-orders')
      .set(authHeader(accessToken))
      .send({ maintenanceRequestId: requestRes.body.id, title: 'Draft job', description: 'Not ready yet', priority: 'LOW' });

    const issueRes = await request(app)
      .post(`/api/v1/work-orders/${woRes.body.id}/issuance`)
      .set(authHeader(accessToken))
      .send(CONFIRMED);
    expect(issueRes.status).toBe(409);

    const directStatusRes = await request(app)
      .patch(`/api/v1/work-orders/${woRes.body.id}/status`)
      .set(authHeader(accessToken))
      .send({ status: 'ISSUED' });
    expect(directStatusRes.status).toBe(409);

    expect(administrationFundId).toBeTruthy();
    expect(lineId).toBeTruthy();
  });

  it('adjusts the commitment exactly once when a post-issuance variation is approved, and a duplicate adjustment attempt for the same variation is a safe no-op (§9/§11 idempotency)', async () => {
    const { accessToken, organisationId } = await registerAuOrg();
    const { property, administrationFundId, expense } = await createActiveScheme(accessToken);
    const { lineId } = await createBudgetWithLine(accessToken, property.id, administrationFundId, expense.id, 50000);
    const { workOrderId } = await buildReadyWorkOrderWithQuote(
      accessToken,
      property.id,
      administrationFundId,
      lineId,
      8000,
    );

    const issueRes = await request(app)
      .post(`/api/v1/work-orders/${workOrderId}/issuance`)
      .set(authHeader(accessToken))
      .send(CONFIRMED);
    expect(issueRes.status).toBe(200);

    const commitmentBefore = await request(app)
      .get(`/api/v1/purchase-commitments/by-work-order/${workOrderId}`)
      .set(authHeader(accessToken));
    expect(commitmentBefore.body.committedAmount).toBe('8000.00');

    // The org's Approval & Acceptance policy from buildReadyWorkOrderWithQuote
    // resolves NONE for every amount, so a +2,000 variation (revised total
    // 10,000) also resolves NONE and finalises immediately on approve().
    const variationRes = await request(app)
      .post(`/api/v1/work-order-variations/work-order/${workOrderId}`)
      .set(authHeader(accessToken))
      .send({ description: 'Additional scope discovered on site', amountDelta: 2000 });
    expect(variationRes.status).toBe(201);
    const variationId = variationRes.body.id as string;

    const approveRes = await request(app)
      .post(`/api/v1/work-order-variations/${variationId}/approve`)
      .set(authHeader(accessToken))
      .send({});
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.status).toBe('APPROVED');

    const commitmentAfterApproval = await request(app)
      .get(`/api/v1/purchase-commitments/by-work-order/${workOrderId}`)
      .set(authHeader(accessToken));
    expect(commitmentAfterApproval.status).toBe(200);
    expect(commitmentAfterApproval.body.committedAmount).toBe('10000.00');

    const adjustedEventsAfterApproval = await testPrisma.purchaseCommitmentEvent.count({
      where: { purchaseCommitmentId: commitmentAfterApproval.body.id, eventType: 'ADJUSTED' },
    });
    expect(adjustedEventsAfterApproval).toBe(1);

    // §6.3/§11 — the post-issuance variation produced a NEW document version
    // with the revised total; version 1 is untouched. M6 final remediation
    // (§20.4): the variation's own transaction records version 2 as PENDING
    // with its frozen snapshot and enqueues the durable job, which renders,
    // stores and (auto-)delivers it — changed from the old synchronous
    // best-effort regeneration, so the job is run here before asserting.
    const pending = await testPrisma.workOrderIssuanceDocument.findFirstOrThrow({ where: { workOrderId, version: 2 } });
    expect(pending.status).toBe('PENDING');
    expect(pending.storageKey).toBeNull();
    await documentJobs.runOnce();
    const versions = await testPrisma.workOrderIssuanceDocument.findMany({
      where: { workOrderId },
      orderBy: { version: 'asc' },
    });
    expect(versions.map((v) => v.version)).toEqual([1, 2]);
    const v1 = versions[0].snapshot as { totalAmount: string; approvedVariationsAmount?: string | null };
    const v2 = versions[1].snapshot as { totalAmount: string; approvedVariationsAmount?: string | null };
    expect(v1.totalAmount).toBe('8000.00');
    expect(v1.approvedVariationsAmount ?? null).toBeNull();
    expect(v2.totalAmount).toBe('10000.00');
    expect(v2.approvedVariationsAmount).toBe('2000.00');
    expect(versions[1].status).toBe('GENERATED');
    // §20.3 — unique immutable key per version and attempt.
    expect(versions[1].storageKey).toMatch(/\/v2-[0-9a-f-]{36}\.pdf$/);
    const woAfterVariation = await testPrisma.workOrder.findUniqueOrThrow({ where: { id: workOrderId } });
    expect(woAfterVariation.issuedDocumentVersion).toBe(2);
    // §20.1 client decision (supersedes §17 item 1): the revised document is
    // delivered automatically once generated, recording its exact version.
    const attempts = await testPrisma.workOrderIssuanceDeliveryAttempt.findMany({
      where: { issuanceDocument: { workOrderId } },
      orderBy: { attemptedAt: 'asc' },
    });
    expect(attempts.map((a) => a.documentVersion)).toEqual([1, 2]);

    // Simulates the pre-existing, out-of-scope race in approve()'s
    // pre-transaction `approvalStatus !== 'PENDING'` check (read before its
    // own transaction opens, no row lock — see
    // applyAuthorisedAdjustmentWithinTransaction's own doc comment): a
    // second concurrent call reaching recordAuthorised for the SAME
    // variation must never double-apply the commitment adjustment. Calls
    // the service method directly (no HTTP route exposes it — it is only
    // ever reached internally from recordAuthorised) with the same
    // deterministic sourceId (variation.id) a genuine duplicate would use.
    const purchaseCommitments = new PurchaseCommitmentService(testPrisma);
    await testPrisma.$transaction((tx) =>
      purchaseCommitments.applyAuthorisedAdjustmentWithinTransaction(
        tx,
        organisationId,
        commitmentAfterApproval.body.id,
        new Prisma.Decimal(2000),
        'Work order variation approved: duplicate/retried call',
        null,
        variationId,
      ),
    );

    const commitmentAfterDuplicate = await request(app)
      .get(`/api/v1/purchase-commitments/by-work-order/${workOrderId}`)
      .set(authHeader(accessToken));
    expect(commitmentAfterDuplicate.body.committedAmount).toBe('10000.00');

    const adjustedEventsAfterDuplicate = await testPrisma.purchaseCommitmentEvent.count({
      where: { purchaseCommitmentId: commitmentAfterApproval.body.id, eventType: 'ADJUSTED' },
    });
    expect(adjustedEventsAfterDuplicate).toBe(1);
  });

  it('reconciles a pre-existing (legacy) manual commitment to the authorised total at issuance with an explicit LEGACY_RECONCILIATION event, keeping origin MANUAL (§8/§13, §20.2)', async () => {
    const { accessToken, organisationId, userId } = await registerAuOrg();
    const { property, administrationFundId, expense } = await createActiveScheme(accessToken);
    const { lineId } = await createBudgetWithLine(accessToken, property.id, administrationFundId, expense.id, 50000);
    const { workOrderId } = await buildReadyWorkOrderWithQuote(
      accessToken,
      property.id,
      administrationFundId,
      lineId,
      8000,
    );

    // M6 final remediation (design doc §20.2): the M2 manual endpoint now
    // refuses a maintenance-linked work order, so a LEGACY manual
    // commitment (as that endpoint created before the remediation) is
    // written through the same service path it used, origin MANUAL, for an
    // amount that does NOT match the quote's authorised total.
    const manualCommitment = await testPrisma.$transaction((tx) =>
      new PurchaseCommitmentService(testPrisma).createCommitmentWithinTransaction(
        tx,
        organisationId,
        { userId, organisationId, orgRole: 'OWNER' },
        { workOrderId, financialBudgetLineId: lineId, amount: '3000.00' },
      ),
    );
    const manualRes = { body: { id: manualCommitment.commitmentId } };

    const issueRes = await request(app)
      .post(`/api/v1/work-orders/${workOrderId}/issuance`)
      .set(authHeader(accessToken))
      .send(CONFIRMED);
    expect(issueRes.status).toBe(200);
    expect(issueRes.body.status).toBe('ISSUED');

    const commitmentAfterIssuance = await request(app)
      .get(`/api/v1/purchase-commitments/by-work-order/${workOrderId}`)
      .set(authHeader(accessToken));
    expect(commitmentAfterIssuance.status).toBe(200);
    expect(commitmentAfterIssuance.body.id).toBe(manualRes.body.id);
    expect(commitmentAfterIssuance.body.committedAmount).toBe('8000.00');

    const events = await testPrisma.purchaseCommitmentEvent.findMany({
      where: { purchaseCommitmentId: manualRes.body.id },
      orderBy: { createdAt: 'asc' },
    });
    expect(events.map((e) => e.eventType)).toEqual(['CREATED', 'ADJUSTED']);
    expect(events[1].sourceType).toBe('LEGACY_RECONCILIATION');
    expect(events[1].amount.toFixed(2)).toBe('5000.00');
    expect(events[1].reason).toMatch(/^Legacy reconciliation at formal issuance/);
    expect(commitmentAfterIssuance.body.origin).toBe('MANUAL');
  });

  it('refuses to reject a maintenance request whose work order has been issued, so its open commitment is never swept away', async () => {
    const { accessToken } = await registerAuOrg();
    const { property, administrationFundId, expense } = await createActiveScheme(accessToken);
    const { lineId } = await createBudgetWithLine(accessToken, property.id, administrationFundId, expense.id, 50000);
    const { workOrderId, maintenanceRequestId } = await buildReadyWorkOrderWithQuote(
      accessToken,
      property.id,
      administrationFundId,
      lineId,
      8000,
    );
    const issueRes = await request(app)
      .post(`/api/v1/work-orders/${workOrderId}/issuance`)
      .set(authHeader(accessToken))
      .send(CONFIRMED);
    expect(issueRes.body.status).toBe('ISSUED');

    const rejectRes = await request(app)
      .patch(`/api/v1/maintenance-requests/${maintenanceRequestId}/reject`)
      .set(authHeader(accessToken))
      .send({ reason: 'Changed our mind.' });
    expect(rejectRes.status).toBe(409);

    const commitment = await request(app)
      .get(`/api/v1/purchase-commitments/by-work-order/${workOrderId}`)
      .set(authHeader(accessToken));
    expect(commitment.body.status).toBe('OPEN');
    expect(commitment.body.committedAmount).toBe('8000.00');
  });

  it('blocks cancellation through the generic status endpoint, requires a reason, and refuses a second cancellation', async () => {
    const { accessToken } = await registerAuOrg();
    const { property, administrationFundId, expense } = await createActiveScheme(accessToken);
    const { lineId } = await createBudgetWithLine(accessToken, property.id, administrationFundId, expense.id, 50000);
    const { workOrderId } = await buildReadyWorkOrderWithQuote(accessToken, property.id, administrationFundId, lineId, 8000);
    await request(app).post(`/api/v1/work-orders/${workOrderId}/issuance`).set(authHeader(accessToken)).send(CONFIRMED);

    const generic = await request(app)
      .patch(`/api/v1/work-orders/${workOrderId}/status`)
      .set(authHeader(accessToken))
      .send({ status: 'CANCELLED' });
    expect(generic.status).toBe(409);

    const noReason = await request(app)
      .post(`/api/v1/work-orders/${workOrderId}/cancel`)
      .set(authHeader(accessToken))
      .send({});
    expect(noReason.status).toBe(422);

    // M6 final remediation (design doc §20.7): the free-form
    // releaseCommitmentAmount is replaced by a structured obligation
    // assessment; retaining 5,000 of the 8,000 outstanding releases the
    // same 3,000 this test always released.
    const partial = await request(app)
      .post(`/api/v1/work-orders/${workOrderId}/cancel`)
      .set(authHeader(accessToken))
      .send({
        reason: 'Owner withdrew approval',
        obligationAssessment: {
          workPerformedAmount: '5000.00',
          cancellationChargesAmount: '0',
          materialsAmount: '0',
          otherObligationsAmount: '0',
        },
      });
    expect(partial.status).toBe(200);
    expect(partial.body.cancellationReason).toBe('Owner withdrew approval');

    const commitment = await request(app)
      .get(`/api/v1/purchase-commitments/by-work-order/${workOrderId}`)
      .set(authHeader(accessToken));
    expect(commitment.body.outstandingAmount).toBe('5000.00');

    const again = await request(app)
      .post(`/api/v1/work-orders/${workOrderId}/cancel`)
      .set(authHeader(accessToken))
      .send({ reason: 'Second attempt' });
    expect(again.status).toBe(409);
  });

  it('lets a property manager cancel an issued work order, but not release its commitment without financials.manage + financials.approve (full retention still allowed)', async () => {
    const { accessToken, organisationId } = await registerAuOrg();
    const { property, administrationFundId, expense } = await createActiveScheme(accessToken);
    const { lineId } = await createBudgetWithLine(accessToken, property.id, administrationFundId, expense.id, 50000);
    const { workOrderId } = await buildReadyWorkOrderWithQuote(accessToken, property.id, administrationFundId, lineId, 8000);
    await request(app).post(`/api/v1/work-orders/${workOrderId}/issuance`).set(authHeader(accessToken)).send(CONFIRMED);

    const user = await createPlainUser();
    await request(app)
      .post(`/api/v1/properties/${property.id}/memberships`)
      .set(authHeader(accessToken))
      .send({ email: user.email, firstName: 'P', lastName: 'M', role: 'PROPERTY_MANAGER' });
    const contact = await testPrisma.propertyContact.findFirstOrThrow({ where: { organisationId, email: user.email } });
    const managerToken = residentAccessToken(user.userId, organisationId, contact.id);

    // §20.7 — an all-zero assessment would release the full 8,000.
    const withRelease = await request(app)
      .post(`/api/v1/work-orders/${workOrderId}/cancel`)
      .set(authHeader(managerToken))
      .send({
        reason: 'No longer needed',
        obligationAssessment: { workPerformedAmount: '0', cancellationChargesAmount: '0', materialsAmount: '0', otherObligationsAmount: '0' },
      });
    expect(withRelease.status).toBe(403);

    const commitmentAfterRefusal = await request(app)
      .get(`/api/v1/purchase-commitments/by-work-order/${workOrderId}`)
      .set(authHeader(accessToken));
    expect(commitmentAfterRefusal.body.outstandingAmount).toBe('8000.00');

    // §20.7 — a reason alone is no longer enough while a commitment is
    // outstanding: the obligations must be assessed.
    const reasonOnly = await request(app)
      .post(`/api/v1/work-orders/${workOrderId}/cancel`)
      .set(authHeader(managerToken))
      .send({ reason: 'No longer needed' });
    expect(reasonOnly.status).toBe(422);

    // Full retention (release 0) needs no financial authority.
    const withoutRelease = await request(app)
      .post(`/api/v1/work-orders/${workOrderId}/cancel`)
      .set(authHeader(managerToken))
      .send({
        reason: 'No longer needed',
        obligationAssessment: {
          workPerformedAmount: '0',
          cancellationChargesAmount: '0',
          materialsAmount: '0',
          otherObligationsAmount: '8000.00',
          otherObligationsDescription: 'Contract terms still being confirmed with the contractor',
        },
      });
    expect(withoutRelease.status).toBe(200);
    expect(withoutRelease.body.status).toBe('CANCELLED');
    const commitmentAfterRetention = await request(app)
      .get(`/api/v1/purchase-commitments/by-work-order/${workOrderId}`)
      .set(authHeader(accessToken));
    expect(commitmentAfterRetention.body.status).toBe('OPEN');
    expect(commitmentAfterRetention.body.outstandingAmount).toBe('8000.00');
  });

  it('records the contractor acknowledgement once, never before issuance, and lists/downloads issued document versions', async () => {
    const { accessToken } = await registerAuOrg();
    const { property, administrationFundId, expense } = await createActiveScheme(accessToken);
    const { lineId } = await createBudgetWithLine(accessToken, property.id, administrationFundId, expense.id, 50000);
    const { workOrderId } = await buildReadyWorkOrderWithQuote(accessToken, property.id, administrationFundId, lineId, 8000);

    const tooEarly = await request(app)
      .post(`/api/v1/work-orders/${workOrderId}/issuance/acknowledgement`)
      .set(authHeader(accessToken))
      .send({ method: 'Phone call' });
    expect(tooEarly.status).toBe(409);

    await request(app).post(`/api/v1/work-orders/${workOrderId}/issuance`).set(authHeader(accessToken)).send(CONFIRMED);

    const future = await request(app)
      .post(`/api/v1/work-orders/${workOrderId}/issuance/acknowledgement`)
      .set(authHeader(accessToken))
      .send({ method: 'Phone call', acknowledgedAt: new Date(Date.now() + 86_400_000).toISOString() });
    expect(future.status).toBe(422);

    const ack = await request(app)
      .post(`/api/v1/work-orders/${workOrderId}/issuance/acknowledgement`)
      .set(authHeader(accessToken))
      .send({ method: 'Email reply' });
    expect(ack.status).toBe(200);
    expect(ack.body.acknowledgedMethod).toBe('Email reply');
    expect(ack.body.acknowledgedAt).toBeTruthy();

    const second = await request(app)
      .post(`/api/v1/work-orders/${workOrderId}/issuance/acknowledgement`)
      .set(authHeader(accessToken))
      .send({ method: 'Phone call' });
    expect(second.status).toBe(409);

    const ackEvents = await testPrisma.activityEvent.findMany({
      where: { entityId: workOrderId, eventType: 'WORK_ORDER_ACKNOWLEDGED' },
    });
    expect(ackEvents).toHaveLength(1);
    expect(ackEvents[0].description).toBe('Email reply');

    const docs = await request(app)
      .get(`/api/v1/work-orders/${workOrderId}/issuance/documents`)
      .set(authHeader(accessToken));
    expect(docs.status).toBe(200);
    // M6 final remediation (§20.4) — the list now carries the version state.
    expect(docs.body.documents).toHaveLength(1);
    expect(docs.body.documents[0].version).toBe(1);
    expect(docs.body.documents[0].status).toBe('GENERATED');
    expect(docs.body.currentVersion).toBe(1);
    expect(docs.body.pendingVersion).toBeNull();

    const download = await request(app)
      .get(`/api/v1/work-orders/${workOrderId}/issuance/documents/${docs.body.documents[0].id}/download`)
      .set(authHeader(accessToken));
    expect(download.status).toBe(200);
    expect(download.body.url).toContain('https://s3.example.com/');
  });

  it('records SUPPRESSED (never SENT) when outbound email is disabled, and FAILED with the reason when the provider errors', async () => {
    const { accessToken } = await registerAuOrg();
    const { property, administrationFundId, expense } = await createActiveScheme(accessToken);
    const { lineId } = await createBudgetWithLine(accessToken, property.id, administrationFundId, expense.id, 50000);
    const { workOrderId } = await buildReadyWorkOrderWithQuote(accessToken, property.id, administrationFundId, lineId, 8000);

    suppressedMock.mockReturnValue(true);
    const issued = await request(app).post(`/api/v1/work-orders/${workOrderId}/issuance`).set(authHeader(accessToken)).send(CONFIRMED);
    expect(issued.status).toBe(200);
    expect(sendMock).not.toHaveBeenCalled();

    const attempts = await request(app)
      .get(`/api/v1/work-orders/${workOrderId}/issuance/delivery-attempts`)
      .set(authHeader(accessToken));
    expect(attempts.body).toHaveLength(1);
    expect(attempts.body[0].status).toBe('SUPPRESSED');
    expect(attempts.body[0].failureReason).toBeNull();

    suppressedMock.mockReturnValue(false);
    sendMock.mockRejectedValueOnce(new Error('Mailbox unavailable'));
    const resend = await request(app).post(`/api/v1/work-orders/${workOrderId}/issuance/resend`).set(authHeader(accessToken));
    expect(resend.status).toBe(200);
    expect(resend.body).toMatchObject({ status: 'FAILED', failureReason: 'Mailbox unavailable', documentVersion: 1 });
  });

  it('freezes the governing quote once issued — no workflow change or withdrawal, and the document never shows the internal quote id', async () => {
    const { accessToken } = await registerAuOrg();
    const { property, administrationFundId, expense } = await createActiveScheme(accessToken);
    const { lineId } = await createBudgetWithLine(accessToken, property.id, administrationFundId, expense.id, 50000);
    const { workOrderId, quoteId } = await buildReadyWorkOrderWithQuote(accessToken, property.id, administrationFundId, lineId, 8000);

    const preview = await request(app).get(`/api/v1/work-orders/${workOrderId}/issuance/preview`).set(authHeader(accessToken));
    expect(preview.status).toBe(200);
    expect(preview.body.document.governingQuoteDescription).not.toContain(quoteId);
    expect(preview.body.document.governingQuoteDescription).toMatch(/^Contractor quotation received .+ \(original\)$/);

    const issued = await request(app).post(`/api/v1/work-orders/${workOrderId}/issuance`).set(authHeader(accessToken)).send(CONFIRMED);
    expect(issued.status).toBe(200);

    const modeChange = await request(app)
      .patch(`/api/v1/quotes/${quoteId}/workflow-mode`)
      .set(authHeader(accessToken))
      .send({ workflowMode: 'APPROVAL_ONLY' });
    expect(modeChange.status).toBe(409);
    expect(modeChange.body.error.message).toMatch(/already been issued/);

    const withdraw = await request(app).patch(`/api/v1/quotes/${quoteId}/withdraw`).set(authHeader(accessToken)).send({});
    expect(withdraw.status).toBe(409);

    const quote = await testPrisma.contractorQuote.findUniqueOrThrow({ where: { id: quoteId } });
    expect(quote.workflowMode).toBe('NONE');
    expect(quote.status).toBe('SUBMITTED');
  });
});
