import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * M7 B3a — design §8: the work order invoice entry lifecycle (staff entry,
 * linking an existing AP draft, update, unlink, reject), contractor invoice
 * submissions (convert / reject with a truthful contractor email) and the
 * staff SUPPLIER_INVOICE duplicate-document rule (§9 DUPLICATE_INVOICE_DOCUMENT).
 */

const storage = vi.hoisted(() => ({ objects: new Map<string, Buffer>() }));
const mail = vi.hoisted(() => ({ sendMock: vi.fn(async () => undefined) }));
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
vi.mock('../../src/lib/email.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/email.js')>();
  return { ...actual, emailService: { send: mail.sendMock }, isEmailSendSuppressed: () => false };
});

import { createApp } from '../../src/app.js';
import { resetDb, testPrisma } from '../helpers/db.js';
import { authHeader } from '../helpers/auth.js';
import { ap } from '../helpers/m7-fixtures.js';
import { TODAY, createInvoice, createInvoiceOk, invoiceSetup, woInvoices, type InvoiceCtx } from '../helpers/m7-invoice-fixtures.js';

const app = createApp();

async function uploadInvoiceDocument(ctx: InvoiceCtx, bytes: Buffer) {
  const presign = await request(app)
    .post(`/api/v1/work-orders/${ctx.workOrderId}/attachments/presign`)
    .set(authHeader(ctx.accessToken))
    .send({ kind: 'SUPPLIER_INVOICE', fileName: 'inv.pdf', contentType: 'application/pdf', fileSize: bytes.length });
  expect(presign.status, JSON.stringify(presign.body)).toBe(200);
  storage.objects.set(presign.body.storageKey, bytes);
  const res = await request(app)
    .post(`/api/v1/work-orders/${ctx.workOrderId}/attachments`)
    .set(authHeader(ctx.accessToken))
    .send({ kind: 'SUPPLIER_INVOICE', storageKey: presign.body.storageKey, fileName: 'inv.pdf', contentType: 'application/pdf', fileSize: bytes.length });
  return { res, storageKey: presign.body.storageKey as string };
}

function contractorSubmission(ctx: InvoiceCtx, data: { number: string; total: string; gst: string }) {
  return testPrisma.workOrderSubmission.create({
    data: {
      organisationId: ctx.organisationId,
      propertyId: ctx.property.id,
      workOrderId: ctx.workOrderId,
      contractorId: ctx.contractorId,
      kind: 'INVOICE',
      channel: 'CONTRACTOR_LINK',
      declaredInvoiceNumber: data.number,
      declaredInvoiceDate: new Date(`${TODAY}T00:00:00Z`),
      declaredTotalAmount: data.total,
      declaredGstAmount: data.gst,
      declaredCurrencyCode: 'AUD',
      declaredInvoiceKind: 'PROGRESS',
    },
  });
}

describe('M7 B3a — work order invoice entries', () => {
  beforeEach(async () => {
    await resetDb();
    vi.clearAllMocks();
    storage.objects.clear();
  });
  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('staff entry, list, update, unlink and reject', async () => {
    const ctx = await invoiceSetup(app, { amount: 10000 });
    const created = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '1200', description: 'Stage 1' });
    expect(created.invoice.totalAmount).toBe('1200.00');
    const match = await testPrisma.workOrderInvoiceMatch.findUniqueOrThrow({ where: { supplierInvoiceId: created.invoice.id } });
    expect(match.intakeChannel).toBe('STAFF_ENTRY');
    expect(match.status).toBe('DRAFT');
    expect(await testPrisma.activityEvent.count({ where: { eventType: 'WORK_ORDER_INVOICE_RECEIVED', entityId: ctx.workOrderId } })).toBe(1);

    const updated = await request(app)
      .patch(`${woInvoices(ctx.workOrderId)}/${created.invoice.id}`)
      .set(authHeader(ctx.accessToken))
      .send({ amount: '1300', description: 'Stage 1 (revised)' });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    expect(updated.body.invoice.totalAmount).toBe('1300.00');

    const list = await request(app).get(woInvoices(ctx.workOrderId)).set(authHeader(ctx.accessToken));
    expect(list.status).toBe(200);
    expect(list.body.invoices).toHaveLength(1);
    expect(list.body.summary.authorisedTotal).toBeTruthy();
    expect(list.body.pendingSubmissions).toEqual([]);

    const unlinked = await request(app)
      .post(`${woInvoices(ctx.workOrderId)}/${created.invoice.id}/unlink`)
      .set(authHeader(ctx.accessToken))
      .send({ reason: 'Entered against the wrong work order' });
    expect(unlinked.status, JSON.stringify(unlinked.body)).toBe(200);
    expect(unlinked.body.invoice.status).toBe('VOID');
    expect(unlinked.body.match.status).toBe('UNLINKED');

    const second = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '900' });
    const rejected = await request(app)
      .post(`${woInvoices(ctx.workOrderId)}/${second.invoice.id}/reject`)
      .set(authHeader(ctx.accessToken))
      .send({ reason: 'Charges for work not performed' });
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(200);
    expect(rejected.body.invoice.status).toBe('VOID');
    expect(rejected.body.match.status).toBe('REJECTED');
    expect(rejected.body.contractorEmailStatus).toBeNull(); // staff entry: no contractor email
    expect(mail.sendMock.mock.calls.filter((c) => /Invoice submission not accepted/.test(JSON.stringify(c)))).toHaveLength(0);

    // Updates on a non-draft are refused.
    const late = await request(app).patch(`${woInvoices(ctx.workOrderId)}/${second.invoice.id}`).set(authHeader(ctx.accessToken)).send({ amount: '1' });
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe('INVOICE_NOT_DRAFT');
  });

  it('links an existing unlinked AP draft, never an approved or already-linked one', async () => {
    const ctx = await invoiceSetup(app, { amount: 10000 });
    const draft = await request(app)
      .post(`${ap(ctx.property.id)}/invoices`)
      .set(authHeader(ctx.accessToken))
      .send({ supplierId: ctx.supplierId, financialFundId: ctx.administrationFundId, expenseAccountId: ctx.expenseId, invoiceNumber: 'AP-77', invoiceDate: TODAY, dueDate: TODAY, amount: 400, gstAmount: 0 });
    expect(draft.status).toBe(201);
    const link = () =>
      request(app)
        .post(`${woInvoices(ctx.workOrderId)}/link`)
        .set(authHeader(ctx.accessToken))
        .send({ supplierInvoiceId: draft.body.id, invoiceKind: 'PROGRESS', declaredCurrencyCode: 'AUD' });
    const linked = await link();
    expect(linked.status, JSON.stringify(linked.body)).toBe(201);
    expect(linked.body.match.intakeChannel).toBe('LINKED_EXISTING');
    expect((await link()).body.error.code).toBe('INVOICE_LINK_CHANGED');

    const approved = await request(app)
      .post(`${ap(ctx.property.id)}/invoices`)
      .set(authHeader(ctx.accessToken))
      .send({ supplierId: ctx.supplierId, financialFundId: ctx.administrationFundId, expenseAccountId: ctx.expenseId, invoiceNumber: 'AP-78', invoiceDate: TODAY, dueDate: TODAY, amount: 50, gstAmount: 0 });
    const approval = await request(app).post(`${ap(ctx.property.id)}/invoices/${approved.body.id}/approve`).set(authHeader(ctx.accessToken));
    expect(approval.status, JSON.stringify(approval.body)).toBe(201);
    const refused = await request(app)
      .post(`${woInvoices(ctx.workOrderId)}/link`)
      .set(authHeader(ctx.accessToken))
      .send({ supplierInvoiceId: approved.body.id, invoiceKind: 'PROGRESS', declaredCurrencyCode: 'AUD' });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('INVOICE_NOT_DRAFT');
  });

  it('converts a contractor invoice submission and rejects another with a truthful email', async () => {
    const ctx = await invoiceSetup(app, { amount: 10000 });
    const toConvert = await contractorSubmission(ctx, { number: 'C-100', total: '2000.00', gst: '0.00' });
    const toReject = await contractorSubmission(ctx, { number: 'C-101', total: '500.00', gst: '0.00' });

    const list = await request(app).get(woInvoices(ctx.workOrderId)).set(authHeader(ctx.accessToken));
    expect(list.body.pendingSubmissions.map((s: { id: string }) => s.id).sort()).toEqual([toConvert.id, toReject.id].sort());

    const converted = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, {
      fromSubmissionId: toConvert.id,
      invoiceNumber: undefined,
      invoiceDate: undefined,
      gstAmount: undefined,
      invoiceKind: undefined,
    });
    expect(converted.invoice.invoiceNumber).toBe('C-100');
    expect(converted.invoice.totalAmount).toBe('2000.00');
    expect((await testPrisma.workOrderInvoiceMatch.findUniqueOrThrow({ where: { supplierInvoiceId: converted.invoice.id } })).intakeChannel).toBe('CONTRACTOR_SUBMISSION');
    const after = await testPrisma.workOrderSubmission.findUniqueOrThrow({ where: { id: toConvert.id } });
    expect(after.status).toBe('CONVERTED');
    expect(after.convertedSupplierInvoiceId).toBe(converted.invoice.id);
    const again = await createInvoice(app, ctx.accessToken, ctx.workOrderId, { fromSubmissionId: toConvert.id });
    expect(again.status).toBe(409);

    const rejected = await request(app)
      .post(`/api/v1/work-orders/${ctx.workOrderId}/invoice-submissions/${toReject.id}/reject`)
      .set(authHeader(ctx.accessToken))
      .send({ reason: 'Please itemise the labour and materials' });
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(200);
    expect(rejected.body.submission.status).toBe('REJECTED');
    expect(rejected.body.contractorEmailStatus).toBe('SENT');
    const contractorMail = mail.sendMock.mock.calls.filter((c) => /Invoice submission not accepted/.test(JSON.stringify(c)));
    expect(contractorMail, JSON.stringify(mail.sendMock.mock.calls)).toHaveLength(1);
    expect(JSON.stringify(contractorMail[0])).toContain('Please itemise the labour and materials');
  });

  it('staff SUPPLIER_INVOICE documents cannot be recorded twice', async () => {
    const ctx = await invoiceSetup(app, { amount: 10000 });
    const bytes = Buffer.from('%PDF-1.4\n% invoice C-200\n%%EOF\n');
    const first = await uploadInvoiceDocument(ctx, bytes);
    expect(first.res.status, JSON.stringify(first.res.body)).toBe(201);
    const created = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '700', invoiceDocumentId: first.res.body.id });
    expect(created.evaluation.findings.map((f) => f.code)).not.toContain('INVOICE_DOCUMENT_MISSING');

    const dupe = await uploadInvoiceDocument(ctx, bytes);
    expect(dupe.res.status).toBe(409);
    expect(dupe.res.body.error.code).toBe('DUPLICATE_INVOICE_DOCUMENT');
    expect(dupe.res.body.error.details.duplicateAttachmentId).toBe(first.res.body.id);
    expect(storage.objects.has(dupe.storageKey)).toBe(false);

    const reuse = await createInvoice(app, ctx.accessToken, ctx.workOrderId, { amount: '701', invoiceDocumentId: first.res.body.id });
    expect(reuse.status).toBe(409);
    expect(reuse.body.error.code).toBe('DUPLICATE_INVOICE_DOCUMENT');
  });
});
