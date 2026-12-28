import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * M7 B2 — design §18.2, the completion rows of the permission matrix,
 * against the real routes. Personas as in the M6 matrix (OrgRole.OWNER is
 * the organisation owner; PropertyRole.OWNER is a lot owner). B3's
 * m7-permission-matrix covers the invoice / closeout rows.
 *
 *   Completion read                         200 owner/admin/pm/fm/committee, 403 lot owner/resident/other scheme, 404 other org
 *   Accept / request changes / progress /
 *   evidence upload                         200 owner/admin/pm/fm, 403 committee/lot owner/resident/other scheme, 404 other org
 *   Requirement exception                   200 owner/admin/pm, 403 fm and below, 404 other org
 *   Submission link (completion)            200 owner/admin/pm/fm, 403 below, 404 other org
 *   Submission link (invoice)               200 owner/admin, 403 pm/fm and below, 404 other org
 *   Invoice document download               200 owner/admin/pm, 403 fm and below, 404 other org
 *   Resident completion feedback            404 other org (the reporter's own 201 is in m7-completion-lifecycle)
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
import { authHeader } from '../helpers/auth.js';
import { issuanceFixtures } from '../helpers/workOrderIssuanceFixtures.js';

const app = createApp();
const f = issuanceFixtures(app);
const PDF = Buffer.from('%PDF-1.4\n% evidence\n%%EOF\n');

type Persona = 'owner' | 'admin' | 'pm' | 'fm' | 'committee' | 'lotOwner' | 'resident' | 'otherScheme' | 'otherOrg';
type Ctx = Awaited<ReturnType<typeof f.standardSetup>>;

let ctx: Ctx;
let tokens: Record<Persona, string>;
/** One issued work order per persona allowed to accept. */
let perPersona: Record<'owner' | 'admin' | 'pm' | 'fm', string>;

async function expectMatrix(label: string, expected: Partial<Record<Persona, number>>, call: (token: string, persona: Persona) => request.Test) {
  for (const persona of Object.keys(expected) as Persona[]) {
    const res = await call(tokens[persona], persona);
    expect(res.status, `${label} as ${persona}: ${JSON.stringify(res.body)}`).toBe(expected[persona]);
  }
}

const BELOW_MANAGE = { committee: 403, lotOwner: 403, resident: 403, otherScheme: 403, otherOrg: 404 } as const;
const BELOW_ISSUE = { fm: 403, ...BELOW_MANAGE } as const;
const BELOW_VIEW = { lotOwner: 403, resident: 403, otherScheme: 403, otherOrg: 404 } as const;
const MANAGERS = ['owner', 'admin', 'pm', 'fm'] as const;

async function staffEvidence(token: string, workOrderId: string, kind: string) {
  const presign = await request(app)
    .post(`/api/v1/work-orders/${workOrderId}/attachments/presign`)
    .set(authHeader(token))
    .send({ kind, fileName: 'doc.pdf', contentType: 'application/pdf', fileSize: PDF.length });
  if (presign.status !== 200) return presign;
  storage.objects.set(presign.body.storageKey, PDF);
  return request(app)
    .post(`/api/v1/work-orders/${workOrderId}/attachments`)
    .set(authHeader(token))
    .send({ kind, storageKey: presign.body.storageKey, fileName: 'doc.pdf', contentType: 'application/pdf', fileSize: PDF.length });
}

describe('M7 B2 — completion permission matrix (§18.2)', () => {
  beforeAll(async () => {
    await resetDb();
    ctx = await f.standardSetup();
    const a = ctx.property.id;
    expect((await f.issue(ctx.accessToken, ctx.workOrderId)).status).toBe(200);
    const wos: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const wo = await f.buildReadyWorkOrder(ctx.accessToken, a, 1000, ctx.allocation);
      expect((await f.issue(ctx.accessToken, wo.workOrderId)).status).toBe(200);
      wos.push(wo.workOrderId);
    }
    perPersona = { owner: wos[0]!, admin: wos[1]!, pm: wos[2]!, fm: wos[3]! };
    const propertyB = await f.createProperty(ctx.accessToken);
    const other = await f.registerAuOrg();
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

  it('completion read: work_orders.view holders, committee with operational notes stripped', async () => {
    const wo = ctx.workOrderId;
    const progress = await request(app)
      .post(`/api/v1/work-orders/${wo}/progress-updates`)
      .set(authHeader(tokens.owner))
      .send({ notes: 'Internal: tenant was difficult' });
    expect(progress.status).toBe(201);
    await expectMatrix('completion read', { owner: 200, admin: 200, pm: 200, fm: 200, committee: 200, ...BELOW_VIEW }, (t) =>
      request(app).get(`/api/v1/work-orders/${wo}/completion`).set(authHeader(t)),
    );
    const committee = await request(app).get(`/api/v1/work-orders/${wo}/completion`).set(authHeader(tokens.committee));
    expect(committee.body.submissions[0].notes).toBeNull();
    expect(committee.body.links).toBeNull();
    expect(committee.body.viewer).toMatchObject({ canManage: false, canGrantException: false });
    const owner = await request(app).get(`/api/v1/work-orders/${wo}/completion`).set(authHeader(tokens.owner));
    expect(owner.body.submissions[0].notes).toBe('Internal: tenant was difficult');
    expect(owner.body.viewer).toMatchObject({ canManage: true, canGrantException: true, canViewFinancials: true, canRequestInvoiceLink: true });
    const pm = await request(app).get(`/api/v1/work-orders/${wo}/completion`).set(authHeader(tokens.pm));
    expect(pm.body.viewer).toMatchObject({ canManage: true, canGrantException: true, canRequestInvoiceLink: false });
  });

  it('progress, evidence upload and completion report: work_orders.manage', async () => {
    const wo = ctx.workOrderId;
    await expectMatrix('progress', { ...Object.fromEntries(MANAGERS.map((p) => [p, 201])), ...BELOW_MANAGE }, (t) =>
      request(app).post(`/api/v1/work-orders/${wo}/progress-updates`).set(authHeader(t)).send({ notes: 'On site' }),
    );
    await expectMatrix('evidence presign', { ...Object.fromEntries(MANAGERS.map((p) => [p, 200])), ...BELOW_MANAGE }, (t) =>
      request(app)
        .post(`/api/v1/work-orders/${wo}/attachments/presign`)
        .set(authHeader(t))
        .send({ kind: 'COMPLETION_PHOTO', fileName: 'a.pdf', contentType: 'application/pdf', fileSize: 10 }),
    );
    for (const persona of MANAGERS) expect((await staffEvidence(tokens[persona], wo, 'COMPLETION_REPORT')).status, persona).toBe(201);
    await expectMatrix('evidence register (denied)', BELOW_MANAGE, (t) =>
      request(app)
        .post(`/api/v1/work-orders/${wo}/attachments`)
        .set(authHeader(t))
        .send({ kind: 'COMPLETION_REPORT', storageKey: 'x', fileName: 'doc.pdf', contentType: 'application/pdf', fileSize: 10 }),
    );
    await expectMatrix('completion report (denied)', BELOW_MANAGE, (t) =>
      request(app).post(`/api/v1/work-orders/${wo}/completion/submissions`).set(authHeader(t)).send({ notes: 'Done', completedOn: '2026-12-20' }),
    );
  });

  it('request changes and accept: work_orders.manage', async () => {
    for (const persona of MANAGERS) {
      const wo = perPersona[persona];
      const report = await request(app)
        .post(`/api/v1/work-orders/${wo}/completion/submissions`)
        .set(authHeader(tokens[persona]))
        .send({ notes: 'Done', completedOn: '2026-12-20' });
      expect(report.status, persona).toBe(201);
      await expectMatrix(`request changes (denied) on ${persona}'s work order`, BELOW_MANAGE, (t) =>
        request(app).post(`/api/v1/work-orders/${wo}/completion/submissions/${report.body.id}/request-changes`).set(authHeader(t)).send({ reason: 'More photos' }),
      );
      const changes = await request(app)
        .post(`/api/v1/work-orders/${wo}/completion/submissions/${report.body.id}/request-changes`)
        .set(authHeader(tokens[persona]))
        .send({ reason: 'More photos' });
      expect(changes.status, persona).toBe(200);
      await expectMatrix(`accept (denied) on ${persona}'s work order`, BELOW_MANAGE, (t) =>
        request(app).post(`/api/v1/work-orders/${wo}/completion/accept`).set(authHeader(t)).send({}),
      );
      const accepted = await request(app).post(`/api/v1/work-orders/${wo}/completion/accept`).set(authHeader(tokens[persona])).send({});
      expect(accepted.status, `${persona}: ${JSON.stringify(accepted.body)}`).toBe(200);
    }
  });

  it('submission links: completion for work_orders.manage, invoice also needs financials.manage', async () => {
    const wo = ctx.workOrderId;
    await expectMatrix('completion link', { ...Object.fromEntries(MANAGERS.map((p) => [p, 201])), ...BELOW_MANAGE }, (t) =>
      request(app).post(`/api/v1/work-orders/${wo}/submission-links`).set(authHeader(t)).send({ purposes: ['COMPLETION_FEEDBACK'] }),
    );
    await expectMatrix('invoice link', { owner: 201, admin: 201, pm: 403, fm: 403, ...BELOW_MANAGE }, (t) =>
      request(app).post(`/api/v1/work-orders/${wo}/submission-links`).set(authHeader(t)).send({ purposes: ['INVOICE'] }),
    );
    await expectMatrix('list links', { ...Object.fromEntries(MANAGERS.map((p) => [p, 200])), ...BELOW_MANAGE }, (t) =>
      request(app).get(`/api/v1/work-orders/${wo}/submission-links`).set(authHeader(t)),
    );
  });

  it('invoice documents: upload needs financials.manage, download financials.view', async () => {
    const wo = ctx.workOrderId;
    await expectMatrix('invoice document presign', { owner: 200, admin: 200, pm: 403, fm: 403, ...BELOW_MANAGE }, (t) =>
      request(app)
        .post(`/api/v1/work-orders/${wo}/attachments/presign`)
        .set(authHeader(t))
        .send({ kind: 'SUPPLIER_INVOICE', fileName: 'inv.pdf', contentType: 'application/pdf', fileSize: 10 }),
    );
    const invoiceDoc = await staffEvidence(tokens.owner, wo, 'SUPPLIER_INVOICE');
    expect(invoiceDoc.status).toBe(201);
    await expectMatrix('invoice document download', { owner: 200, admin: 200, pm: 200, fm: 403, committee: 403, ...BELOW_VIEW }, (t) =>
      request(app).get(`/api/v1/work-orders/${wo}/attachments/${invoiceDoc.body.id}/download`).set(authHeader(t)),
    );
    // Without financials.view the invoice document is not even listed.
    const fm = await request(app).get(`/api/v1/work-orders/${wo}/completion`).set(authHeader(tokens.fm));
    expect(fm.body.attachments.some((a: { kind: string }) => a.kind === 'SUPPLIER_INVOICE')).toBe(false);
  });

  it('requirement exception: work_orders.issue', async () => {
    const wo = ctx.workOrderId;
    const policy = await request(app)
      .put(`/api/v1/completion-policies/properties/${ctx.property.id}`)
      .set(authHeader(tokens.owner))
      .send({
        requirements: ['COMPLIANCE_CERTIFICATE', 'WARRANTY', 'INSPECTION_REPORT'].map((kind) => ({ kind, exceptionPolicy: 'ALLOWED_WITH_AUTHORITY' })),
      });
    expect(policy.status, JSON.stringify(policy.body)).toBe(200);
    const items = (await request(app).get(`/api/v1/work-orders/${wo}/completion`).set(authHeader(tokens.owner))).body.requirements.items as Array<{
      requirementId: string;
    }>;
    const reason = 'Authorised by the strata manager on site.';
    await expectMatrix('exception (denied)', BELOW_ISSUE, (t) =>
      request(app).post(`/api/v1/work-orders/${wo}/completion/requirement-exceptions`).set(authHeader(t)).send({ requirementId: items[0]!.requirementId, reason }),
    );
    for (const [i, persona] of (['owner', 'admin', 'pm'] as const).entries()) {
      const res = await request(app)
        .post(`/api/v1/work-orders/${wo}/completion/requirement-exceptions`)
        .set(authHeader(tokens[persona]))
        .send({ requirementId: items[i]!.requirementId, reason });
      expect(res.status, `${persona}: ${JSON.stringify(res.body)}`).toBe(201);
    }
    // Completion policies themselves: organisation owner / admin only.
    await expectMatrix('property completion policy read', { owner: 200, admin: 200, pm: 403, fm: 403, committee: 403, lotOwner: 403, resident: 403, otherScheme: 403, otherOrg: 404 }, (t) =>
      request(app).get(`/api/v1/completion-policies/properties/${ctx.property.id}`).set(authHeader(t)),
    );
  });

  it('resident completion feedback: another organisation gets 404', async () => {
    const res = await request(app)
      .post(`/api/v1/maintenance-requests/${ctx.maintenanceRequestId}/completion-feedback`)
      .set(authHeader(tokens.otherOrg))
      .send({ rating: 5 });
    expect(res.status).toBe(404);
    // A lot owner who is not the reporter also gets 404.
    expect(
      (await request(app).post(`/api/v1/maintenance-requests/${ctx.maintenanceRequestId}/completion-feedback`).set(authHeader(tokens.lotOwner)).send({ rating: 5 }))
        .status,
    ).toBe(404);
  });
});
