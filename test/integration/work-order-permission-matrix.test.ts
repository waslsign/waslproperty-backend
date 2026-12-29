import request from 'supertest';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * M6 final remediation, phase B — design doc §20.9: the nine-persona
 * permission matrix against the REAL routes (backend access, not button
 * visibility), plus data isolation: no internal budget figures through the
 * work-order APIs for callers without financials.view, and none (nor any
 * committee discussion) in the contractor-facing snapshot/PDF.
 *
 * Personas (OrgRole.OWNER is the organisation owner — never PropertyRole.OWNER,
 * the lot owner):
 *  owner       — OrgRole.OWNER (registered the organisation)
 *  admin       — OrgRole.ADMIN
 *  pm          — PropertyRole.PROPERTY_MANAGER on property A
 *  pmNoIssue   — the same PROPERTY_MANAGER after the organisation removes
 *                work_orders.issue from the role (role-permission override)
 *  fm          — PropertyRole.FACILITY_MANAGER on A
 *  committee   — PropertyRole.COMMITTEE_MEMBER on A
 *  lotOwner    — PropertyRole.OWNER (lot owner / resident property owner) on A
 *  resident    — PropertyRole.RESIDENT on A
 *  otherScheme — PROPERTY_MANAGER on property B only (same organisation)
 *  otherOrg    — OrgRole.OWNER of a different organisation
 */

const storage = vi.hoisted(() => {
  const objects = new Map<string, Buffer>();
  return {
    objects,
    putMock: vi.fn(async (key: string, bytes: Buffer) => {
      objects.set(key, Buffer.from(bytes));
    }),
  };
});
const { sendMock } = vi.hoisted(() => ({ sendMock: vi.fn().mockResolvedValue({}) }));

vi.mock('../../src/lib/s3.js', () => ({
  putObjectBytes: storage.putMock,
  deleteObjectBestEffort: vi.fn(async (key: string) => storage.objects.delete(key)),
  presignGet: vi.fn(async (key: string, ttl?: number) => `https://s3.example.com/${key}?ttl=${ttl ?? 300}`),
  presignPut: vi.fn(async (key: string) => `https://s3.example.com/${key}?upload=1`),
}));
vi.mock('../../src/lib/email.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/email.js')>();
  return { ...actual, emailService: { send: sendMock }, isEmailSendSuppressed: () => false };
});

import { createApp } from '../../src/app.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import { authHeader } from '../helpers/auth.js';
import { extractPdfText, issuanceFixtures } from '../helpers/workOrderIssuanceFixtures.js';
import { ProcessingJobRunner } from '../../src/modules/onboarding/processing/job-runner.js';
import { createWorkOrderDocumentGenerationJobHandler } from '../../src/modules/work-orders/work-orders.service.js';
import { generateWorkOrderDocumentAccessToken, hashWorkOrderDocumentAccessToken } from '../../src/lib/tokens.js';

const app = createApp();
const f = issuanceFixtures(app);
const jobs = new ProcessingJobRunner(testPrisma, {
  WORK_ORDER_DOCUMENT_GENERATION: createWorkOrderDocumentGenerationJobHandler(testPrisma),
});

type Persona = 'owner' | 'admin' | 'pm' | 'pmNoIssue' | 'fm' | 'committee' | 'lotOwner' | 'resident' | 'otherScheme' | 'otherOrg';
const PERSONAS: Persona[] = ['owner', 'admin', 'pm', 'pmNoIssue', 'fm', 'committee', 'lotOwner', 'resident', 'otherScheme', 'otherOrg'];
const DENIED_ISSUE: Persona[] = ['pmNoIssue', 'fm', 'committee', 'lotOwner', 'resident', 'otherScheme', 'otherOrg'];
const ZERO = { workPerformedAmount: '0', cancellationChargesAmount: '0', materialsAmount: '0', otherObligationsAmount: '0' };

let ctx: Awaited<ReturnType<typeof f.standardSetup>>;
let tokens: Record<Exclude<Persona, 'pmNoIssue'>, string>;
let woAdmin: { workOrderId: string; contractorId: string };
let woPm: { workOrderId: string; contractorId: string };
let otherOrg: { organisationId: string };

/** Runs `fn` with work_orders.issue removed from PROPERTY_MANAGER for the
 * organisation (the "property manager without issuance permission"). */
async function asPmWithoutIssue<T>(fn: () => Promise<T>): Promise<T> {
  const t = authHeader(ctx.accessToken);
  const put = await request(app)
    .put('/api/v1/organisations/me/role-permissions/PROPERTY_MANAGER')
    .set(t)
    .send({ overrides: [{ capability: 'work_orders.issue', granted: false }] });
  expect(put.status).toBe(200);
  try {
    return await fn();
  } finally {
    expect((await request(app).post('/api/v1/organisations/me/role-permissions/PROPERTY_MANAGER/reset').set(t)).status).toBe(200);
  }
}

/** Calls `call` as every listed persona and asserts the exact status. */
async function expectMatrix(
  label: string,
  expected: Partial<Record<Persona, number>>,
  call: (token: string, persona: Persona) => request.Test,
) {
  for (const persona of Object.keys(expected) as Persona[]) {
    const run = () => call(persona === 'pmNoIssue' ? tokens.pm : tokens[persona], persona);
    const res = persona === 'pmNoIssue' ? await asPmWithoutIssue(run) : await run();
    expect(res.status, `${label} as ${persona}: ${JSON.stringify(res.body)}`).toBe(expected[persona]);
  }
}

const allow = (ok: number, denied: Partial<Record<Persona, number>>) =>
  ({ owner: ok, admin: ok, pm: ok, ...denied }) as Partial<Record<Persona, number>>;
const deniedIssue = { pmNoIssue: 403, fm: 403, committee: 403, lotOwner: 403, resident: 403, otherScheme: 403, otherOrg: 404 };
const viewOnly = { pmNoIssue: 200, fm: 200, committee: 200, lotOwner: 403, resident: 403, otherScheme: 403, otherOrg: 404 };

describe('M6 final remediation — nine-persona work order permission matrix (§20.9)', () => {
  beforeAll(async () => {
    await resetDb();
    ctx = await f.standardSetup();
    const a = ctx.property.id;
    const admin = await f.buildReadyWorkOrder(ctx.accessToken, a, 8000, ctx.allocation);
    const pmWo = await f.buildReadyWorkOrder(ctx.accessToken, a, 8000, ctx.allocation);
    woAdmin = admin;
    woPm = pmWo;
    const propertyB = await f.createProperty(ctx.accessToken);
    const other = await f.registerAuOrg();
    otherOrg = { organisationId: other.organisationId };
    tokens = {
      owner: ctx.accessToken,
      admin: await f.orgAdminToken(ctx.organisationId),
      pm: await f.roleToken(ctx.accessToken, ctx.organisationId, a, 'PROPERTY_MANAGER'),
      fm: await f.roleToken(ctx.accessToken, ctx.organisationId, a, 'FACILITY_MANAGER'),
      committee: await f.roleToken(ctx.accessToken, ctx.organisationId, a, 'COMMITTEE_MEMBER'),
      lotOwner: await f.roleToken(ctx.accessToken, ctx.organisationId, a, 'OWNER'),
      resident: await f.roleToken(ctx.accessToken, ctx.organisationId, a, 'RESIDENT'),
      otherScheme: await f.roleToken(ctx.accessToken, ctx.organisationId, propertyB.id, 'PROPERTY_MANAGER'),
      otherOrg: other.accessToken,
    };
  });

  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('preview and issue: only the organisation owner, admin and an authorised property manager', async () => {
    const wo = ctx.workOrderId;
    await expectMatrix('preview', allow(200, deniedIssue), (t) => request(app).get(`/api/v1/work-orders/${wo}/issuance/preview`).set(authHeader(t)));
    await expectMatrix('issue (denied)', deniedIssue, (t) => f.issue(t, wo));
    expect((await testPrisma.workOrder.findUniqueOrThrow({ where: { id: wo } })).status).toBe('READY');
    expect((await f.issue(tokens.owner, wo)).status).toBe(200);
    expect((await f.issue(tokens.admin, woAdmin.workOrderId)).status).toBe(200);
    expect((await f.issue(tokens.pm, woPm.workOrderId)).status).toBe(200);
  });

  it('documents list and download: work_orders.view holders (incl. facility manager and committee); never lot owners, residents, another scheme or another organisation', async () => {
    const wo = ctx.workOrderId;
    const docId = (await testPrisma.workOrderIssuanceDocument.findFirstOrThrow({ where: { workOrderId: wo } })).id;
    await expectMatrix('documents list', allow(200, viewOnly), (t) => request(app).get(`/api/v1/work-orders/${wo}/issuance/documents`).set(authHeader(t)));
    await expectMatrix('download', allow(200, viewOnly), (t) =>
      request(app).get(`/api/v1/work-orders/${wo}/issuance/documents/${docId}/download`).set(authHeader(t)),
    );
    // A document id from another work order is never reachable through this one.
    const foreignDoc = (await testPrisma.workOrderIssuanceDocument.findFirstOrThrow({ where: { workOrderId: woAdmin.workOrderId } })).id;
    expect((await request(app).get(`/api/v1/work-orders/${wo}/issuance/documents/${foreignDoc}/download`).set(authHeader(tokens.owner))).status).toBe(404);
  });

  it('delivery attempts, resend, access links and acknowledgement: work_orders.issue only', async () => {
    const wo = ctx.workOrderId;
    await expectMatrix('delivery attempts', allow(200, deniedIssue), (t) => request(app).get(`/api/v1/work-orders/${wo}/issuance/delivery-attempts`).set(authHeader(t)));
    await expectMatrix('resend', allow(200, deniedIssue), (t) => request(app).post(`/api/v1/work-orders/${wo}/issuance/resend`).set(authHeader(t)));
    await expectMatrix('access links', allow(200, deniedIssue), (t) => request(app).get(`/api/v1/work-orders/${wo}/issuance/access-tokens`).set(authHeader(t)));
    await expectMatrix('revoke links (denied)', deniedIssue, (t) =>
      request(app).post(`/api/v1/work-orders/${wo}/issuance/access-tokens/revoke`).set(authHeader(t)).send({ tokenId: 'nope' }),
    );
    await expectMatrix('acknowledge (denied)', deniedIssue, (t) =>
      request(app).post(`/api/v1/work-orders/${wo}/issuance/acknowledgement`).set(authHeader(t)).send({ method: 'Phone call' }),
    );
    expect((await testPrisma.workOrder.findUniqueOrThrow({ where: { id: wo } })).acknowledgedAt).toBeNull();
    for (const [persona, id] of [['owner', wo], ['admin', woAdmin.workOrderId], ['pm', woPm.workOrderId]] as const) {
      const res = await request(app).post(`/api/v1/work-orders/${id}/issuance/acknowledgement`).set(authHeader(tokens[persona])).send({ method: 'Email reply' });
      expect(res.status, persona).toBe(200);
    }
  });

  it('retry-generation: work_orders.issue only', async () => {
    const failedDocs: Record<string, string> = {};
    for (const id of [ctx.workOrderId, woAdmin.workOrderId, woPm.workOrderId]) {
      const v1 = await testPrisma.workOrderIssuanceDocument.findFirstOrThrow({ where: { workOrderId: id, version: 1 } });
      const failed = await testPrisma.workOrderIssuanceDocument.create({
        data: {
          organisationId: ctx.organisationId,
          workOrderId: id,
          version: 2,
          status: 'FAILED',
          generationError: 'Simulated',
          snapshot: v1.snapshot as object,
          generatedByUserId: v1.generatedByUserId,
        },
      });
      await testPrisma.workOrder.update({ where: { id }, data: { issuedDocumentVersion: 2 } });
      failedDocs[id] = failed.id;
    }
    await expectMatrix('retry-generation (denied)', deniedIssue, (t) =>
      request(app).post(`/api/v1/work-orders/${ctx.workOrderId}/issuance/documents/${failedDocs[ctx.workOrderId]}/retry-generation`).set(authHeader(t)),
    );
    for (const [persona, id] of [['owner', ctx.workOrderId], ['admin', woAdmin.workOrderId], ['pm', woPm.workOrderId]] as const) {
      const res = await request(app).post(`/api/v1/work-orders/${id}/issuance/documents/${failedDocs[id]}/retry-generation`).set(authHeader(tokens[persona]));
      expect(res.status, persona).toBe(200);
    }
    await jobs.runOnce();
    expect(await testPrisma.workOrderIssuanceDocument.count({ where: { version: 2, status: 'GENERATED' } })).toBe(3);
  });

  it('work-order site defaults (read and write): work_orders.issue only', async () => {
    const p = ctx.property.id;
    await expectMatrix('site defaults GET', allow(200, deniedIssue), (t) => request(app).get(`/api/v1/properties/${p}/work-order-site-defaults`).set(authHeader(t)));
    await expectMatrix('site defaults PUT', allow(200, deniedIssue), (t) =>
      request(app).put(`/api/v1/properties/${p}/work-order-site-defaults`).set(authHeader(t)).send({ defaultSiteContactName: 'Building manager', defaultSiteAccessInstructions: 'Sign in at reception.' }),
    );
  });

  it('external contractor links: valid, cross-contractor, cross-organisation, wrong version, revoked, expired and not-generated links', async () => {
    // Valid: the most recent email's link (version 2 of the PM's work order).
    const texts = sendMock.mock.calls.map((c) => (c[0] as { text: string }).text);
    const raw = /\/external\/work-order-documents\/([0-9a-f]{64})/.exec(texts[texts.length - 1]!)![1]!;
    const valid = await testPrisma.workOrderDocumentAccessToken.findUniqueOrThrow({ where: { tokenHash: hashWorkOrderDocumentAccessToken(raw) } });
    expect((await request(app).post(`/api/v1/work-order-documents/${raw}/download`)).status).toBe(200);

    const forge = async (overrides: Record<string, unknown>) => {
      const rawToken = generateWorkOrderDocumentAccessToken();
      await testPrisma.workOrderDocumentAccessToken.create({
        data: {
          organisationId: valid.organisationId,
          workOrderId: valid.workOrderId,
          contractorId: valid.contractorId,
          documentId: valid.documentId,
          tokenHash: hashWorkOrderDocumentAccessToken(rawToken),
          expiresAt: new Date(Date.now() + 86_400_000),
          ...overrides,
        },
      });
      return rawToken;
    };
    const expect404 = async (rawToken: string, label: string) => {
      expect((await request(app).get(`/api/v1/work-order-documents/${rawToken}`)).status, label).toBe(404);
      expect((await request(app).post(`/api/v1/work-order-documents/${rawToken}/download`)).status, label).toBe(404);
    };

    // Unknown token.
    await expect404(generateWorkOrderDocumentAccessToken(), 'unknown');
    // Cross-contractor: a link minted for another contractor of the same organisation.
    await expect404(await forge({ contractorId: woAdmin.contractorId }), 'cross-contractor');
    // Cross-organisation: a link row claiming another organisation for this document.
    await expect404(await forge({ organisationId: otherOrg.organisationId }), 'cross-organisation');
    // Wrong version / document: a link scoped to this work order pointing at another work order's document.
    const foreignDoc = await testPrisma.workOrderIssuanceDocument.findFirstOrThrow({ where: { workOrderId: woAdmin.workOrderId, version: 2 } });
    await expect404(await forge({ documentId: foreignDoc.id }), 'wrong document/version');
    // Not generated: a PENDING version.
    const pendingVersion = await testPrisma.workOrderIssuanceDocument.create({
      data: {
        organisationId: ctx.organisationId,
        workOrderId: valid.workOrderId,
        version: 3,
        status: 'PENDING',
        snapshot: {},
        generatedByUserId: ctx.userId,
      },
    });
    await expect404(await forge({ documentId: pendingVersion.id }), 'pending version');
    await testPrisma.workOrderIssuanceDocument.update({ where: { id: pendingVersion.id }, data: { status: 'FAILED' } });
    // Expired.
    await expect404(await forge({ expiresAt: new Date(Date.now() - 1000) }), 'expired');
    // Revoked.
    await expect404(await forge({ revokedAt: new Date(), revokedReason: 'STAFF_REVOKED' }), 'revoked');
    // The valid link still opens exactly its own version.
    const ok = await request(app).post(`/api/v1/work-order-documents/${raw}/download`);
    const own = await testPrisma.workOrderIssuanceDocument.findUniqueOrThrow({ where: { id: valid.documentId } });
    expect(ok.body.url).toBe(`https://s3.example.com/${own.storageKey}?ttl=60`);
    await testPrisma.workOrderIssuanceDocument.delete({ where: { id: pendingVersion.id } }).catch(() => undefined);
  });

  // M7 design §18.3 / contract §3 (B1): the cancellation assessment is an
  // operational + financial read — it now requires work_orders.manage AND
  // financials.view, so lot owners (financials.view only) are refused.
  it('cancellation-assessment read: work_orders.manage + financials.view (M7 §18.3)', async () => {
    const wo = ctx.workOrderId;
    await expectMatrix(
      'cancellation-assessment',
      { owner: 200, admin: 200, pm: 200, pmNoIssue: 200, fm: 403, committee: 403, lotOwner: 403, resident: 403, otherScheme: 403, otherOrg: 404 },
      (t) => request(app).get(`/api/v1/work-orders/${wo}/cancellation-assessment`).set(authHeader(t)),
    );
  });

  it('committee members (no financials.view) see no internal budget figures through the work-order APIs, and the contractor snapshot/PDF carries none and no committee material', async () => {
    const wo = ctx.workOrderId;
    const line = await testPrisma.financialBudgetLine.findUniqueOrThrow({ where: { id: ctx.lineId } });
    const forbidden = ['50000', '42000', ctx.lineId, line.financialFundId];
    // A forbidden value counts as leaked wherever it appears as its own token
    // (a JSON value, "50000.00", "AUD 50000", a path segment, ...), but not
    // as a coincidental run of characters inside some other identifier: cuids
    // and Date.now()-based codes are random alphanumerics that occasionally
    // contain "50000" or "42000" (e.g. organisationId "cmy7t2ph50000upd5…"),
    // which made a plain substring check fail at random (R-33).
    const leaks = (text: string, value: string) =>
      new RegExp(`(?<![A-Za-z0-9])${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9])`).test(text);
    for (const persona of ['committee', 'fm'] as const) {
      const detail = await request(app).get(`/api/v1/work-orders/${wo}`).set(authHeader(tokens[persona]));
      expect(detail.status).toBe(200);
      expect(detail.body.hasPurchaseCommitment).toBe(true);
      expect(detail.body.maintenanceRequest).toMatchObject({ financialFundId: null, financialBudgetLineId: null, estimatedExpenditure: null });
      const list = await request(app).get('/api/v1/work-orders').set(authHeader(tokens[persona]));
      const documentsList = await request(app).get(`/api/v1/work-orders/${wo}/issuance/documents`).set(authHeader(tokens[persona]));
      for (const body of [detail.body, list.body, documentsList.body]) {
        const json = JSON.stringify(body);
        for (const value of forbidden) expect(leaks(json, value), `${persona} leaks ${value}: ${json}`).toBe(false);
        expect(json).not.toMatch(/plannedAmount|availableAmount|"available"/);
      }
      expect((await request(app).get(`/api/v1/purchase-commitments/by-work-order/${wo}`).set(authHeader(tokens[persona]))).status).toBe(403);
    }

    const docs = await testPrisma.workOrderIssuanceDocument.findMany({ where: { workOrderId: wo, status: 'GENERATED' } });
    const allowedKeys = [
      'workOrderReference', 'jobReference', 'issuingOrganisationName', 'propertyName', 'propertyAddress', 'spaceName',
      'contractorName', 'governingQuoteDescription', 'scopeOfWork', 'inclusions', 'exclusions', 'amountExclGst', 'gstAmount',
      'approvedVariationsAmount', 'totalAmount', 'currencyCode', 'siteContactName', 'siteAccessInstructions', 'commencementDate',
      'completionDate', 'warrantyInfo', 'conditions', 'supportingDocumentNames', 'issuanceDate', 'issuedByName',
    ];
    for (const doc of docs) {
      expect(Object.keys(doc.snapshot as object).every((k) => allowedKeys.includes(k))).toBe(true);
      const snapshotText = JSON.stringify(doc.snapshot);
      const pdfText = extractPdfText(storage.objects.get(doc.storageKey!)!);
      expect(createHash('sha256').update(storage.objects.get(doc.storageKey!)!).digest('hex')).toBe(doc.pdfSha256);
      for (const text of [snapshotText, pdfText]) {
        for (const value of forbidden) expect(leaks(text, value), `snapshot/PDF leaks ${value}: ${text}`).toBe(false);
        expect(text).not.toMatch(/budget|committee|available/i);
      }
    }
  });

  it('cancel and commitment release: release needs financials.manage + financials.approve; cancelling an issued work order needs work_orders.issue', async () => {
    // Denied personas on the owner's work order (zero assessment = full release).
    const denied = { pmNoIssue: 403, fm: 403, committee: 403, lotOwner: 403, resident: 403, otherScheme: 403, otherOrg: 404 };
    await expectMatrix('cancel (denied)', denied, (t) =>
      request(app).post(`/api/v1/work-orders/${ctx.workOrderId}/cancel`).set(authHeader(t)).send({ reason: 'Not needed', obligationAssessment: ZERO }),
    );
    // Codes for the two capability-based service refusals.
    const fmRes = await request(app).post(`/api/v1/work-orders/${ctx.workOrderId}/cancel`).set(authHeader(tokens.fm)).send({ reason: 'x', obligationAssessment: ZERO });
    expect(fmRes.body.error.code).toBe('CANCELLATION_REQUIRES_ISSUE_AUTHORITY');
    const pmRelease = await request(app).post(`/api/v1/work-orders/${woPm.workOrderId}/cancel`).set(authHeader(tokens.pm)).send({ reason: 'x', obligationAssessment: ZERO });
    expect(pmRelease.status).toBe(403);
    expect(pmRelease.body.error.code).toBe('COMMITMENT_RELEASE_REQUIRES_FINANCIAL_APPROVAL');
    const pmMissing = await request(app).post(`/api/v1/work-orders/${woPm.workOrderId}/cancel`).set(authHeader(tokens.pm)).send({ reason: 'x' });
    expect(pmMissing.status).toBe(422);
    expect(pmMissing.body.error.code).toBe('OBLIGATION_ASSESSMENT_REQUIRED');
    expect((await testPrisma.workOrder.findUniqueOrThrow({ where: { id: ctx.workOrderId } })).status).toBe('ISSUED');

    // A property manager may still cancel with full retention (release 0).
    const pmRetain = await request(app)
      .post(`/api/v1/work-orders/${woPm.workOrderId}/cancel`)
      .set(authHeader(tokens.pm))
      .send({ reason: 'Contractor unavailable', obligationAssessment: { ...ZERO, workPerformedAmount: '8000' } });
    expect(pmRetain.status).toBe(200);
    // Owner and admin may release.
    expect((await request(app).post(`/api/v1/work-orders/${ctx.workOrderId}/cancel`).set(authHeader(tokens.owner)).send({ reason: 'Not needed', obligationAssessment: ZERO })).status).toBe(200);
    expect((await request(app).post(`/api/v1/work-orders/${woAdmin.workOrderId}/cancel`).set(authHeader(tokens.admin)).send({ reason: 'Not needed', obligationAssessment: ZERO })).status).toBe(200);
    const released = await testPrisma.purchaseCommitment.findMany({ where: { workOrderId: { in: [ctx.workOrderId, woAdmin.workOrderId, woPm.workOrderId] } } });
    expect(released.map((c) => c.releasedAmount.toFixed(2)).sort()).toEqual(['0.00', '8000.00', '8000.00']);
    // Every contractor link of the cancelled work orders is revoked.
    expect(await testPrisma.workOrderDocumentAccessToken.count({ where: { workOrderId: { in: [ctx.workOrderId, woAdmin.workOrderId, woPm.workOrderId] }, revokedAt: null } })).toBe(0);
  });
});
