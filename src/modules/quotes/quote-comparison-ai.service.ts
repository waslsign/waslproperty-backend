import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { ConflictError, NotFoundError } from '../../errors/AppError.js';
import { env } from '../../config/env.js';
import { getAiProvider } from '../ai/providers/provider-factory.js';
import { AiAuditService } from '../ai/audit/ai-audit.service.js';
import { extractJsonFromModelResponse } from '../ai/providers/extract-json.js';
import { recordActivity } from '../activity/activity.js';
import { assertWithinComparisonBudget } from './quote-comparison.budget.js';
import { comparisonAiContract, type ComparisonOutput } from './quote-comparison.contract.js';
import { buildQuoteComparisonFacts, type QuoteComparisonFactRow } from './quote-comparison-facts.js';

/**
 * M5 §1/§2/§3 — the structured cross-quote comparison service. Reuses
 * quote-comparison-facts.ts (same facts the conversational AI tool reads),
 * the onboarding module's one-shot structured-AI-call pattern (provider +
 * audit + schema retry, see ai-interpreter.ts), and the M5 comparison
 * lifecycle fields added to QuoteComparisonSummary. Nothing here writes a
 * JournalEntry, ranks/selects a contractor, or treats an AI output as an
 * authoritative financial figure — see computeDeterministicFindings for
 * the only arithmetic this service trusts.
 */

export class ComparisonUnavailableError extends Error {}

export interface DeterministicFinding {
  quoteId: string;
  type: 'GST_ARITHMETIC_MISMATCH' | 'QUOTATION_EXPIRED';
  description: string;
}

const GST_RATE = new Prisma.Decimal('0.10');
/** Rounding-only tolerance (one cent) for comparing a contractor's own
 * stated GST breakout against the standard 10% AU rate — never a
 * reconciliation tolerance band of the kind ADR-018 flags as a past bug
 * pattern; this is purely "contractors round their own cents differently",
 * not "close enough, ignore the rest". */
const GST_ROUNDING_TOLERANCE = new Prisma.Decimal('0.01');

/**
 * GST-arithmetic and quotation-expiry findings only — the two concrete
 * deterministic checks the M5 checkpoint instructions name explicitly.
 * Both are derived purely from each quote's own stable fields, so they are
 * safe to persist (QuoteComparisonSummary.deterministicFindings' own doc
 * comment). A GST mismatch is reported as a potential discrepancy, never
 * as a confirmed error — a contractor may legitimately quote a mixed
 * supply, or simply not be GST-registered.
 */
export function computeDeterministicFindings(
  quotes: QuoteComparisonFactRow[],
  now: Date,
): DeterministicFinding[] {
  const findings: DeterministicFinding[] = [];

  for (const quote of quotes) {
    if (quote.amountExclGst && quote.gstAmount) {
      const exclGst = new Prisma.Decimal(quote.amountExclGst);
      const gst = new Prisma.Decimal(quote.gstAmount);
      const expectedGst = exclGst.times(GST_RATE);
      if (gst.minus(expectedGst).abs().greaterThan(GST_ROUNDING_TOLERANCE)) {
        findings.push({
          quoteId: quote.quoteId,
          type: 'GST_ARITHMETIC_MISMATCH',
          description: `Quoted GST of ${gst.toFixed(2)} does not match the standard 10% rate on the stated GST-exclusive amount (expected approximately ${expectedGst.toFixed(2)}) — this may reflect a mixed supply, a non-standard rate, or a data-entry difference; it is not a confirmed error.`,
        });
      }
    }

    if (quote.validUntil && quote.validUntil.getTime() < now.getTime()) {
      findings.push({
        quoteId: quote.quoteId,
        type: 'QUOTATION_EXPIRED',
        description: `This quotation's stated validity date (${quote.validUntil.toISOString().slice(0, 10)}) has passed.`,
      });
    }
  }

  return findings;
}

/** Layers human-ACCEPTED extracted field values on top of the shared base
 * facts, for the AI comparison prompt's input only — never returned to
 * any caller as a confirmed application fact outside this one-shot call.
 * An AI-interpreted value that has not been accepted by a human never
 * reaches this layer (matches get_quote_comparison_facts' own exclusion). */
async function buildComparisonInputFacts(prisma: PrismaClient, quotes: QuoteComparisonFactRow[]) {
  const quoteIds = quotes.map((q) => q.quoteId);
  const acceptedFields = await prisma.contractorQuoteExtractedField.findMany({
    where: { acceptedAt: { not: null }, extraction: { contractorQuoteId: { in: quoteIds } } },
    select: { fieldPath: true, currentValue: true, extraction: { select: { contractorQuoteId: true } } },
  });

  const acceptedByQuoteId = new Map<string, Record<string, unknown>>();
  for (const field of acceptedFields) {
    const quoteId = field.extraction.contractorQuoteId;
    const existing = acceptedByQuoteId.get(quoteId) ?? {};
    existing[field.fieldPath] = field.currentValue;
    acceptedByQuoteId.set(quoteId, existing);
  }

  return quotes.map((quote) => ({
    quoteId: quote.quoteId,
    contractorName: quote.contractorName,
    amount: quote.amount,
    currencyCode: quote.currencyCode,
    proposedStartAt: quote.proposedStartAt,
    estimatedDuration: quote.estimatedDuration,
    inclusions: quote.inclusions,
    exclusions: quote.exclusions,
    warrantyInfo: quote.warrantyInfo,
    validUntil: quote.validUntil,
    acceptedExtractedFields: acceptedByQuoteId.get(quote.quoteId) ?? {},
  }));
}

async function callComparisonAi(
  prisma: PrismaClient,
  input: { organisationId: string; actorUserId: string; maintenanceRequestId: string; facts: unknown },
): Promise<ComparisonOutput> {
  const provider = getAiProvider('ANALYSIS');
  if (!provider) {
    throw new ComparisonUnavailableError('AI provider is not configured/available');
  }

  const auditService = new AiAuditService(prisma);
  const systemPrompt = `${comparisonAiContract.promptHints}\n\n${comparisonAiContract.schemaInstruction}`;
  const baseUserMessage = `Here are the structured facts for every quote on this maintenance request:\n${JSON.stringify(input.facts, null, 2)}`;

  let lastError = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    await assertWithinComparisonBudget(prisma, { maintenanceRequestId: input.maintenanceRequestId });

    const prompt =
      attempt === 0
        ? baseUserMessage
        : `${baseUserMessage}\n\nYour previous response was invalid: ${lastError}\nTry again, following the schema exactly.`;

    const startedAt = Date.now();
    let success = false;
    let errorCode: string | undefined;
    let usage: { inputTokens: number; outputTokens: number } | undefined;
    try {
      const result = await provider.chat({
        systemPrompt,
        messages: [{ role: 'user', content: prompt }],
        tools: [],
        maxOutputTokens: env.DOCUMENT_ANALYSIS_MAX_AI_OUTPUT_TOKENS,
        timeoutMs: env.DOCUMENT_ANALYSIS_PROVIDER_TIMEOUT_MS,
      });
      usage = result.usage;
      const parsed = comparisonAiContract.rawSchema.parse(extractJsonFromModelResponse(result.message.content));
      success = true;
      return parsed;
    } catch (err) {
      lastError = err instanceof Error ? err.message : 'Unknown parsing error';
      errorCode = err instanceof z.ZodError ? 'SCHEMA_VALIDATION_FAILED' : 'PROVIDER_OR_PARSE_ERROR';
    } finally {
      await auditService.record({
        organisationId: input.organisationId,
        userId: input.actorUserId,
        channel: 'BACKGROUND_JOB',
        provider: provider.name,
        model: provider.model,
        toolNames: [],
        targetResource: { resourceType: 'MaintenanceRequest', resourceId: input.maintenanceRequestId },
        success,
        latencyMs: Date.now() - startedAt,
        inputTokens: usage?.inputTokens,
        outputTokens: usage?.outputTokens,
        errorCode: success ? undefined : errorCode,
      });
    }
  }

  throw new ComparisonUnavailableError(`AI comparison did not return valid structured output: ${lastError}`);
}

interface QuoteSnapshotEntry {
  quoteId: string;
  quoteStatus: string;
  quoteUpdatedAt: string;
}

interface ExtractionSnapshotEntry {
  attachmentId: string;
  extractionId: string | null;
  extractionStatus: string | null;
  completedAt: string | null;
}

async function buildSourceSnapshots(
  prisma: PrismaClient,
  quoteIds: string[],
): Promise<{ sourceQuoteSnapshot: QuoteSnapshotEntry[]; sourceExtractionSnapshot: ExtractionSnapshotEntry[] }> {
  const [quotes, attachments] = await Promise.all([
    prisma.contractorQuote.findMany({
      where: { id: { in: quoteIds } },
      select: { id: true, status: true, updatedAt: true },
    }),
    prisma.contractorQuoteAttachment.findMany({
      where: { contractorQuoteId: { in: quoteIds }, status: 'ACTIVE' },
      select: { id: true, extraction: { select: { id: true, status: true, completedAt: true } } },
    }),
  ]);

  return {
    sourceQuoteSnapshot: quotes.map((q) => ({
      quoteId: q.id,
      quoteStatus: q.status,
      quoteUpdatedAt: q.updatedAt.toISOString(),
    })),
    sourceExtractionSnapshot: attachments.map((a) => ({
      attachmentId: a.id,
      extractionId: a.extraction?.id ?? null,
      extractionStatus: a.extraction?.status ?? null,
      completedAt: a.extraction?.completedAt?.toISOString() ?? null,
    })),
  };
}

function sameQuoteIdSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const setB = new Set(b);
  return a.every((id) => setB.has(id));
}

/** Read-only — the current (latest non-superseded) comparison summary for
 * a maintenance request, or `null` if none has ever been generated. Never
 * triggers generation itself (M5's own "never auto-reprocess on page
 * refresh" rule) — the frontend calls generateComparisonSummary as an
 * explicit, separate manager action. */
export async function getComparisonSummary(prisma: PrismaClient, organisationId: string, maintenanceRequestId: string) {
  return prisma.quoteComparisonSummary.findFirst({
    where: { organisationId, maintenanceRequestId, supersededByComparisonId: null },
    orderBy: { createdAt: 'desc' },
  });
}

export async function generateComparisonSummary(
  prisma: PrismaClient,
  organisationId: string,
  actorUserId: string,
  maintenanceRequestId: string,
) {
  const baseFacts = await buildQuoteComparisonFacts(prisma, organisationId, maintenanceRequestId);
  const quoteIds = baseFacts.data.quotes.map((q) => q.quoteId);
  if (quoteIds.length === 0) {
    throw new ConflictError('There are no quotes on this maintenance request to compare yet');
  }

  const { sourceQuoteSnapshot, sourceExtractionSnapshot } = await buildSourceSnapshots(prisma, quoteIds);

  const existing = await prisma.quoteComparisonSummary.findFirst({
    where: { organisationId, maintenanceRequestId, supersededByComparisonId: null },
    orderBy: { createdAt: 'desc' },
  });

  if (
    existing &&
    existing.status !== 'STALE' &&
    sameQuoteIdSet(existing.quoteIds, quoteIds) &&
    JSON.stringify(existing.sourceQuoteSnapshot) === JSON.stringify(sourceQuoteSnapshot) &&
    JSON.stringify(existing.sourceExtractionSnapshot) === JSON.stringify(sourceExtractionSnapshot)
  ) {
    // M5 §2 — "avoid unnecessary AI regeneration when relevant source
    // information has not changed." Nothing about the quotes, their
    // documents, or their extraction state has moved since this summary
    // was generated — return it unchanged rather than spending another
    // AI call to reproduce the same answer.
    return existing;
  }

  const inputFacts = await buildComparisonInputFacts(prisma, baseFacts.data.quotes);
  const aiOutput = await callComparisonAi(prisma, { organisationId, actorUserId, maintenanceRequestId, facts: inputFacts });
  const deterministicFindings = computeDeterministicFindings(baseFacts.data.quotes, new Date());

  const commonData = {
    quoteIds,
    aiGeneratedContent: aiOutput as unknown as Prisma.InputJsonValue,
    editedContent: Prisma.JsonNull,
    editedByUserId: null,
    editedAt: null,
    deterministicFindings: deterministicFindings as unknown as Prisma.InputJsonValue,
    sourceQuoteSnapshot: sourceQuoteSnapshot as unknown as Prisma.InputJsonValue,
    sourceExtractionSnapshot: sourceExtractionSnapshot as unknown as Prisma.InputJsonValue,
    status: 'DRAFT' as const,
    staleAt: null,
    reviewedAt: null,
    reviewedByUserId: null,
    generatedByUserId: actorUserId,
    generatedAt: new Date(),
  };

  // A summary that was never used in a committee submission pack
  // (status never reached FINALISED) is simply regenerated in place — its
  // id, and anything referencing it, stays valid. One that WAS already
  // frozen into a pack (FINALISED) must never be mutated retroactively —
  // see CommitteeSubmissionPack.comparisonSummarySnapshot's own frozen-
  // evidence guarantee — so regenerating it instead creates a fresh row
  // and marks the old one superseded.
  const wasEverUsedInPack = existing?.status === 'FINALISED';

  const summary =
    existing && !wasEverUsedInPack
      ? await prisma.quoteComparisonSummary.update({ where: { id: existing.id }, data: commonData })
      : await prisma.$transaction(async (tx) => {
          const created = await tx.quoteComparisonSummary.create({
            data: { organisationId, maintenanceRequestId, ...commonData },
          });
          if (existing) {
            await tx.quoteComparisonSummary.update({
              where: { id: existing.id },
              data: { supersededByComparisonId: created.id },
            });
          }
          return created;
        });

  await recordActivity(prisma, {
    organisationId,
    actorUserId,
    eventType: 'QUOTE_COMPARISON_SUMMARY_GENERATED',
    entityType: 'MaintenanceRequest',
    entityId: maintenanceRequestId,
    title: 'AI comparison summary generated',
    metadata: { comparisonSummaryId: summary.id, quoteIds },
  });

  return summary;
}

export async function updateComparisonSummary(
  prisma: PrismaClient,
  organisationId: string,
  actorUserId: string,
  maintenanceRequestId: string,
  comparisonSummaryId: string,
  editedContent: unknown,
) {
  const summary = await prisma.quoteComparisonSummary.findFirst({
    where: { id: comparisonSummaryId, organisationId, maintenanceRequestId },
  });
  if (!summary) throw new NotFoundError('Comparison summary not found');
  if (summary.status === 'FINALISED') {
    throw new ConflictError(
      'This comparison summary has already been used in a committee submission and can no longer be edited — regenerate to create a new version',
    );
  }

  const updated = await prisma.quoteComparisonSummary.update({
    where: { id: comparisonSummaryId },
    data: {
      editedContent: editedContent as Prisma.InputJsonValue,
      editedByUserId: actorUserId,
      editedAt: new Date(),
    },
  });

  await recordActivity(prisma, {
    organisationId,
    actorUserId,
    eventType: 'QUOTE_COMPARISON_SUMMARY_EDITED',
    entityType: 'MaintenanceRequest',
    entityId: summary.maintenanceRequestId,
    title: 'AI comparison summary edited',
    metadata: { comparisonSummaryId },
  });

  return updated;
}

export async function markReviewed(
  prisma: PrismaClient,
  organisationId: string,
  actorUserId: string,
  maintenanceRequestId: string,
  comparisonSummaryId: string,
) {
  const summary = await prisma.quoteComparisonSummary.findFirst({
    where: { id: comparisonSummaryId, organisationId, maintenanceRequestId },
  });
  if (!summary) throw new NotFoundError('Comparison summary not found');
  if (summary.status === 'STALE') {
    throw new ConflictError('This comparison is stale and must be regenerated before it can be marked reviewed');
  }
  if (summary.status === 'FINALISED') {
    throw new ConflictError('This comparison has already been finalised for a committee submission');
  }

  const updated = await prisma.quoteComparisonSummary.update({
    where: { id: comparisonSummaryId },
    data: { status: 'REVIEWED', reviewedAt: new Date(), reviewedByUserId: actorUserId },
  });

  await recordActivity(prisma, {
    organisationId,
    actorUserId,
    eventType: 'QUOTE_COMPARISON_SUMMARY_REVIEWED',
    entityType: 'MaintenanceRequest',
    entityId: summary.maintenanceRequestId,
    title: 'AI comparison summary reviewed',
    metadata: { comparisonSummaryId },
  });

  return updated;
}

export interface FrozenComparisonSnapshot {
  comparisonSummaryId: string;
  content: unknown;
  deterministicFindings: unknown;
  status: string;
  generatedAt: string;
  reviewedAt: string | null;
}

/**
 * M5 §3 — called from CommitteeSubmissionPackService's own pack-preparation
 * methods, never a public route. Returns `null` when no comparison exists
 * at all (AI comparison is additive, never mandatory — see this module's
 * top comment). Throws ConflictError for a STALE or DRAFT comparison; the
 * caller decides whether that should block pack preparation entirely or
 * simply mean "no comparison evidence attached to this pack" — see
 * committee-submission-pack.service.ts's own handling.
 */
export async function freezeComparisonForSubmissionPack(
  prisma: PrismaClient,
  organisationId: string,
  maintenanceRequestId: string,
): Promise<{ comparisonSummaryId: string; snapshot: FrozenComparisonSnapshot } | null> {
  const summary = await prisma.quoteComparisonSummary.findFirst({
    where: { organisationId, maintenanceRequestId, supersededByComparisonId: null },
    orderBy: { createdAt: 'desc' },
  });
  if (!summary) return null;

  if (summary.status === 'STALE') {
    throw new ConflictError(
      'The AI comparison summary for this request is stale and must be regenerated before preparing a committee submission',
    );
  }
  if (summary.status === 'DRAFT') {
    throw new ConflictError(
      'The AI comparison summary for this request must be reviewed by a manager before it can be included in a committee submission',
    );
  }

  const snapshot: FrozenComparisonSnapshot = {
    comparisonSummaryId: summary.id,
    content: summary.editedContent ?? summary.aiGeneratedContent,
    deterministicFindings: summary.deterministicFindings,
    status: 'FINALISED',
    generatedAt: summary.generatedAt.toISOString(),
    reviewedAt: summary.reviewedAt?.toISOString() ?? null,
  };

  if (summary.status !== 'FINALISED') {
    await prisma.quoteComparisonSummary.update({ where: { id: summary.id }, data: { status: 'FINALISED' } });
    await recordActivity(prisma, {
      organisationId,
      eventType: 'QUOTE_COMPARISON_SUMMARY_FINALISED',
      entityType: 'MaintenanceRequest',
      entityId: maintenanceRequestId,
      title: 'AI comparison summary finalised for committee submission',
      metadata: { comparisonSummaryId: summary.id },
    });
  }

  return { comparisonSummaryId: summary.id, snapshot };
}
