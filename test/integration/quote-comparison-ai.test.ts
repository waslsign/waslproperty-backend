import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConflictError } from '../../src/errors/AppError.js';

/**
 * M5 §1/§2/§3 — structured AI comparison lifecycle. Mirrors
 * quote-extraction.test.ts's own mocking shape: the AI provider factory is
 * mocked so tests control the structured comparison output directly, no
 * real AI call ever runs in CI.
 */

const { chatMock, getAiProviderMock } = vi.hoisted(() => ({
  chatMock: vi.fn(),
  getAiProviderMock: vi.fn(),
}));

vi.mock('../../src/modules/ai/providers/provider-factory.js', () => ({
  getAiProvider: getAiProviderMock,
}));

const { createApp } = await import('../../src/app.js');
const { resetDb, testPrisma } = await import('../helpers/db.js');
const { authHeader, registerTestUser } = await import('../helpers/auth.js');
const {
  generateComparisonSummary,
  updateComparisonSummary,
  markReviewed,
  freezeComparisonForSubmissionPack,
} = await import('../../src/modules/quotes/quote-comparison-ai.service.js');

const app = createApp();

function comparisonAiMessage(overrides: Record<string, unknown> = {}) {
  const payload = {
    scopeComparison: { materiallyComparable: true, summary: 'Both quotes cover the same roof repair scope.' },
    perQuoteObservations: [],
    crossQuoteDifferences: [],
    suggestedClarificationQuestions: [],
    summaryNarrative: 'Two comparable quotes for the same scope of work.',
    ...overrides,
  };
  return {
    message: { role: 'assistant' as const, content: JSON.stringify(payload) },
    finishReason: 'stop',
    usage: { inputTokens: 80, outputTokens: 40 },
  };
}

async function setupScenario() {
  const owner = await registerTestUser(app);

  const propertyRes = await request(app)
    .post('/api/v1/properties')
    .set(authHeader(owner.accessToken))
    .send({
      name: 'Marina Heights',
      addressLine1: '1 Marina Blvd',
      city: 'Dubai',
      country: 'UAE',
      propertyType: 'MIXED_USE',
      code: `MARINA-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    });

  const requestRes = await request(app)
    .post('/api/v1/maintenance-requests')
    .set(authHeader(owner.accessToken))
    .send({
      title: 'Roof repair',
      description: 'Storm-damaged lobby roof.',
      category: 'STRUCTURAL',
      priority: 'HIGH',
      propertyId: propertyRes.body.id,
    });
  const maintenanceRequestId = requestRes.body.id as string;

  const workOrderRes = await request(app)
    .post('/api/v1/work-orders')
    .set(authHeader(owner.accessToken))
    .send({
      maintenanceRequestId,
      title: 'Fix roof',
      description: 'Replace damaged membrane.',
      priority: 'HIGH',
    });
  const workOrderId = workOrderRes.body.id as string;

  const contractor1Res = await request(app)
    .post('/api/v1/contractors')
    .set(authHeader(owner.accessToken))
    .send({ name: 'Acme Roofing', email: `acme+${Date.now()}@example.com`, tradeTypes: ['ROOFING'] });
  const contractor2Res = await request(app)
    .post('/api/v1/contractors')
    .set(authHeader(owner.accessToken))
    .send({ name: 'Best Roofs', email: `best+${Date.now()}@example.com`, tradeTypes: ['ROOFING'] });

  const quote1Res = await request(app)
    .post('/api/v1/quotes')
    .set(authHeader(owner.accessToken))
    .send({ workOrderId, contractorId: contractor1Res.body.id, amount: 1200 });
  const quote2Res = await request(app)
    .post('/api/v1/quotes')
    .set(authHeader(owner.accessToken))
    .send({ workOrderId, contractorId: contractor2Res.body.id, amount: 1100 });

  // Quote 1: GST amount deviates from the standard 10% rate (1000*0.10=100,
  // but 200 is quoted) and its validity date is already in the past —
  // exercises both deterministic findings. Quote 2 is a clean, standard
  // 10%-GST, still-valid quote.
  const pastDate = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const futureDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  await request(app)
    .patch(`/api/v1/quotes/${quote1Res.body.id}/submit`)
    .set(authHeader(owner.accessToken))
    .send({ amountExclGst: 1000, gstAmount: 200, validUntil: pastDate });
  await request(app)
    .patch(`/api/v1/quotes/${quote2Res.body.id}/submit`)
    .set(authHeader(owner.accessToken))
    .send({ amountExclGst: 1000, gstAmount: 100, validUntil: futureDate });

  return {
    owner,
    maintenanceRequestId,
    workOrderId,
    quoteId1: quote1Res.body.id as string,
    quoteId2: quote2Res.body.id as string,
  };
}

beforeEach(async () => {
  await resetDb();
  chatMock.mockReset();
  getAiProviderMock.mockReset();
  getAiProviderMock.mockReturnValue({ name: 'mock-provider', model: 'mock-model', chat: chatMock });
});

afterAll(async () => {
  await testPrisma.$disconnect();
});

describe('M5 — structured quote comparison AI service', () => {
  it('generates a draft comparison with GST-arithmetic and expiry deterministic findings', async () => {
    const { owner, maintenanceRequestId, quoteId1 } = await setupScenario();
    chatMock.mockResolvedValueOnce(comparisonAiMessage());

    const summary = await generateComparisonSummary(
      testPrisma,
      owner.organisationId,
      owner.userId,
      maintenanceRequestId,
    );

    expect(summary.status).toBe('DRAFT');
    expect(chatMock).toHaveBeenCalledTimes(1);

    const findings = summary.deterministicFindings as Array<{ quoteId: string; type: string }>;
    expect(findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ quoteId: quoteId1, type: 'GST_ARITHMETIC_MISMATCH' }),
        expect.objectContaining({ quoteId: quoteId1, type: 'QUOTATION_EXPIRED' }),
      ]),
    );
    expect(findings.some((f) => f.type === 'GST_ARITHMETIC_MISMATCH' && f.quoteId !== quoteId1)).toBe(false);
  });

  it('skips regeneration (no new AI call) when nothing relevant has changed, and updates in place', async () => {
    const { owner, maintenanceRequestId } = await setupScenario();
    chatMock.mockResolvedValueOnce(comparisonAiMessage());

    const first = await generateComparisonSummary(testPrisma, owner.organisationId, owner.userId, maintenanceRequestId);
    const second = await generateComparisonSummary(testPrisma, owner.organisationId, owner.userId, maintenanceRequestId);

    expect(second.id).toBe(first.id);
    expect(chatMock).toHaveBeenCalledTimes(1);
  });

  it('supports manager edits and reviewing, and blocks reviewing once stale', async () => {
    const { owner, maintenanceRequestId, quoteId1 } = await setupScenario();
    chatMock.mockResolvedValueOnce(comparisonAiMessage());
    const summary = await generateComparisonSummary(testPrisma, owner.organisationId, owner.userId, maintenanceRequestId);

    const edited = await updateComparisonSummary(testPrisma, owner.organisationId, owner.userId, maintenanceRequestId, summary.id, {
      summaryNarrative: 'Manager-edited narrative.',
    });
    expect(edited.editedContent).toEqual({ summaryNarrative: 'Manager-edited narrative.' });

    const reviewed = await markReviewed(testPrisma, owner.organisationId, owner.userId, maintenanceRequestId, summary.id);
    expect(reviewed.status).toBe('REVIEWED');

    // A material revision marks every DRAFT/REVIEWED comparison on this
    // request stale (quote-comparison-staleness.ts, wired into
    // QuotesService.reviseQuote).
    await request(app)
      .post(`/api/v1/quotes/${quoteId1}/revise`)
      .set(authHeader(owner.accessToken))
      .send({ amount: 1300, amountExclGst: 1100, gstAmount: 200 });

    const stale = await testPrisma.quoteComparisonSummary.findUniqueOrThrow({ where: { id: summary.id } });
    expect(stale.status).toBe('STALE');

    await expect(markReviewed(testPrisma, owner.organisationId, owner.userId, maintenanceRequestId, summary.id)).rejects.toThrow(ConflictError);
    await expect(freezeComparisonForSubmissionPack(testPrisma, owner.organisationId, maintenanceRequestId)).rejects.toThrow(
      ConflictError,
    );
  });

  it('freezing while still DRAFT is rejected; after review it finalises, and a later regeneration supersedes rather than mutating the frozen row', async () => {
    const { owner, maintenanceRequestId, quoteId1 } = await setupScenario();
    chatMock.mockResolvedValueOnce(comparisonAiMessage());
    const summary = await generateComparisonSummary(testPrisma, owner.organisationId, owner.userId, maintenanceRequestId);

    await expect(freezeComparisonForSubmissionPack(testPrisma, owner.organisationId, maintenanceRequestId)).rejects.toThrow(
      ConflictError,
    );

    await markReviewed(testPrisma, owner.organisationId, owner.userId, maintenanceRequestId, summary.id);
    const frozen = await freezeComparisonForSubmissionPack(testPrisma, owner.organisationId, maintenanceRequestId);
    expect(frozen?.comparisonSummaryId).toBe(summary.id);
    expect(frozen?.snapshot.status).toBe('FINALISED');

    const finalised = await testPrisma.quoteComparisonSummary.findUniqueOrThrow({ where: { id: summary.id } });
    expect(finalised.status).toBe('FINALISED');

    // The underlying quote changes materially again — this time the
    // existing comparison row was already used in a pack (FINALISED), so
    // regeneration must create a fresh row rather than mutating frozen
    // evidence, and mark the old row superseded.
    await request(app)
      .post(`/api/v1/quotes/${quoteId1}/revise`)
      .set(authHeader(owner.accessToken))
      .send({ amount: 1400, amountExclGst: 1200, gstAmount: 200 });

    chatMock.mockResolvedValueOnce(comparisonAiMessage());
    const regenerated = await generateComparisonSummary(
      testPrisma,
      owner.organisationId,
      owner.userId,
      maintenanceRequestId,
    );

    expect(regenerated.id).not.toBe(summary.id);
    expect(regenerated.status).toBe('DRAFT');

    const oldRow = await testPrisma.quoteComparisonSummary.findUniqueOrThrow({ where: { id: summary.id } });
    expect(oldRow.supersededByComparisonId).toBe(regenerated.id);
    expect(oldRow.status).toBe('FINALISED');
  });

  it('returns null when preparing a committee pack with no comparison ever generated for this request', async () => {
    const { owner, maintenanceRequestId } = await setupScenario();
    const frozen = await freezeComparisonForSubmissionPack(testPrisma, owner.organisationId, maintenanceRequestId);
    expect(frozen).toBeNull();
  });
});

describe('M5 §6 — comparison summary REST routes', () => {
  it('generates, fetches, edits, and reviews a comparison summary through the HTTP API', async () => {
    const { owner, maintenanceRequestId } = await setupScenario();
    chatMock.mockResolvedValueOnce(comparisonAiMessage());

    const missing = await request(app)
      .get(`/api/v1/maintenance-requests/${maintenanceRequestId}/comparison-summary`)
      .set(authHeader(owner.accessToken));
    expect(missing.status).toBe(200);
    expect(missing.body).toBeNull();

    const generated = await request(app)
      .post(`/api/v1/maintenance-requests/${maintenanceRequestId}/comparison-summary`)
      .set(authHeader(owner.accessToken));
    expect(generated.status).toBe(201);
    expect(generated.body.status).toBe('DRAFT');
    const summaryId = generated.body.id as string;

    const fetched = await request(app)
      .get(`/api/v1/maintenance-requests/${maintenanceRequestId}/comparison-summary`)
      .set(authHeader(owner.accessToken));
    expect(fetched.body.id).toBe(summaryId);

    const edited = await request(app)
      .patch(`/api/v1/maintenance-requests/${maintenanceRequestId}/comparison-summary/${summaryId}`)
      .set(authHeader(owner.accessToken))
      .send({ content: { summaryNarrative: 'Edited via the API.' } });
    expect(edited.status).toBe(200);
    expect(edited.body.editedContent).toEqual({ summaryNarrative: 'Edited via the API.' });

    const reviewed = await request(app)
      .post(`/api/v1/maintenance-requests/${maintenanceRequestId}/comparison-summary/${summaryId}/review`)
      .set(authHeader(owner.accessToken));
    expect(reviewed.status).toBe(200);
    expect(reviewed.body.status).toBe('REVIEWED');
  });

  it('rejects editing a comparison summary through a different maintenance request’s URL', async () => {
    const scenarioA = await setupScenario();
    chatMock.mockResolvedValueOnce(comparisonAiMessage());
    const generated = await request(app)
      .post(`/api/v1/maintenance-requests/${scenarioA.maintenanceRequestId}/comparison-summary`)
      .set(authHeader(scenarioA.owner.accessToken));
    const summaryId = generated.body.id as string;

    const otherRequestRes = await request(app)
      .post('/api/v1/maintenance-requests')
      .set(authHeader(scenarioA.owner.accessToken))
      .send({
        title: 'Unrelated request',
        description: 'A different maintenance request in the same organisation.',
        category: 'OTHER',
        priority: 'LOW',
        propertyId: (
          await request(app)
            .post('/api/v1/properties')
            .set(authHeader(scenarioA.owner.accessToken))
            .send({
              name: 'Another Property',
              addressLine1: '2 Marina Blvd',
              city: 'Dubai',
              country: 'UAE',
              propertyType: 'MIXED_USE',
              code: `OTHER-${Date.now()}-${Math.random().toString(36).slice(2)}`,
            })
        ).body.id,
      });
    const otherMaintenanceRequestId = otherRequestRes.body.id as string;

    const crossRequestEdit = await request(app)
      .patch(`/api/v1/maintenance-requests/${otherMaintenanceRequestId}/comparison-summary/${summaryId}`)
      .set(authHeader(scenarioA.owner.accessToken))
      .send({ content: { summaryNarrative: 'Should not apply.' } });
    expect(crossRequestEdit.status).toBe(404);
  });
});
