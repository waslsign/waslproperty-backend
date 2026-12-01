import type { PrismaClient } from '@prisma/client';
import { ConflictError, NotFoundError } from '../../errors/AppError.js';
import { recordActivity } from '../activity/activity.js';
import { enqueueJob } from './processing/job-runner.js';
import { runExtraction, ExtractionNotApplicableError } from './processing/extraction/extract-document.js';

/** Mirrors onboarding-document.service.ts's enqueueClassification exactly
 * — suffixed with updatedAt so a later retry gets a genuinely fresh job
 * row, never an upsert onto a dead-lettered one with its old attempts
 * count still attached. */
export async function enqueueExtraction(prisma: PrismaClient, documentId: string) {
  const document = await prisma.onboardingDocument.findUniqueOrThrow({ where: { id: documentId } });
  const updated = await prisma.onboardingDocument.update({
    where: { id: documentId },
    data: { extractionStatus: 'PENDING', extractionError: null },
  });
  await enqueueJob(prisma, {
    organisationId: document.organisationId,
    jobType: 'ONBOARDING_DOCUMENT_EXTRACTION',
    idempotencyKey: `onboarding-document-extraction:${documentId}:${document.updatedAt.getTime()}`,
    payload: { onboardingDocumentId: documentId },
  });
  return updated;
}

/** Manual "retry extraction" action (separate from
 * OnboardingDocumentService.retry(), which retries CLASSIFICATION) — only
 * from a terminal, non-recovering extraction state, same guard shape as
 * that method's own FAILED/NEEDS_REVIEW check. */
export async function retryExtraction(prisma: PrismaClient, organisationId: string, documentId: string) {
  const document = await prisma.onboardingDocument.findFirst({
    where: { id: documentId, organisationId },
  });
  if (!document) throw new NotFoundError('Onboarding document not found');
  if (document.extractionStatus !== 'FAILED' && document.extractionStatus !== 'NEEDS_REVIEW') {
    throw new ConflictError(
      `Only a failed or needs-review extraction can be retried (currently ${document.extractionStatus})`,
    );
  }
  await enqueueExtraction(prisma, documentId);
  return prisma.onboardingDocument.findUniqueOrThrow({ where: { id: documentId } });
}

/** The extraction job's actual handler — registered under
 * ONBOARDING_DOCUMENT_EXTRACTION, same shape/guarantees as
 * createClassificationJobHandler in onboarding-document.service.ts (see
 * that file's own doc comment on why `run` never touches status in its
 * catch block). */
export function createExtractionJobHandler(prisma: PrismaClient) {
  async function run(payload: unknown) {
    const { onboardingDocumentId } = payload as { onboardingDocumentId: string };
    const document = await prisma.onboardingDocument.findUnique({ where: { id: onboardingDocumentId } });
    if (!document) {
      return { skipped: true, reason: 'document no longer exists' };
    }

    await prisma.onboardingDocument.update({
      where: { id: document.id },
      data: { extractionStatus: 'EXTRACTING' },
    });

    try {
      const { extractionStatus, issueCount } = await runExtraction(prisma, document);
      await prisma.onboardingDocument.update({
        where: { id: document.id },
        data: { extractionStatus },
      });
      await recordActivity(prisma, {
        organisationId: document.organisationId,
        actorUserId: null,
        eventType: 'ONBOARDING_DOCUMENT_EXTRACTED',
        entityType: 'OnboardingDocument',
        entityId: document.id,
        title: `${document.fileName} extraction ${extractionStatus === 'EXTRACTED' ? 'completed' : `completed with ${issueCount} issue(s) needing review`}`,
      });
      return { extractionStatus, issueCount };
    } catch (err) {
      if (err instanceof ExtractionNotApplicableError) {
        await prisma.onboardingDocument.update({
          where: { id: document.id },
          data: { extractionStatus: 'NOT_APPLICABLE' },
        });
        return { skipped: true, reason: err.message };
      }
      throw err;
    }
  }

  async function onFinalFailure(payload: unknown, lastError: string) {
    const { onboardingDocumentId } = payload as { onboardingDocumentId: string };
    const document = await prisma.onboardingDocument.findUnique({ where: { id: onboardingDocumentId } });
    if (!document) return;
    await prisma.onboardingDocument.update({
      where: { id: document.id },
      data: { extractionStatus: 'FAILED', extractionError: lastError },
    });
    await recordActivity(prisma, {
      organisationId: document.organisationId,
      actorUserId: null,
      eventType: 'ONBOARDING_DOCUMENT_EXTRACTION_FAILED',
      entityType: 'OnboardingDocument',
      entityId: document.id,
      title: `${document.fileName} extraction failed: ${lastError}`,
    });
  }

  return { run, onFinalFailure };
}
