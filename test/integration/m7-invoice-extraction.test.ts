import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * M7 B3b — design §17 (client §7). AI-assisted invoice extraction reuses the
 * M5 pipeline (ProcessingJob + OCR provider + interpretDocument redaction /
 * audit / budget). The OCR provider, S3 and the AI provider are mocked — no
 * real OCR or AI call runs. AI writes only extraction rows; humans correct /
 * accept and apply to a DRAFT invoice; approval stays a separate
 * financials.approve action. With AI disabled, extraction returns 503
 * AI_UNAVAILABLE and every manual route still works.
 */

const h = vi.hoisted(() => ({
  objects: new Map<string, Buffer>(),
  extractMock: vi.fn(),
  chatMock: vi.fn(),
  getAiProviderMock: vi.fn(),
  platformAi: { enabled: true },
}));

vi.mock('../../src/lib/s3.js', () => ({
  putObjectBytes: vi.fn(async (key: string, bytes: Buffer) => {
    h.objects.set(key, Buffer.from(bytes));
  }),
  getObjectBytes: vi.fn(async (key: string) => h.objects.get(key) ?? Buffer.from('%PDF-1.4\n%%EOF\n')),
  deleteObjectBestEffort: vi.fn(async () => undefined),
  presignGet: vi.fn(async (key: string) => `https://s3.example.com/${key}?download=1`),
  presignPut: vi.fn(async (key: string) => `https://s3.example.com/${key}?upload=1`),
}));
vi.mock('../../src/modules/property-documents/providers/pdf-ocr-extraction.provider.js', () => ({
  PdfOcrExtractionProvider: class {
    name = 'mock-ocr';
    extract = h.extractMock;
  },
}));
vi.mock('../../src/modules/ai/providers/provider-factory.js', () => ({
  getAiProvider: h.getAiProviderMock,
  isAiPlatformAvailable: () => h.platformAi.enabled,
}));

const { createApp } = await import('../../src/app.js');
const { resetDb, testPrisma } = await import('../helpers/db.js');
const { authHeader } = await import('../helpers/auth.js');
const { roleToken, commitmentFor } = await import('../helpers/m7-fixtures.js');
const { approveAcknowledged, createInvoiceOk, invoiceSetup } = await import('../helpers/m7-invoice-fixtures.js');
const { getOnboardingJobRunner } = await import('../../src/modules/onboarding/processing/onboarding-job-scheduler.js');
const { createWorkOrderInvoiceExtractionJobHandler } = await import('../../src/modules/work-orders/invoice-extraction.worker.js');

const app = createApp();
const VALID_ABN = '51824753556';
type Ctx = Awaited<ReturnType<typeof invoiceSetup>>;

function wrapped<T>(value: T | null, pageNumber: number | null = 1) {
  return { value, pageNumber };
}
function aiInvoice(workOrderReference: string, overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    invoiceNumber: wrapped('INV-7001'),
    invoiceDate: wrapped(new Date().toISOString().slice(0, 10)),
    dueDate: wrapped(new Date().toISOString().slice(0, 10)),
    paymentTerms: wrapped('14 days'),
    supplierName: wrapped('Acme Lift Pty Ltd'),
    workOrderReference: wrapped(workOrderReference),
    currencyCode: wrapped('AUD'),
    subtotal: wrapped(3636.36),
    gstAmount: wrapped(363.64),
    totalAmount: wrapped(4000),
    lineItems: [{ description: 'Lift relay replacement', quantity: 1, amountExclGst: 3636.36, gstAmount: 363.64, amount: 4000, pageNumber: 1 }],
    ...overrides,
  });
}

async function uploadInvoiceDocument(ctx: Ctx) {
  const bytes = Buffer.from(`%PDF-1.4\n% invoice ${Math.random()}\n%%EOF\n`);
  const presign = await request(app)
    .post(`/api/v1/work-orders/${ctx.workOrderId}/attachments/presign`)
    .set(authHeader(ctx.accessToken))
    .send({ kind: 'SUPPLIER_INVOICE', fileName: 'invoice.pdf', contentType: 'application/pdf', fileSize: bytes.length });
  expect(presign.status, JSON.stringify(presign.body)).toBe(200);
  h.objects.set(presign.body.storageKey, bytes);
  const res = await request(app)
    .post(`/api/v1/work-orders/${ctx.workOrderId}/attachments`)
    .set(authHeader(ctx.accessToken))
    .send({ kind: 'SUPPLIER_INVOICE', storageKey: presign.body.storageKey, fileName: 'invoice.pdf', contentType: 'application/pdf', fileSize: bytes.length });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}

const docPath = (ctx: Ctx, attachmentId: string) => `/api/v1/work-orders/${ctx.workOrderId}/invoice-documents/${attachmentId}/extraction`;

async function enableAi(ctx: Ctx, enabled = true) {
  const res = await request(app).patch('/api/v1/organisations/me').set(authHeader(ctx.accessToken)).send({ aiEnabled: enabled });
  expect(res.status).toBe(200);
}

describe('M7 B3b — AI invoice extraction', () => {
  beforeEach(async () => {
    await resetDb();
    h.objects.clear();
    h.platformAi.enabled = true;
    h.extractMock.mockReset();
    h.extractMock.mockResolvedValue({
      pages: [{ pageNumber: 1, text: `Acme Lift Pty Ltd\nABN: ${VALID_ABN}\nTax invoice INV-7001`, confidence: 0.95, method: 'PDF_TEXT' }],
      engine: 'mock-ocr',
      ocrRotationDeg: null,
    });
    h.chatMock.mockReset();
    h.getAiProviderMock.mockReset();
    h.getAiProviderMock.mockReturnValue({ name: 'deepseek', model: 'test-model', chat: h.chatMock });
  });
  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  it('extracts via the ProcessingJob, writes only extraction rows, and a human correction/acceptance is applied to the DRAFT invoice', async () => {
    const ctx = await invoiceSetup(app, { amount: 10000, supplierAbn: VALID_ABN });
    await enableAi(ctx);
    const wo = await testPrisma.workOrder.findUniqueOrThrow({ where: { id: ctx.workOrderId } });
    h.chatMock.mockResolvedValue({ message: { role: 'assistant', content: aiInvoice(wo.publicReference) }, usage: { inputTokens: 10, outputTokens: 10 } });
    const attachmentId = await uploadInvoiceDocument(ctx);
    const created = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '1000', invoiceDocumentId: attachmentId });
    const invoiceId = created.invoice.id;

    const requested = await request(app).post(docPath(ctx, attachmentId)).set(authHeader(ctx.accessToken));
    expect(requested.status, JSON.stringify(requested.body)).toBe(201);
    expect(requested.body.status).toBe('PENDING');
    const job = await testPrisma.processingJob.findFirstOrThrow({ where: { jobType: 'WORK_ORDER_INVOICE_EXTRACTION' } });
    expect(job.maxAttempts).toBe(3);
    expect(job.idempotencyKey).toMatch(new RegExp(`^wo-invoice-extraction:${attachmentId}:\\d+$`));
    const inProgress = await request(app).post(docPath(ctx, attachmentId)).set(authHeader(ctx.accessToken));
    expect(inProgress.status).toBe(409);

    const before = {
      invoice: await testPrisma.supplierInvoice.findUniqueOrThrow({ where: { id: invoiceId } }),
      journals: await testPrisma.journalEntry.count(),
      events: (await commitmentFor(ctx.workOrderId))!.events.length,
      payments: await testPrisma.supplierPayment.count(),
      supplier: await testPrisma.supplier.findUniqueOrThrow({ where: { id: ctx.supplierId } }),
    };
    await getOnboardingJobRunner().runOnce();
    // The AI run changed nothing financial.
    expect(await testPrisma.supplierInvoice.findUniqueOrThrow({ where: { id: invoiceId } })).toEqual(before.invoice);
    expect(await testPrisma.journalEntry.count()).toBe(before.journals);
    expect((await commitmentFor(ctx.workOrderId))!.events.length).toBe(before.events);
    expect(await testPrisma.supplierPayment.count()).toBe(before.payments);
    expect(await testPrisma.supplier.findUniqueOrThrow({ where: { id: ctx.supplierId } })).toEqual(before.supplier);
    // The AI never saw the raw ABN; it was captured deterministically.
    const prompt = h.chatMock.mock.calls[0][0].messages[0].content as string;
    expect(prompt).not.toContain(VALID_ABN);
    expect(await testPrisma.aiAuditEvent.count({ where: { targetResourceType: 'WorkOrderAttachment', targetResourceId: attachmentId } })).toBe(1);

    const view = await request(app).get(docPath(ctx, attachmentId)).set(authHeader(ctx.accessToken));
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({ attachmentId, invoiceId, aiAvailable: true, extraction: { status: 'COMPLETED' } });
    const fields = view.body.extraction.fields as Array<{ id: string; fieldPath: string; currentValue: unknown; confidence: string; sourcePage: number | null }>;
    const byPath = (p: string) => fields.find((f) => f.fieldPath === p)!;
    expect(byPath('supplierAbn').currentValue).toBe('51 824 753 556');
    expect(byPath('totalAmount')).toMatchObject({ currentValue: 4000, confidence: 'HIGH', sourcePage: 1 });
    expect(Array.isArray(byPath('lineItems').currentValue)).toBe(true);
    expect(fields.map((f) => f.fieldPath)).not.toEqual(expect.arrayContaining([expect.stringMatching(/bank|bsb|account/i)]));
    // Suggested match = the deterministic evaluation on the extracted values.
    expect(view.body.suggestedMatch.status).toBeDefined();
    expect(await testPrisma.activityEvent.count({ where: { eventType: 'WORK_ORDER_INVOICE_EXTRACTION_COMPLETED', entityId: ctx.workOrderId } })).toBe(1);

    // Human review: correct the GST, accept the subtotal + invoice number.
    const corrected = await request(app)
      .patch(`${docPath(ctx, attachmentId)}/fields/${byPath('gstAmount').id}`)
      .set(authHeader(ctx.accessToken))
      .send({ value: 363.64, reason: 'Confirmed against the PDF' });
    expect(corrected.status, JSON.stringify(corrected.body)).toBe(200);
    for (const p of ['subtotal', 'invoiceNumber']) {
      const accepted = await request(app).post(`${docPath(ctx, attachmentId)}/fields/${byPath(p).id}/accept`).set(authHeader(ctx.accessToken));
      expect(accepted.status).toBe(200);
    }
    expect(await testPrisma.workOrderInvoiceFieldCorrection.count()).toBe(1);

    // Re-extraction after review is refused (human work is never clobbered).
    expect((await request(app).post(docPath(ctx, attachmentId)).set(authHeader(ctx.accessToken))).status).toBe(409);

    const applied = await request(app)
      .post(`/api/v1/work-orders/${ctx.workOrderId}/invoices/${invoiceId}/apply-extraction`)
      .set(authHeader(ctx.accessToken))
      .send({ extractionId: requested.body.id });
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    expect(applied.body.appliedFields.sort()).toEqual(['amount', 'gstAmount', 'invoiceNumber']);
    expect(applied.body.invoice).toMatchObject({ status: 'DRAFT', invoiceNumber: 'INV-7001', amount: '3636.36', gstAmount: '363.64', totalAmount: '4000.00' });
    expect(await testPrisma.journalEntry.count()).toBe(before.journals);

    // Approval remains a separate human action.
    const approved = await approveAcknowledged(app, ctx.accessToken, ctx.workOrderId, invoiceId, 'k-extraction');
    expect(approved.status, JSON.stringify(approved.body)).toBe(201);
    const afterApproval = await request(app)
      .post(`/api/v1/work-orders/${ctx.workOrderId}/invoices/${invoiceId}/apply-extraction`)
      .set(authHeader(ctx.accessToken))
      .send({ extractionId: requested.body.id });
    expect(afterApproval.status).toBe(409);
    expect(afterApproval.body.error.code).toBe('INVOICE_NOT_DRAFT');
  });

  it('AI disabled (organisation or platform) → 503 AI_UNAVAILABLE, nothing enqueued, and the manual path is fully functional', async () => {
    const ctx = await invoiceSetup(app, { amount: 10000 });
    const attachmentId = await uploadInvoiceDocument(ctx);

    const orgOff = await request(app).post(docPath(ctx, attachmentId)).set(authHeader(ctx.accessToken));
    expect(orgOff.status).toBe(503);
    expect(orgOff.body.error).toMatchObject({ code: 'AI_UNAVAILABLE', details: { reason: 'ORGANISATION_DISABLED' } });

    await enableAi(ctx);
    h.platformAi.enabled = false;
    const platformOff = await request(app).post(docPath(ctx, attachmentId)).set(authHeader(ctx.accessToken));
    expect(platformOff.status).toBe(503);
    expect(platformOff.body.error.details.reason).toBe('PLATFORM_DISABLED');
    expect(await testPrisma.workOrderInvoiceExtraction.count()).toBe(0);
    expect(await testPrisma.processingJob.count()).toBe(0);

    const view = await request(app).get(docPath(ctx, attachmentId)).set(authHeader(ctx.accessToken));
    expect(view.body).toMatchObject({ extraction: null, suggestedMatch: null, aiAvailable: false, aiUnavailableReason: 'PLATFORM_DISABLED' });

    // Manual: enter, match, approve, read summary — no AI involved.
    const inv = await createInvoiceOk(app, ctx.accessToken, ctx.workOrderId, { amount: '4000', invoiceDocumentId: attachmentId });
    const match = await request(app).get(`/api/v1/work-orders/${ctx.workOrderId}/invoices/${inv.invoice.id}/match`).set(authHeader(ctx.accessToken));
    expect(match.status).toBe(200);
    const approved = await approveAcknowledged(app, ctx.accessToken, ctx.workOrderId, inv.invoice.id, 'k-manual');
    expect(approved.status, JSON.stringify(approved.body)).toBe(201);
    expect(h.chatMock).not.toHaveBeenCalled();
    expect(h.extractMock).not.toHaveBeenCalled();
  });

  it('enforces financials.manage to request/correct and financials.view to read', async () => {
    const ctx = await invoiceSetup(app, { amount: 10000 });
    await enableAi(ctx);
    const attachmentId = await uploadInvoiceDocument(ctx);
    const pm = await roleToken(app, ctx.accessToken, ctx.organisationId, ctx.property.id, 'PROPERTY_MANAGER');
    const fm = await roleToken(app, ctx.accessToken, ctx.organisationId, ctx.property.id, 'FACILITY_MANAGER');
    expect((await request(app).post(docPath(ctx, attachmentId)).set(authHeader(pm))).status).toBe(403);
    expect((await request(app).get(docPath(ctx, attachmentId)).set(authHeader(pm))).status).toBe(200);
    expect((await request(app).get(docPath(ctx, attachmentId)).set(authHeader(fm))).status).toBe(403);
    expect(await testPrisma.workOrderInvoiceExtraction.count()).toBe(0);
  });

  it('the per-document AI call budget fails closed (persisted audit count, survives retries)', async () => {
    const ctx = await invoiceSetup(app, { amount: 10000 });
    await enableAi(ctx);
    h.chatMock.mockResolvedValue({ message: { role: 'assistant', content: 'not json' }, usage: { inputTokens: 1, outputTokens: 1 } });
    const attachmentId = await uploadInvoiceDocument(ctx);
    const requested = await request(app).post(docPath(ctx, attachmentId)).set(authHeader(ctx.accessToken));
    expect(requested.status).toBe(201);
    const handler = createWorkOrderInvoiceExtractionJobHandler(testPrisma);
    await expect(handler.run({ workOrderInvoiceExtractionId: requested.body.id })).rejects.toThrow();
    expect(h.chatMock).toHaveBeenCalledTimes(2);
    await expect(handler.run({ workOrderInvoiceExtractionId: requested.body.id })).rejects.toThrow(/INVOICE_EXTRACTION_MAX_AI_CALLS_PER_DOCUMENT/);
    expect(h.chatMock).toHaveBeenCalledTimes(2);
    await handler.onFinalFailure!({ workOrderInvoiceExtractionId: requested.body.id }, 'budget exhausted');
    const row = await testPrisma.workOrderInvoiceExtraction.findUniqueOrThrow({ where: { id: requested.body.id } });
    expect(row.status).toBe('FAILED');
    expect(await testPrisma.workOrderInvoiceExtractedField.count()).toBe(0);
  });
});
