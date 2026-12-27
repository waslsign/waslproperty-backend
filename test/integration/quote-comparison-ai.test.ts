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
  isAiPlatformAvailable: () => true,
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
const { buildQuoteComparisonFacts } = await import('../../src/modules/quotes/quote-comparison-facts.js');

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

async function setupScenario({ enableAi = true }: { enableAi?: boolean } = {}) {
  const owner = await registerTestUser(app);
  // M5 final-acceptance §5 — the REST route for comparison generation is
  // now also gated server-side by the organisation's AI feature config
  // (AiService.getAvailability), not just quotes.manage. Harmless for the
  // tests that call generateComparisonSummary directly, which don't go
  // through that gate.
  if (enableAi) {
    await request(app).patch('/api/v1/organisations/me').set(authHeader(owner.accessToken)).send({ aiEnabled: true });
  }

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
  it('M5 final-acceptance §3 — with no confirmed Australian jurisdiction, a non-zero GST amount is reported as clarification-required (never an assumed-10%-rate mismatch), and expiry is still detected', async () => {
    const { owner, maintenanceRequestId, quoteId1, quoteId2 } = await setupScenario();
    chatMock.mockResolvedValueOnce(comparisonAiMessage());

    // setupScenario's organisation never sets countryCode — "not confirmed
    // Australian", matching every existing/unmigrated organisation's
    // default (organisation-features.ts) — must never be treated as
    // "assume Australian".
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
        expect.objectContaining({ quoteId: quoteId1, type: 'GST_CLARIFICATION_REQUIRED' }),
        expect.objectContaining({ quoteId: quoteId1, type: 'QUOTATION_EXPIRED' }),
        // quote2's GST (100 on 1000) happens to match the standard 10%
        // rate exactly, but with jurisdiction unconfirmed there is no
        // basis to know 10% is even the right rate to check against — it
        // must still be flagged for clarification, never silently passed
        // as "correct" against an assumed rate.
        expect.objectContaining({ quoteId: quoteId2, type: 'GST_CLARIFICATION_REQUIRED' }),
      ]),
    );
    expect(findings.some((f) => f.type === 'GST_ARITHMETIC_MISMATCH')).toBe(false);
  });

  it('M5 final-acceptance §3 — once the organisation confirms an Australian jurisdiction, the standard 10% GST check applies as before', async () => {
    const { owner, maintenanceRequestId, quoteId1, quoteId2 } = await setupScenario();
    chatMock.mockResolvedValueOnce(comparisonAiMessage());

    const update = await request(app)
      .patch('/api/v1/organisations/me')
      .set(authHeader(owner.accessToken))
      .send({ countryCode: 'AU' });
    expect(update.status).toBe(200);

    const summary = await generateComparisonSummary(
      testPrisma,
      owner.organisationId,
      owner.userId,
      maintenanceRequestId,
    );

    const findings = summary.deterministicFindings as Array<{ quoteId: string; type: string }>;
    expect(findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ quoteId: quoteId1, type: 'GST_ARITHMETIC_MISMATCH' }),
        expect.objectContaining({ quoteId: quoteId1, type: 'QUOTATION_EXPIRED' }),
      ]),
    );
    // quote2 cleanly matches 10% — no finding of any kind for it now that
    // the rate it's being checked against is actually confirmed applicable.
    expect(findings.some((f) => f.quoteId === quoteId2 && f.type !== 'QUOTATION_EXPIRED')).toBe(false);
    expect(findings.some((f) => f.type === 'GST_CLARIFICATION_REQUIRED')).toBe(false);
  });

  it('M5 final-acceptance §3 — a quote stating $0 GST is never flagged, regardless of jurisdiction — trusted as the contractor’s own statement that no GST applies', async () => {
    const { owner, maintenanceRequestId, workOrderId } = await setupScenario();
    chatMock.mockResolvedValueOnce(comparisonAiMessage());

    await request(app)
      .patch('/api/v1/organisations/me')
      .set(authHeader(owner.accessToken))
      .send({ countryCode: 'AU' });

    const contractorRes = await request(app)
      .post('/api/v1/contractors')
      .set(authHeader(owner.accessToken))
      .send({ name: 'GST-Free Co', email: `gstfree+${Date.now()}@example.com`, tradeTypes: ['ROOFING'] });
    const quoteRes = await request(app)
      .post('/api/v1/quotes')
      .set(authHeader(owner.accessToken))
      .send({ workOrderId, contractorId: contractorRes.body.id, amount: 1000 });
    const quoteId = quoteRes.body.id as string;
    const submit = await request(app)
      .patch(`/api/v1/quotes/${quoteId}/submit`)
      .set(authHeader(owner.accessToken))
      .send({ amountExclGst: 1000, gstAmount: 0 });
    expect(submit.status).toBe(200);

    const summary = await generateComparisonSummary(
      testPrisma,
      owner.organisationId,
      owner.userId,
      maintenanceRequestId,
    );

    const findings = summary.deterministicFindings as Array<{ quoteId: string; type: string }>;
    expect(findings.some((f) => f.quoteId === quoteId)).toBe(false);
  });

  it('M5 final-acceptance §5 — a raw ABN typed into a quote’s free-text fields is redacted before the comparison AI prompt is built, never sent to the provider as-is', async () => {
    const { owner, workOrderId, maintenanceRequestId } = await setupScenario();
    chatMock.mockResolvedValueOnce(comparisonAiMessage());

    // 51 824 753 556 is a real, checksum-valid ABN fixture (see
    // test/unit/pii-redaction.test.ts) — exactly the kind of value a
    // contractor or manager could type into free-text warranty terms.
    const rawAbn = '51824753556';
    const contractorRes = await request(app)
      .post('/api/v1/contractors')
      .set(authHeader(owner.accessToken))
      .send({ name: 'Third Roofing Co', email: `third+${Date.now()}@example.com`, tradeTypes: ['ROOFING'] });
    const quoteRes = await request(app)
      .post('/api/v1/quotes')
      .set(authHeader(owner.accessToken))
      .send({ workOrderId, contractorId: contractorRes.body.id, amount: 900 });
    await request(app)
      .patch(`/api/v1/quotes/${quoteRes.body.id}/submit`)
      .set(authHeader(owner.accessToken))
      .send({ amountExclGst: 900, gstAmount: 0, warrantyInfo: `12 months, ABN ${rawAbn}` });

    await generateComparisonSummary(testPrisma, owner.organisationId, owner.userId, maintenanceRequestId);

    expect(chatMock).toHaveBeenCalledTimes(1);
    const sentPrompt = chatMock.mock.calls[0]?.[0]?.messages?.[0]?.content as string;
    expect(sentPrompt).toBeDefined();
    expect(sentPrompt).not.toContain(rawAbn);
    // The "ABN" label on the same line routes this through
    // redactLabelledLines (see pii-redaction.ts), which uses the generic
    // placeholder — still proof the raw digits never reached the prompt.
    expect(sentPrompt).toContain('[REDACTED-NUMBER]');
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

describe('M5 final-acceptance §6 — current vs historical quotations', () => {
  it('excludes a superseded Direct Work quote from comparison facts and surfaces the revision in its place', async () => {
    const { owner, maintenanceRequestId, quoteId1, quoteId2 } = await setupScenario();

    const revise = await request(app)
      .post(`/api/v1/quotes/${quoteId1}/revise`)
      .set(authHeader(owner.accessToken))
      .send({ amount: 1300, amountExclGst: 1100, gstAmount: 200 });
    expect(revise.status).toBe(201);
    const revisedQuoteId = revise.body.id as string;
    expect(revisedQuoteId).not.toBe(quoteId1);

    const facts = await buildQuoteComparisonFacts(testPrisma, owner.organisationId, maintenanceRequestId);
    expect(facts.data.procurementPath).toBe('DIRECT_WORK');

    const quoteIds = facts.data.quotes.map((q) => q.quoteId);
    expect(quoteIds).toEqual(expect.arrayContaining([revisedQuoteId, quoteId2]));
    expect(quoteIds).not.toContain(quoteId1);
    expect(facts.data.quotes).toHaveLength(2);

    const resourceIds = facts.resources.filter((r) => r.type === 'CONTRACTOR_QUOTE').map((r) => r.id);
    expect(resourceIds).not.toContain(quoteId1);
  });

  it('resolves an RFQ-round invitation to the current, non-superseded quote after a revision, never the stale original', async () => {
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

    const contractorRes = await request(app)
      .post('/api/v1/contractors')
      .set(authHeader(owner.accessToken))
      .send({ name: 'Acme Roofing', email: `acme+${Date.now()}@example.com`, tradeTypes: ['ROOFING'] });

    const roundRes = await request(app)
      .post('/api/v1/quote-rounds')
      .set(authHeader(owner.accessToken))
      .send({
        maintenanceRequestId,
        title: 'Roof repair',
        scopeDescription: 'Replace storm-damaged lobby roof membrane.',
        contractorIds: [contractorRes.body.id],
      });
    expect(roundRes.status).toBe(201);
    const originalQuoteId = roundRes.body.invitations[0].quoteId as string;

    const submit = await request(app)
      .patch(`/api/v1/quotes/${originalQuoteId}/submit`)
      .set(authHeader(owner.accessToken))
      .send({ amount: 1100, amountExclGst: 1000, gstAmount: 100 });
    expect(submit.status).toBe(200);

    const revise = await request(app)
      .post(`/api/v1/quotes/${originalQuoteId}/revise`)
      .set(authHeader(owner.accessToken))
      .send({ amount: 1250, amountExclGst: 1150, gstAmount: 100 });
    expect(revise.status).toBe(201);
    const revisedQuoteId = revise.body.id as string;
    expect(revisedQuoteId).not.toBe(originalQuoteId);

    // QuoteRoundInvitation.quoteId is a fixed 1:1 FK, never repointed by
    // reviseQuote — confirms the invitation on disk still points at the
    // now-superseded original.
    const invitation = await testPrisma.quoteRoundInvitation.findUniqueOrThrow({
      where: { id: roundRes.body.invitations[0].id },
    });
    expect(invitation.quoteId).toBe(originalQuoteId);

    const facts = await buildQuoteComparisonFacts(testPrisma, owner.organisationId, maintenanceRequestId);
    expect(facts.data.procurementPath).toBe('REQUEST_QUOTES');
    expect(facts.data.quotes).toHaveLength(1);
    expect(facts.data.quotes[0]?.quoteId).toBe(revisedQuoteId);
    expect(facts.data.quotes[0]?.status).not.toBe('SUPERSEDED');

    const resourceIds = facts.resources.filter((r) => r.type === 'CONTRACTOR_QUOTE').map((r) => r.id);
    expect(resourceIds).toContain(revisedQuoteId);
    expect(resourceIds).not.toContain(originalQuoteId);
  });
});

describe('M5 §6 — comparison summary REST routes', () => {
  it('M5 final-acceptance §5 — rejects generating a comparison summary when the organisation has not enabled AI, even though the caller holds quotes.manage', async () => {
    const { owner, maintenanceRequestId } = await setupScenario({ enableAi: false });

    const res = await request(app)
      .post(`/api/v1/maintenance-requests/${maintenanceRequestId}/comparison-summary`)
      .set(authHeader(owner.accessToken));
    expect(res.status).toBe(403);
    expect(chatMock).not.toHaveBeenCalled();

    const stored = await testPrisma.quoteComparisonSummary.findFirst({ where: { maintenanceRequestId } });
    expect(stored).toBeNull();
  });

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
