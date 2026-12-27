import type { PrismaClient } from '@prisma/client';
import { env } from '../../config/env.js';
import { AiBudgetExceededError } from '../ai/budget/execution-budget.js';

/**
 * Fail-closed AI call budget for quote-attachment extraction — same
 * persisted-AiAuditEvent-counting technique as
 * onboarding/processing/extraction/budget.ts (not the in-memory
 * ExecutionBudget, which doesn't survive a job retry/restart), scoped to
 * one attachment and one quote instead of one onboarding document and one
 * onboarding session (quotations have no "session" concept).
 */
export async function assertWithinQuoteExtractionBudget(
  prisma: PrismaClient,
  input: { contractorQuoteAttachmentId: string; contractorQuoteId: string },
): Promise<void> {
  const perAttachmentCalls = await prisma.aiAuditEvent.count({
    where: {
      targetResourceType: 'ContractorQuoteAttachment',
      targetResourceId: input.contractorQuoteAttachmentId,
    },
  });
  if (perAttachmentCalls >= env.QUOTE_EXTRACTION_MAX_AI_CALLS_PER_ATTACHMENT) {
    throw new AiBudgetExceededError('QUOTE_EXTRACTION_MAX_AI_CALLS_PER_ATTACHMENT_EXCEEDED');
  }

  const quoteAttachmentIds = await prisma.contractorQuoteAttachment.findMany({
    where: { contractorQuoteId: input.contractorQuoteId },
    select: { id: true },
  });
  const perQuoteCalls = await prisma.aiAuditEvent.count({
    where: {
      targetResourceType: 'ContractorQuoteAttachment',
      targetResourceId: { in: quoteAttachmentIds.map((a) => a.id) },
    },
  });
  if (perQuoteCalls >= env.QUOTE_EXTRACTION_MAX_AI_CALLS_PER_QUOTE) {
    throw new AiBudgetExceededError('QUOTE_EXTRACTION_MAX_AI_CALLS_PER_QUOTE_EXCEEDED');
  }
}
