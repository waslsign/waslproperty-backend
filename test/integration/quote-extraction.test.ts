import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * M5 — AI Quotation Intelligence. Mirrors property-documents.test.ts's own
 * mocking shape: the OCR provider and S3 are mocked so tests control page
 * text directly (for the deterministic ABN pre-pass) and the AI provider
 * factory is mocked so tests control the structured interpretation result
 * directly — no real OCR/AI call ever runs in CI.
 */

const { extractMock, getObjectBytesMock, chatMock, getAiProviderMock } = vi.hoisted(() => ({
  extractMock: vi.fn(),
  getObjectBytesMock: vi.fn(async () => Buffer.from('%PDF-fake')),
  chatMock: vi.fn(),
  getAiProviderMock: vi.fn(),
}));

vi.mock('../../src/lib/s3.js', () => ({
  presignPut: vi.fn(async (key: string) => `https://s3.example.com/${key}?upload=1`),
  presignGet: vi.fn(async (key: string) => `https://s3.example.com/${key}?download=1`),
  getObjectBytes: getObjectBytesMock,
}));

vi.mock('../../src/modules/property-documents/providers/pdf-ocr-extraction.provider.js', () => ({
  PdfOcrExtractionProvider: class {
    name = 'mock-ocr';
    extract = extractMock;
  },
}));

vi.mock('../../src/modules/ai/providers/provider-factory.js', () => ({
  getAiProvider: getAiProviderMock,
  isAiPlatformAvailable: () => true,
}));

const { createApp } = await import('../../src/app.js');
const { resetDb, testPrisma } = await import('../helpers/db.js');
const { authHeader, registerTestUser } = await import('../helpers/auth.js');
const { getOnboardingJobRunner } = await import(
  '../../src/modules/onboarding/processing/onboarding-job-scheduler.js'
);
const { requestExtraction, createQuoteExtractionJobHandler, promoteToQuote } = await import(
  '../../src/modules/quotes/quote-extraction.service.js'
);
const { ConflictError } = await import('../../src/errors/AppError.js');

const app = createApp();

// Checksum-valid ABNs (ABR algorithm), same fixtures as pii-redaction.test.ts.
const VALID_ABN = '51824753556';
const SECOND_VALID_ABN = '83914571673';

const validProperty = {
  name: 'Marina Heights',
  code: 'MARINA-EXT',
  addressLine1: '1 Marina Blvd',
  city: 'Dubai',
  country: 'UAE',
  propertyType: 'MIXED_USE',
};

const onePdf = {
  fileName: 'quotation.pdf',
  contentType: 'application/pdf',
  fileSize: 1024,
  documentType: 'ORIGINAL_QUOTATION' as const,
};

function onePage(text: string, confidence = 0.95) {
  return { pages: [{ pageNumber: 1, text, confidence, method: 'PDF_TEXT' as const }], engine: 'mock-ocr', ocrRotationDeg: null };
}

function wrapped<T>(value: T | null, pageNumber: number | null = 1) {
  return { value, pageNumber };
}

function fullAiResponse(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    contractorName: wrapped('Acme Roofing'),
    quotationReference: wrapped('Q-1001'),
    quotationDate: wrapped('2026-01-05'),
    validUntil: wrapped('2026-02-05'),
    currencyCode: wrapped('AUD'),
    amountExclGst: wrapped(5000),
    gstAmount: wrapped(500),
    totalAmount: wrapped(5500),
    gstTreatment: wrapped('GST inclusive'),
    scopeOfWork: wrapped('Replace storm-damaged lobby roof membrane.'),
    lineItems: [{ description: 'Roof membrane replacement', amount: 5500, pageNumber: 1 }],
    inclusions: wrapped(['Materials', 'Labour']),
    exclusions: wrapped(['Scaffolding']),
    materialsAndSpecifications: wrapped('EPDM membrane'),
    warrantyInfo: wrapped('5 year warranty'),
    estimatedDuration: wrapped('3 days'),
    paymentTerms: wrapped('50% upfront, 50% on completion'),
    conditionsAndAssumptions: wrapped('Weather permitting'),
    licenceClaims: wrapped(['Licensed roofer #12345']),
    insuranceClaims: wrapped(['Public liability $20M']),
    ...overrides,
  });
}

async function setupPropertyAndRequest(accessToken: string) {
  const propertyRes = await request(app).post('/api/v1/properties').set(authHeader(accessToken)).send(validProperty);
  const requestRes = await request(app)
    .post('/api/v1/maintenance-requests')
    .set(authHeader(accessToken))
    .send({
      title: 'Lobby roof repair',
      description: 'Water ingress through the lobby roof after storm damage.',
      category: 'STRUCTURAL',
      priority: 'HIGH',
      propertyId: propertyRes.body.id,
    });
  return { propertyId: propertyRes.body.id as string, maintenanceRequestId: requestRes.body.id as string };
}

async function createContractor(accessToken: string, name = 'Acme Roofing') {
  const res = await request(app)
    .post('/api/v1/contractors')
    .set(authHeader(accessToken))
    .send({
      name,
      email: `ops+${Date.now()}-${Math.random().toString(36).slice(2)}@acmeroofing.com`,
      tradeTypes: ['ROOFING'],
    });
  expect(res.status).toBe(201);
  return res.body.id as string;
}

async function createRound(accessToken: string, maintenanceRequestId: string, contractorIds: string[]) {
  const res = await request(app)
    .post('/api/v1/quote-rounds')
    .set(authHeader(accessToken))
    .send({
      maintenanceRequestId,
      title: 'Lobby roof repair',
      scopeDescription: 'Replace storm-damaged lobby roof membrane.',
      contractorIds,
    });
  expect(res.status).toBe(201);
  return res.body as { id: string; invitations: Array<{ id: string; contractorId: string; quoteId: string }> };
}

async function presignAndRegister(accessToken: string, quoteId: string, file: typeof onePdf = onePdf) {
  const presign = await request(app)
    .post(`/api/v1/quote-rounds/quotes/${quoteId}/attachments/presign`)
    .set(authHeader(accessToken))
    .send(file);
  expect(presign.status).toBe(200);
  const register = await request(app)
    .post(`/api/v1/quote-rounds/quotes/${quoteId}/attachments`)
    .set(authHeader(accessToken))
    .send({ ...file, storageKey: presign.body.storageKey });
  expect(register.status).toBe(201);
  return register.body as { id: string; fileName: string };
}

async function requestAndRunExtraction(accessToken: string, quoteId: string, attachmentId: string) {
  const res = await request(app)
    .post(`/api/v1/quote-rounds/quotes/${quoteId}/attachments/${attachmentId}/extraction`)
    .set(authHeader(accessToken));
  expect(res.status).toBe(201);
  await getOnboardingJobRunner().runOnce();
  return res.body as { id: string };
}

describe('M5 — AI quotation extraction', () => {
  beforeEach(async () => {
    await resetDb();
    extractMock.mockReset();
    extractMock.mockResolvedValue(onePage('A quotation document with no identifying numbers.'));
    getObjectBytesMock.mockReset();
    getObjectBytesMock.mockResolvedValue(Buffer.from('%PDF-fake'));
    chatMock.mockReset();
    chatMock.mockResolvedValue({
      message: { role: 'assistant', content: fullAiResponse() },
      usage: { inputTokens: 100, outputTokens: 100 },
    });
    getAiProviderMock.mockReset();
    getAiProviderMock.mockReturnValue({ name: 'deepseek', model: 'test-model', chat: chatMock });
  });

  afterAll(async () => {
    await resetDb();
    await testPrisma.$disconnect();
  });

  async function setUpQuoteWithAttachment(accessToken: string, { enableAi = true }: { enableAi?: boolean } = {}) {
    // M5 final-acceptance §5 — extraction is now also gated server-side by
    // the organisation's AI feature config (AiService.getAvailability),
    // not just the route's own quotes.manage capability.
    if (enableAi) {
      await request(app).patch('/api/v1/organisations/me').set(authHeader(accessToken)).send({ aiEnabled: true });
    }
    const { maintenanceRequestId } = await setupPropertyAndRequest(accessToken);
    const contractorId = await createContractor(accessToken);
    const round = await createRound(accessToken, maintenanceRequestId, [contractorId]);
    const quoteId = round.invitations[0].quoteId;
    await request(app).patch(`/api/v1/quotes/${quoteId}/submit`).set(authHeader(accessToken)).send({ amount: 100 });
    const attachment = await presignAndRegister(accessToken, quoteId);
    return { quoteId, attachmentId: attachment.id };
  }

  it('M5 final-acceptance §5 — rejects an extraction request when the organisation has not enabled AI, even though the caller holds quotes.manage', async () => {
    const owner = await registerTestUser(app);
    const { quoteId, attachmentId } = await setUpQuoteWithAttachment(owner.accessToken, { enableAi: false });

    const res = await request(app)
      .post(`/api/v1/quote-rounds/quotes/${quoteId}/attachments/${attachmentId}/extraction`)
      .set(authHeader(owner.accessToken));
    expect(res.status).toBe(403);

    const extraction = await testPrisma.contractorQuoteExtraction.findUnique({
      where: { contractorQuoteAttachmentId: attachmentId },
    });
    expect(extraction).toBeNull();
  });

  it('requests extraction, runs the job, and persists AI-interpreted fields as COMPLETED', async () => {
    const owner = await registerTestUser(app);
    const { quoteId, attachmentId } = await setUpQuoteWithAttachment(owner.accessToken);

    const extraction = await requestAndRunExtraction(owner.accessToken, quoteId, attachmentId);

    const res = await request(app)
      .get(`/api/v1/quote-rounds/quotes/${quoteId}/extractions/${extraction.id}`)
      .set(authHeader(owner.accessToken));
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('COMPLETED');
    const totalAmount = res.body.fields.find((f: { fieldPath: string }) => f.fieldPath === 'totalAmount');
    expect(totalAmount.currentValue).toBe(5500);
    expect(totalAmount.sourceType).toBe('PDF_TEXT');

    const activity = await testPrisma.activityEvent.findMany({ where: { eventType: 'QUOTE_EXTRACTION_COMPLETED' } });
    expect(activity).toHaveLength(1);

    // M5 §6 — the attachments list carries extraction id/status (never
    // field values) so the frontend can show per-document extraction
    // state without a second lookup.
    const list = await request(app)
      .get(`/api/v1/quote-rounds/quotes/${quoteId}/attachments`)
      .set(authHeader(owner.accessToken));
    expect(list.body[0].extractionId).toBe(extraction.id);
    expect(list.body[0].extractionStatus).toBe('COMPLETED');
  });

  it('never sends a raw ABN to the AI provider, but still captures it deterministically from the raw page text', async () => {
    const owner = await registerTestUser(app);
    const { quoteId, attachmentId } = await setUpQuoteWithAttachment(owner.accessToken);
    extractMock.mockResolvedValue(onePage(`Acme Roofing Pty Ltd\nABN: ${VALID_ABN}\nQuotation #Q-1001`));

    const extraction = await requestAndRunExtraction(owner.accessToken, quoteId, attachmentId);

    const res = await request(app)
      .get(`/api/v1/quote-rounds/quotes/${quoteId}/extractions/${extraction.id}`)
      .set(authHeader(owner.accessToken));
    const abnField = res.body.fields.find((f: { fieldPath: string }) => f.fieldPath === 'contractorAbn');
    expect(abnField.currentValue).toBe('51 824 753 556');
    expect(res.body.status).toBe('COMPLETED');

    // The AI call never received the real digits.
    const sentPrompt = chatMock.mock.calls[0][0].messages[0].content as string;
    expect(sentPrompt).not.toContain(VALID_ABN);
  });

  it('flags multiple distinct ABN candidates for human review instead of picking one', async () => {
    const owner = await registerTestUser(app);
    const { quoteId, attachmentId } = await setUpQuoteWithAttachment(owner.accessToken);
    extractMock.mockResolvedValue(
      onePage(`Issued by: Acme Roofing\nABN: ${VALID_ABN}\n\nBilling entity\nABN: ${SECOND_VALID_ABN}`),
    );

    const extraction = await requestAndRunExtraction(owner.accessToken, quoteId, attachmentId);

    const res = await request(app)
      .get(`/api/v1/quote-rounds/quotes/${quoteId}/extractions/${extraction.id}`)
      .set(authHeader(owner.accessToken));
    expect(res.body.status).toBe('REQUIRES_REVIEW');
    const abnFields = res.body.fields.filter((f: { fieldPath: string }) => f.fieldPath === 'contractorAbn');
    expect(abnFields).toHaveLength(2);
  });

  it('corrects a field (appends history, forces HIGH confidence) and accepts another', async () => {
    const owner = await registerTestUser(app);
    const { quoteId, attachmentId } = await setUpQuoteWithAttachment(owner.accessToken);
    const extraction = await requestAndRunExtraction(owner.accessToken, quoteId, attachmentId);

    const list = await request(app)
      .get(`/api/v1/quote-rounds/quotes/${quoteId}/extractions/${extraction.id}`)
      .set(authHeader(owner.accessToken));
    const totalAmountField = list.body.fields.find((f: { fieldPath: string }) => f.fieldPath === 'totalAmount');

    const corrected = await request(app)
      .post(`/api/v1/quote-rounds/quotes/${quoteId}/extractions/${extraction.id}/fields/${totalAmountField.id}/correct`)
      .set(authHeader(owner.accessToken))
      .send({ value: 6000, reason: 'OCR misread the total' });
    expect(corrected.status).toBe(200);
    expect(corrected.body.currentValue).toBe(6000);
    expect(corrected.body.confidence).toBe('HIGH');

    const corrections = await testPrisma.contractorQuoteFieldCorrection.findMany({ where: { fieldId: totalAmountField.id } });
    expect(corrections).toHaveLength(1);
    expect(corrections[0].previousValue).toBe(5500);

    const accepted = await request(app)
      .post(`/api/v1/quote-rounds/quotes/${quoteId}/extractions/${extraction.id}/fields/${totalAmountField.id}/accept`)
      .set(authHeader(owner.accessToken));
    expect(accepted.status).toBe(200);
    expect(accepted.body.acceptedAt).not.toBeNull();
  });

  it('blocks re-requesting extraction once a field has already been reviewed', async () => {
    const owner = await registerTestUser(app);
    const { quoteId, attachmentId } = await setUpQuoteWithAttachment(owner.accessToken);
    const extraction = await requestAndRunExtraction(owner.accessToken, quoteId, attachmentId);

    const list = await request(app)
      .get(`/api/v1/quote-rounds/quotes/${quoteId}/extractions/${extraction.id}`)
      .set(authHeader(owner.accessToken));
    const field = list.body.fields[0];
    await request(app)
      .post(`/api/v1/quote-rounds/quotes/${quoteId}/extractions/${extraction.id}/fields/${field.id}/accept`)
      .set(authHeader(owner.accessToken));

    const retry = await request(app)
      .post(`/api/v1/quote-rounds/quotes/${quoteId}/attachments/${attachmentId}/extraction`)
      .set(authHeader(owner.accessToken));
    expect(retry.status).toBe(409);
  });

  it('rejects a duplicate concurrent extraction request while one is already PENDING/PROCESSING', async () => {
    const owner = await registerTestUser(app);
    const { quoteId, attachmentId } = await setUpQuoteWithAttachment(owner.accessToken);

    const first = await request(app)
      .post(`/api/v1/quote-rounds/quotes/${quoteId}/attachments/${attachmentId}/extraction`)
      .set(authHeader(owner.accessToken));
    expect(first.status).toBe(201);

    const second = await request(app)
      .post(`/api/v1/quote-rounds/quotes/${quoteId}/attachments/${attachmentId}/extraction`)
      .set(authHeader(owner.accessToken));
    expect(second.status).toBe(409);
  });

  it('promotes only explicitly accepted fields onto a new quote revision, and invalidates a pending committee approval', async () => {
    const owner = await registerTestUser(app);
    await request(app).patch('/api/v1/organisations/me').set(authHeader(owner.accessToken)).send({ aiEnabled: true });
    const { propertyId, maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    await request(app)
      .put('/api/v1/organisations/me/approval-policy')
      .set(authHeader(owner.accessToken))
      .send({
        currencyCode: 'AUD',
        enabled: true,
        rules: [{ maxAmount: null, workflowMode: 'APPROVAL_ONLY', requiresCommittee: true, requiredApprovalCount: 1 }],
      });
    const contractorId = await createContractor(owner.accessToken);
    const round = await createRound(owner.accessToken, maintenanceRequestId, [contractorId]);
    const quoteId = round.invitations[0].quoteId;
    await request(app).patch(`/api/v1/quotes/${quoteId}/submit`).set(authHeader(owner.accessToken)).send({ amount: 100 });
    const awardRes = await request(app)
      .post(`/api/v1/quote-rounds/${round.id}/award`)
      .set(authHeader(owner.accessToken))
      .send({ quoteId });
    expect(awardRes.status).toBe(200);
    const quoteCheck = await testPrisma.contractorQuote.findUniqueOrThrow({ where: { id: quoteId } });
    await request(app)
      .patch(`/api/v1/quotes/${quoteId}/workflow-mode`)
      .set(authHeader(owner.accessToken))
      .send({ workflowMode: quoteCheck.workflowMode });

    await request(app)
      .post(`/api/v1/properties/${propertyId}/memberships`)
      .set(authHeader(owner.accessToken))
      .send({ email: `committee+${Date.now()}@example.com`, firstName: 'Committee', lastName: 'Member', role: 'COMMITTEE_MEMBER' });
    const committeeRes = await request(app)
      .post(`/api/v1/maintenance-requests/${maintenanceRequestId}/committee-approval-requests`)
      .set(authHeader(owner.accessToken))
      .send({ scopeDescription: 'Replace storm-damaged lobby roof membrane.' });
    expect(committeeRes.status).toBe(201);
    const originalRequestId = committeeRes.body.id as string;

    const attachment = await presignAndRegister(owner.accessToken, quoteId);
    const extraction = await requestAndRunExtraction(owner.accessToken, quoteId, attachment.id);

    const list = await request(app)
      .get(`/api/v1/quote-rounds/quotes/${quoteId}/extractions/${extraction.id}`)
      .set(authHeader(owner.accessToken));
    const totalAmountField = list.body.fields.find((f: { fieldPath: string }) => f.fieldPath === 'totalAmount');

    // Promoting with nothing accepted yet is a safe no-op.
    const noopPromote = await request(app)
      .post(`/api/v1/quote-rounds/quotes/${quoteId}/extractions/${extraction.id}/promote`)
      .set(authHeader(owner.accessToken));
    expect(noopPromote.status).toBe(200);
    expect(noopPromote.body.promoted).toBe(false);

    await request(app)
      .post(`/api/v1/quote-rounds/quotes/${quoteId}/extractions/${extraction.id}/fields/${totalAmountField.id}/accept`)
      .set(authHeader(owner.accessToken));

    const promote = await request(app)
      .post(`/api/v1/quote-rounds/quotes/${quoteId}/extractions/${extraction.id}/promote`)
      .set(authHeader(owner.accessToken));
    expect(promote.status).toBe(200);
    expect(promote.body.promoted).toBe(true);
    expect(promote.body.quote.amount).toBe('5500');
    expect(promote.body.quote.id).not.toBe(quoteId);

    const originalRequest = await testPrisma.committeeApprovalRequest.findUniqueOrThrow({ where: { id: originalRequestId } });
    expect(originalRequest.status).toBe('SUPERSEDED');
  });

  it('M5 final-acceptance — promoting extracted fields onto a new quote revision resolves and stamps a fresh Approval & Acceptance requirement (regression test D)', async () => {
    const owner = await registerTestUser(app);
    await request(app).patch('/api/v1/organisations/me').set(authHeader(owner.accessToken)).send({ aiEnabled: true });
    const { maintenanceRequestId } = await setupPropertyAndRequest(owner.accessToken);
    await request(app)
      .put('/api/v1/organisations/me/approval-policy')
      .set(authHeader(owner.accessToken))
      .send({
        currencyCode: 'AUD',
        enabled: true,
        rules: [{ maxAmount: null, workflowMode: 'APPROVAL_ONLY', requiresCommittee: true, requiredApprovalCount: 1 }],
      });
    const contractorId = await createContractor(owner.accessToken);
    const round = await createRound(owner.accessToken, maintenanceRequestId, [contractorId]);
    const quoteId = round.invitations[0].quoteId;
    await request(app).patch(`/api/v1/quotes/${quoteId}/submit`).set(authHeader(owner.accessToken)).send({ amount: 100 });
    const awardRes = await request(app)
      .post(`/api/v1/quote-rounds/${round.id}/award`)
      .set(authHeader(owner.accessToken))
      .send({ quoteId });
    expect(awardRes.status).toBe(200);

    const attachment = await presignAndRegister(owner.accessToken, quoteId);
    const extraction = await requestAndRunExtraction(owner.accessToken, quoteId, attachment.id);
    const list = await request(app)
      .get(`/api/v1/quote-rounds/quotes/${quoteId}/extractions/${extraction.id}`)
      .set(authHeader(owner.accessToken));
    const totalAmountField = list.body.fields.find((f: { fieldPath: string }) => f.fieldPath === 'totalAmount');
    await request(app)
      .post(`/api/v1/quote-rounds/quotes/${quoteId}/extractions/${extraction.id}/fields/${totalAmountField.id}/accept`)
      .set(authHeader(owner.accessToken));

    const promote = await request(app)
      .post(`/api/v1/quote-rounds/quotes/${quoteId}/extractions/${extraction.id}/promote`)
      .set(authHeader(owner.accessToken));
    expect(promote.status).toBe(200);
    expect(promote.body.promoted).toBe(true);

    const revisedQuote = await testPrisma.contractorQuote.findUniqueOrThrow({ where: { id: promote.body.quote.id as string } });
    expect(revisedQuote.requiredWorkflowMode).toBe('APPROVAL_ONLY');
    const snapshot = revisedQuote.approvalPolicySnapshot as { committeeApprovalRequired?: boolean } | null;
    expect(snapshot).not.toBeNull();
    expect(snapshot?.committeeApprovalRequired).toBe(true);

    // The revision must enforce the SAME committee gate server-side: a
    // manager confirming APPROVAL_ONLY and then attempting a direct
    // single-actor approve must still be rejected.
    await request(app)
      .patch(`/api/v1/quotes/${revisedQuote.id}/workflow-mode`)
      .set(authHeader(owner.accessToken))
      .send({ workflowMode: 'APPROVAL_ONLY' });
    const directApprove = await request(app)
      .post(`/api/v1/quotes/${revisedQuote.id}/approve`)
      .set(authHeader(owner.accessToken));
    expect(directApprove.status).toBe(409);
  });

  it("marks the replaced attachment's extraction SUPERSEDED, leaving the new attachment with none", async () => {
    const owner = await registerTestUser(app);
    const { quoteId, attachmentId } = await setUpQuoteWithAttachment(owner.accessToken);
    const extraction = await requestAndRunExtraction(owner.accessToken, quoteId, attachmentId);

    const presign = await request(app)
      .post(`/api/v1/quote-rounds/quotes/${quoteId}/attachments/presign`)
      .set(authHeader(owner.accessToken))
      .send({ ...onePdf, fileName: 'quotation-v2.pdf' });
    const replace = await request(app)
      .post(`/api/v1/quote-rounds/quotes/${quoteId}/attachments/${attachmentId}/replace`)
      .set(authHeader(owner.accessToken))
      .send({ ...onePdf, fileName: 'quotation-v2.pdf', storageKey: presign.body.storageKey });
    expect(replace.status).toBe(201);

    const supersededExtraction = await testPrisma.contractorQuoteExtraction.findUniqueOrThrow({ where: { id: extraction.id } });
    expect(supersededExtraction.status).toBe('SUPERSEDED');

    const newAttachmentExtraction = await testPrisma.contractorQuoteExtraction.findUnique({
      where: { contractorQuoteAttachmentId: replace.body.id },
    });
    expect(newAttachmentExtraction).toBeNull();
  });

  it('M5 §5 — a document replacement that completes while extraction is still running must not let the stale result attach fields or be promoted', async () => {
    const owner = await registerTestUser(app);
    const { quoteId, attachmentId } = await setUpQuoteWithAttachment(owner.accessToken);

    let resolveChat!: (value: unknown) => void;
    chatMock.mockReset();
    chatMock.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveChat = resolve;
      }),
    );

    const extraction = await requestExtraction(testPrisma, owner.organisationId, owner.userId, quoteId, attachmentId);
    const runPromise = createQuoteExtractionJobHandler(testPrisma).run({ contractorQuoteExtractionId: extraction.id });

    // While the job is still awaiting its (deliberately unresolved) AI
    // call, the document gets replaced — the real-world race this test
    // exercises: supersession commits well before extraction finishes.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const presign = await request(app)
      .post(`/api/v1/quote-rounds/quotes/${quoteId}/attachments/presign`)
      .set(authHeader(owner.accessToken))
      .send({ ...onePdf, fileName: 'quotation-v2.pdf' });
    const replace = await request(app)
      .post(`/api/v1/quote-rounds/quotes/${quoteId}/attachments/${attachmentId}/replace`)
      .set(authHeader(owner.accessToken))
      .send({ ...onePdf, fileName: 'quotation-v2.pdf', storageKey: presign.body.storageKey });
    expect(replace.status).toBe(201);

    resolveChat({
      message: { role: 'assistant', content: fullAiResponse() },
      usage: { inputTokens: 100, outputTokens: 100 },
    });
    const result = await runPromise;
    expect(result).toEqual({ status: 'SUPERSEDED', fieldCount: 0, skipped: true });

    const finalExtraction = await testPrisma.contractorQuoteExtraction.findUniqueOrThrow({ where: { id: extraction.id } });
    expect(finalExtraction.status).toBe('SUPERSEDED');
    const fieldCount = await testPrisma.contractorQuoteExtractedField.count({
      where: { contractorQuoteExtractionId: extraction.id },
    });
    expect(fieldCount).toBe(0);

    await expect(
      promoteToQuote(testPrisma, owner.organisationId, owner.userId, quoteId, extraction.id),
    ).rejects.toThrow(ConflictError);
  });

  it('blocks cross-organisation access to an extraction', async () => {
    const owner = await registerTestUser(app);
    const { quoteId, attachmentId } = await setUpQuoteWithAttachment(owner.accessToken);
    const extraction = await requestAndRunExtraction(owner.accessToken, quoteId, attachmentId);

    const otherOwner = await registerTestUser(app, { organisationName: 'A Different Org' });
    const res = await request(app)
      .get(`/api/v1/quote-rounds/quotes/${quoteId}/extractions/${extraction.id}`)
      .set(authHeader(otherOwner.accessToken));
    expect(res.status).toBe(404);
  });
});
