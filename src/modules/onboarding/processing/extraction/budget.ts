import type { PrismaClient } from '@prisma/client';
import { env } from '../../../../config/env.js';
import { AiBudgetExceededError } from '../../../ai/budget/execution-budget.js';

/**
 * Fail-closed AI call budget for document extraction, checked immediately
 * before every interpreter/vision call. Deliberately NOT a reuse of
 * ai/budget/execution-budget.ts's ExecutionBudget — that class counts
 * turns and tool calls within one live, in-memory conversation, which
 * doesn't fit a one-shot call made from inside a durable background job
 * (a job can retry across process restarts; an in-memory counter can't
 * see across those). This counts real, already-persisted AiAuditEvent
 * rows instead, so the budget holds even across a job retry/dead-letter/
 * restart.
 */
export async function assertWithinExtractionBudget(
  prisma: PrismaClient,
  input: { onboardingSessionId: string; onboardingDocumentId: string },
): Promise<void> {
  const perDocumentCalls = await prisma.aiAuditEvent.count({
    where: { targetResourceType: 'OnboardingDocument', targetResourceId: input.onboardingDocumentId },
  });
  if (perDocumentCalls >= env.ONBOARDING_EXTRACTION_MAX_AI_CALLS_PER_DOCUMENT) {
    throw new AiBudgetExceededError('ONBOARDING_EXTRACTION_MAX_AI_CALLS_PER_DOCUMENT_EXCEEDED');
  }

  const sessionDocumentIds = await prisma.onboardingDocument.findMany({
    where: { onboardingSessionId: input.onboardingSessionId },
    select: { id: true },
  });
  const perSessionCalls = await prisma.aiAuditEvent.count({
    where: {
      targetResourceType: 'OnboardingDocument',
      targetResourceId: { in: sessionDocumentIds.map((d) => d.id) },
    },
  });
  if (perSessionCalls >= env.ONBOARDING_EXTRACTION_MAX_AI_CALLS_PER_SESSION) {
    throw new AiBudgetExceededError('ONBOARDING_EXTRACTION_MAX_AI_CALLS_PER_SESSION_EXCEEDED');
  }
}
