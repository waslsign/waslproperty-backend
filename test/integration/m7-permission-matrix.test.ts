import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * M7 B3b — design §18.2, the full M7 permission matrix against the real
 * routes (backend enforcement, independent of the UI). The completion rows
 * (completion read; accept / request changes / progress / evidence upload;
 * requirement exception; submission links (completion + invoice); invoice
 * document download; resident feedback) are asserted in
 * m7-completion-permissions.test.ts (B2) and repeated here only where an
 * invoice is involved. This file covers the financial rows plus the B3b
 * reads (financial status, history, extraction).
 *
 * "2xx" = the capability gate let the call through (the business outcome
 * may still be a 409/422, which is asserted as "not 401/403/404").
 */

const storage = vi.hoisted(() => ({ objects: new Map<string, Buffer>() }));
vi.mock('../../src/lib/s3.js', () => ({
  putObjectBytes: vi.fn(async (key: string, bytes: Buffer) => {
    storage.objects.set(key, Buffer.from(bytes));
  }),
  getObjectBytes: vi.fn(async (key: string) => storage.objects.get(key) ?? Buffer.from('%PDF-1.4\n%%EOF\n')),
  deleteObjectBestEffort: vi.fn(async () => undefined),
  presignGet: vi.fn(async (key: string) => `https://s3.example.com/${key}?download=1`),
  presignPut: vi.fn(async (key: string) => `https://s3.example.com/${key}?upload=1`),
}));

import { createApp } from '../../src/app.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import { authHeader } from '../helpers/auth.js';
import { issuanceFixtures } from '../helpers/workOrderIssuanceFixtures.js';
import { ap, roleToken } from '../helpers/m7-fixtures.js';
import { approve, createInvoiceOk, invoiceSetup, type InvoiceCtx } from '../helpers/m7-invoice-fixtures.js';

const app = createApp();
const f = issuanceFixtures(app);

type Persona = 'owner' | 'admin' | 'pm' | 'fm' | 'committee' | 'lotOwner' | 'resident' | 'otherScheme' | 'otherOrg';
const ALL: Persona[] = ['owner', 'admin', 'pm', 'fm', 'committee', 'lotOwner', 'resident', 'otherScheme', 'otherOrg'];
const PASSED = 'passed'; // through the gate: any status other than 401/403/404

let ctx: InvoiceCtx;
let tokens: Record<Persona, string>;
let invoiceDocumentId: string;

async function expectMatrix(
  label: string,
  expected: Record<Persona, number | typeof PASSED>,
  call: (token: string, persona: Persona) => Promise<request.Response> | request.Test,
) {
  for (const persona of ALL) {
    const res = await call(tokens[persona], persona);
    const want = expected[persona];
    if (want === PASSED) expect([401, 403, 404], `${label} as ${persona}: ${res.status} ${JSON.stringify(res.body)}`).not.toContain(res.status);
    else expect(res.status, `${label} as ${persona}: ${JSON.stringify(res.body)}`).toBe(want);
  }
}

const FIN_READ = { owner: 200, admin: 200, pm: 200, fm: 403, committee: 403, lotOwner: 403, resident: 403, otherScheme: 403, otherOrg: 404 } as const;
const FIN_ORG_ONLY = { fm: 403, committee: 403, lotOwner: 403, resident: 403, otherScheme: 403, otherOrg: 404, pm: 403 } as const;

async function uploadInvoiceDocument(token: string) {
  const bytes = Buffer.from(`%PDF-1.4\n% ${Math.random()}\n%%EOF\n`);
  const presign = await request(app)
    .post(`/api/v1/work-orders/${ctx.workOrderId}/attachments/presign`)
    .set(authHeader(token))
    .send({ kind: 'SUPPLIER_INVOICE', fileName: 'inv.pdf', contentType: 'application/pdf', fileSize: bytes.length });
  expect(presign.status, JSON.stringify(presign.body)).toBe(200);
  storage.objects.set(presign.body.storageKey, bytes);
  const res = await request(app)
    .post(`/api/v1/work-orders/${ctx.workOrderId}/attachments`)
    .set(authHeader(token))
    .send({ kind: 'SUPPLIER_INVOICE', storageKey: presign.body.storageKey, fileName: 'inv.pdf', contentType: 'application/pdf', fileSize: bytes.length });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}

describe('M7 B3b — permission matrix (§18.2)', () => {
  beforeAll(async () => {
    await resetDb();
    ctx = await invoiceSetup(app, { amount: 10000 });
    const a = ctx.property.id;
    const propertyB = await f.createProperty(ctx.accessToken);
    const other = await f.registerAuOrg();
    tokens = {
      owner: ctx.accessToken,
      admin: await f.orgAdminToken(ctx.organisationId),
      pm: await roleToken(app, ctx.accessToken, ctx.organisationId, a, 'PROPERTY_MANAGER'),
      fm: await roleToken(app, ctx.accessToken, ctx.organisationId, a, 'FACILITY_MANAGER'),
      committee: await roleToken(app, ctx.accessToken, ctx.organisationId, a, 'COMMITTEE_MEMBER'),
      lotOwner: await roleToken(app, ctx.accessToken, ctx.organisationId, a, 'OWNER'),
      resident: await roleToken(app, ctx.accessToken, ctx.organisationId, a, 'RESIDENT'),
      otherScheme: await roleToken(app, ctx.accessToken, ctx.organisationId, propertyB.id, 'PROPERTY_MANAGER'),
      otherOrg: other.accessToken,
    };
    invoiceDocumentId = await uploadInvoiceDocument(ctx.accessToken);
  }, 60_000);

  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('finance reads: invoice list / match / financial status / closeout readiness / extraction read', async () => {
    const inv = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '100' });
    const wo = `/api/v1/work-orders/${ctx.workOrderId}`;
    await expectMatrix('invoice list', FIN_READ, (t) => request(app).get(`${wo}/invoices`).set(authHeader(t)));
    await expectMatrix('invoice match', FIN_READ, (t) => request(app).get(`${wo}/invoices/${inv.invoice.id}/match`).set(authHeader(t)));
    await expectMatrix('financial status', FIN_READ, (t) => request(app).get(`${wo}/financial-status`).set(authHeader(t)));
    await expectMatrix('closeout readiness', FIN_READ, (t) => request(app).get(`${wo}/financial-closeout`).set(authHeader(t)));
    await expectMatrix('extraction read', FIN_READ, (t) => request(app).get(`${wo}/invoice-documents/${invoiceDocumentId}/extraction`).set(authHeader(t)));
    await expectMatrix('invoice document download', FIN_READ, (t) =>
      request(app).get(`${wo}/attachments/${invoiceDocumentId}/download`).set(authHeader(t)),
    );
  });

  it('history: work_orders.view holders (filtered); lot owner / resident / other scheme 403; other org 404', async () => {
    await expectMatrix(
      'history',
      { owner: 200, admin: 200, pm: 200, fm: 200, committee: 200, lotOwner: 403, resident: 403, otherScheme: 403, otherOrg: 404 },
      (t) => request(app).get(`/api/v1/work-orders/${ctx.workOrderId}/history`).set(authHeader(t)),
    );
    // FM (no financials.view) sees no financial entries.
    const fm = await request(app).get(`/api/v1/work-orders/${ctx.workOrderId}/history`).set(authHeader(tokens.fm));
    expect(fm.body.viewer).toEqual({ financialDetails: false, operationalNotes: true });
    expect((fm.body.entries as Array<{ kind: string; eventType: string | null; refs: { entityType: string; entityId: string } }>).some(
      (e) => ['LEDGER', 'PAYMENT', 'COMMITMENT_EVENT'].includes(e.kind) || e.refs.entityId === invoiceDocumentId || (e.eventType ?? '').startsWith('PURCHASE_COMMITMENT_'),
    )).toBe(false);
  });

  it('invoice create / link / edit / extraction request: financials.manage (org OWNER/ADMIN by default)', async () => {
    let n = 0;
    await expectMatrix('invoice create', { owner: 201, admin: 201, ...FIN_ORG_ONLY }, (t) =>
      request(app)
        .post(`/api/v1/work-orders/${ctx.workOrderId}/invoices`)
        .set(authHeader(t))
        .send({ invoiceNumber: `PM-${(n += 1)}`, invoiceDate: new Date().toISOString().slice(0, 10), dueDate: new Date().toISOString().slice(0, 10), amount: '10', invoiceKind: 'PROGRESS' }),
    );
    const draft = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '20' });
    await expectMatrix('invoice edit', { owner: 200, admin: 200, ...FIN_ORG_ONLY }, (t) =>
      request(app).patch(`/api/v1/work-orders/${ctx.workOrderId}/invoices/${draft.invoice.id}`).set(authHeader(t)).send({ description: 'Edited' }),
    );
    await expectMatrix('invoice link', { owner: PASSED, admin: PASSED, ...FIN_ORG_ONLY }, (t) =>
      request(app)
        .post(`/api/v1/work-orders/${ctx.workOrderId}/invoices/link`)
        .set(authHeader(t))
        .send({ supplierInvoiceId: draft.invoice.id, invoiceKind: 'PROGRESS', declaredCurrencyCode: 'AUD' }),
    );
    // AI is off for this organisation: the gate passes, then 503 AI_UNAVAILABLE.
    await expectMatrix('extraction request', { owner: 503, admin: 503, ...FIN_ORG_ONLY }, (t) =>
      request(app).post(`/api/v1/work-orders/${ctx.workOrderId}/invoice-documents/${invoiceDocumentId}/extraction`).set(authHeader(t)),
    );
  });

  it('invoice approve / reverse, generic approve of a linked invoice, obligation exception: financials.approve (+ work_orders.issue)', async () => {
    const owners = { owner: await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '30' }), admin: await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '31' }) };
    const denied = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '32' });
    const idFor = (p: Persona) => (p === 'owner' || p === 'admin' ? owners[p].invoice.id : denied.invoice.id);
    const ack = async (id: string) =>
      ((await request(app).get(`/api/v1/work-orders/${ctx.workOrderId}/invoices/${id}/match`).set(authHeader(ctx.accessToken))).body.findings as Array<{ code: string; severity: string }>)
        .filter((x) => x.severity === 'WARNING')
        .map((x) => x.code);
    await expectMatrix('invoice approve', { owner: 201, admin: 201, ...FIN_ORG_ONLY }, async (t, p) =>
      approve(app, t, ctx.workOrderId, idFor(p), { acknowledgedWarningCodes: await ack(idFor(p)) }, `perm-${p}`),
    );
    await expectMatrix('invoice reverse', { owner: 200, admin: 200, ...FIN_ORG_ONLY }, (t, p) =>
      request(app).post(`/api/v1/work-orders/${ctx.workOrderId}/invoices/${p === 'owner' || p === 'admin' ? idFor(p) : owners.owner.invoice.id}/reverse`).set(authHeader(t)).send({ reason: 'Credited in full' }),
    );
    const generic = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '33' });
    const genericCodes = await ack(generic.invoice.id);
    await expectMatrix('generic approve (linked)', { owner: 201, admin: PASSED, ...FIN_ORG_ONLY }, (t, p) =>
      request(app)
        .post(`${ap(ctx.property.id)}/invoices/${generic.invoice.id}/approve`)
        .set(authHeader(t))
        .set('Idempotency-Key', `generic-${p}`)
        .send({ acknowledgedWarningCodes: genericCodes }),
    );
    // A live work order: past the gate the business rule answers 409.
    await expectMatrix('obligation exception', { owner: 409, admin: 409, ...FIN_ORG_ONLY }, (t) =>
      request(app)
        .post(`/api/v1/work-orders/${ctx.workOrderId}/obligation-exceptions`)
        .set(authHeader(t))
        .send({ supplierInvoiceId: denied.invoice.id, reason: 'Contractor completed extra make-safe work', expectedAdditionalAmount: '10' }),
    );
    await expectMatrix('valuation basis correction', { owner: PASSED, admin: PASSED, ...FIN_ORG_ONLY }, (t) =>
      request(app)
        .post(`/api/v1/work-orders/${ctx.workOrderId}/commitment/valuation-basis-correction`)
        .set(authHeader(t))
        .send({ authorisedTotalExclGst: '9500.00', reason: 'Scheme is GST registered' }),
    );
  });

  it('financial closeout: financials.manage + financials.approve; PM/FM/committee get CLOSEOUT_REQUIRES_FINANCIAL_APPROVAL', async () => {
    const body = { noFurtherObligationsConfirmed: true, noFurtherInvoicesExpected: true, expectedReleaseAmount: '0.00' };
    // Owner/admin pass the gate; the not-yet-completed work order is then blocked (422).
    await expectMatrix(
      'financial closeout',
      { owner: 422, admin: 422, pm: 403, fm: 403, committee: 403, lotOwner: 403, resident: 403, otherScheme: 403, otherOrg: 404 },
      (t) => request(app).post(`/api/v1/work-orders/${ctx.workOrderId}/financial-closeout`).set(authHeader(t)).send(body),
    );
    for (const p of ['pm', 'fm', 'committee'] as const) {
      const res = await request(app).post(`/api/v1/work-orders/${ctx.workOrderId}/financial-closeout`).set(authHeader(tokens[p])).send(body);
      expect(res.body.error.code, p).toBe('CLOSEOUT_REQUIRES_FINANCIAL_APPROVAL');
    }
    expect(await testPrisma.workOrderFinancialCloseout.count()).toBe(0);
  });

  it('cancellation-assessment read (tightened, §18.3): work_orders.manage + financials.view', async () => {
    await expectMatrix(
      'cancellation assessment',
      { owner: 200, admin: 200, pm: 200, fm: 403, committee: 403, lotOwner: 403, resident: 403, otherScheme: 403, otherOrg: 404 },
      (t) => request(app).get(`/api/v1/work-orders/${ctx.workOrderId}/cancellation-assessment`).set(authHeader(t)),
    );
  });
});
