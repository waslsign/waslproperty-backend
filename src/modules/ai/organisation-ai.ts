import type { PrismaClient } from '@prisma/client';

/**
 * The organisation half of the AI kill switch, for AI work that does not
 * run on behalf of an interactive user request: background document
 * pipelines (property-document strata-plan analysis, onboarding
 * extraction, the quote and invoice extraction workers).
 *
 * The interactive features check all three conditions through
 * AiService.getAvailability:
 * - the platform switch;
 * - `Organisation.aiEnabled`;
 * - the user's `ai.use` capability.
 *
 * Background jobs have no requesting user. The platform switch is already
 * enforced where the provider is obtained (getAiProvider and
 * getVisionProvider return null when it is off). This adds the
 * organisation's own setting, re-checked when the job runs: a job queued
 * while AI was on, for an organisation that has since turned it off, must
 * not send that organisation's documents to the AI provider. Fails closed: an unknown organisation counts as disabled.
 */
export async function isAiEnabledForOrganisation(prisma: PrismaClient, organisationId: string): Promise<boolean> {
  const organisation = await prisma.organisation.findUnique({
    where: { id: organisationId },
    select: { aiEnabled: true },
  });
  return organisation?.aiEnabled === true;
}

export const ORGANISATION_AI_DISABLED_MESSAGE = 'Wasl AI is turned off for this organisation';
