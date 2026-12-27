import type { PrismaClient } from '@prisma/client';
import { env } from '../../config/env.js';
import { AiBudgetExceededError } from '../ai/budget/execution-budget.js';

/**
 * M5 §9 — comparison-summary generation is conversation-shaped, not
 * document-shaped (one maintenance request can be regenerated repeatedly
 * as quotes change over its lifetime), so the budget here is a rolling
 * per-maintenance-request-per-day count rather than onboarding/
 * quote-extraction's per-document/per-attachment lifetime counts.
 */
export async function assertWithinComparisonBudget(
  prisma: PrismaClient,
  input: { maintenanceRequestId: string },
): Promise<void> {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const callsToday = await prisma.aiAuditEvent.count({
    where: {
      targetResourceType: 'MaintenanceRequest',
      targetResourceId: input.maintenanceRequestId,
      createdAt: { gte: since },
    },
  });
  if (callsToday >= env.QUOTE_COMPARISON_MAX_AI_CALLS_PER_REQUEST_PER_DAY) {
    throw new AiBudgetExceededError('QUOTE_COMPARISON_MAX_AI_CALLS_PER_REQUEST_PER_DAY_EXCEEDED');
  }
}
