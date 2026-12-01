import { randomBytes } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { ConflictError, NotFoundError, ValidationError } from '../../errors/AppError.js';
import { recordActivity } from '../activity/activity.js';
import { presignPut, getObjectBytes } from '../../lib/s3.js';
import { env } from '../../config/env.js';
import type { AuthContext } from '../../middlewares/auth.middleware.js';
import { enqueueJob } from './processing/job-runner.js';
import { classifyDocument } from './processing/classify-document.js';
import { enqueueExtraction } from './onboarding-extraction.service.js';
import type {
  PresignOnboardingDocumentInput,
  ReclassifyOnboardingDocumentInput,
  RegisterOnboardingDocumentInput,
} from './onboarding.schemas.js';

const CONTENT_TYPE_EXTENSIONS: Record<string, string> = {
  'application/pdf': 'pdf',
  'text/csv': 'csv',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'image/jpeg': 'jpg',
  'image/png': 'png',
};

function storageKeyPrefix(organisationId: string, sessionId: string): string {
  return `organisations/${organisationId}/onboarding-sessions/${sessionId}/documents/`;
}

function assertWithinFileLimits(fileSize: number) {
  const maxBytes = env.ONBOARDING_DOCUMENT_MAX_FILE_SIZE_MB * 1024 * 1024;
  if (fileSize > maxBytes) {
    throw new ValidationError(
      `The document must be ${env.ONBOARDING_DOCUMENT_MAX_FILE_SIZE_MB} MB or smaller`,
    );
  }
}

export class OnboardingDocumentService {
  constructor(private readonly prisma: PrismaClient) {}

  private async getOwnedSession(organisationId: string, sessionId: string) {
    const session = await this.prisma.onboardingSession.findFirst({
      where: { id: sessionId, organisationId },
    });
    if (!session) throw new NotFoundError('Onboarding session not found');
    return session;
  }

  private async getOwned(organisationId: string, documentId: string) {
    const document = await this.prisma.onboardingDocument.findFirst({
      where: { id: documentId, organisationId },
    });
    if (!document) throw new NotFoundError('Onboarding document not found');
    return document;
  }

  async presign(
    organisationId: string,
    sessionId: string,
    input: PresignOnboardingDocumentInput,
  ) {
    await this.getOwnedSession(organisationId, sessionId);
    assertWithinFileLimits(input.fileSize);
    const extension = CONTENT_TYPE_EXTENSIONS[input.contentType] ?? 'bin';
    const storageKey = `${storageKeyPrefix(organisationId, sessionId)}${randomBytes(16).toString('hex')}.${extension}`;
    const uploadUrl = await presignPut(storageKey, input.contentType);
    return { storageKey, uploadUrl };
  }

  async register(
    organisationId: string,
    sessionId: string,
    auth: AuthContext,
    input: RegisterOnboardingDocumentInput,
  ) {
    const session = await this.getOwnedSession(organisationId, sessionId);
    assertWithinFileLimits(input.fileSize);
    if (!input.storageKey.startsWith(storageKeyPrefix(organisationId, sessionId))) {
      throw new ValidationError('Invalid document reference');
    }

    let document;
    try {
      document = await this.prisma.onboardingDocument.create({
        data: {
          onboardingSessionId: sessionId,
          organisationId,
          uploadedByUserId: auth.userId,
          storageKey: input.storageKey,
          fileName: input.fileName,
          contentType: input.contentType,
          fileSize: input.fileSize,
          fileHash: input.fileHash.toLowerCase(),
          status: 'UPLOADED',
        },
      });
    } catch (err) {
      if (isDuplicateFileHash(err)) {
        throw new ConflictError(
          'This exact file has already been uploaded to this onboarding session',
        );
      }
      throw err;
    }

    if (session.status === 'DRAFT') {
      await this.prisma.onboardingSession.update({
        where: { id: session.id },
        data: { status: 'PROCESSING_DOCUMENTS' },
      });
    }

    await recordActivity(this.prisma, {
      organisationId,
      propertyId: session.propertyId,
      actorUserId: auth.userId,
      eventType: 'ONBOARDING_DOCUMENT_UPLOADED',
      entityType: 'OnboardingDocument',
      entityId: document.id,
      title: `${document.fileName} uploaded for scheme onboarding`,
    });

    return this.enqueueClassification(document.id);
  }

  /** Returns the document in its POST-enqueue state (QUEUED_FOR_CLASSIFICATION)
   * — never the caller's possibly-stale pre-enqueue copy, since every
   * caller (register/retry) immediately surfaces this response to the
   * frontend, which should never see a status the row doesn't actually
   * have yet. */
  private async enqueueClassification(documentId: string) {
    const document = await this.getOwnedDocumentUnscoped(documentId);
    const updated = await this.prisma.onboardingDocument.update({
      where: { id: documentId },
      data: { status: 'QUEUED_FOR_CLASSIFICATION' },
    });
    await enqueueJob(this.prisma, {
      organisationId: document.organisationId,
      jobType: 'ONBOARDING_DOCUMENT_CLASSIFICATION',
      // Suffixed so a manual retry (see retry() below) gets a genuinely
      // new job row rather than upserting the dead-lettered one back to
      // PENDING with its old attempts count still attached.
      idempotencyKey: `onboarding-document-classification:${documentId}:${document.updatedAt.getTime()}`,
      payload: { onboardingDocumentId: documentId },
    });
    return updated;
  }

  private async getOwnedDocumentUnscoped(documentId: string) {
    const document = await this.prisma.onboardingDocument.findUnique({
      where: { id: documentId },
    });
    if (!document) throw new NotFoundError('Onboarding document not found');
    return document;
  }

  async list(organisationId: string, sessionId: string) {
    await this.getOwnedSession(organisationId, sessionId);
    return this.prisma.onboardingDocument.findMany({
      where: { onboardingSessionId: sessionId },
      orderBy: { createdAt: 'asc' },
    });
  }

  async retry(organisationId: string, documentId: string) {
    const document = await this.getOwned(organisationId, documentId);
    if (document.status !== 'FAILED' && document.status !== 'NEEDS_REVIEW') {
      throw new ConflictError(
        `Only a failed or needs-review document can be retried (currently ${document.status})`,
      );
    }
    await this.prisma.onboardingDocument.update({
      where: { id: documentId },
      data: { status: 'UPLOADED', lastError: null },
    });
    await this.enqueueClassification(documentId);
    return this.getOwned(organisationId, documentId);
  }

  async reclassify(
    organisationId: string,
    documentId: string,
    input: ReclassifyOnboardingDocumentInput,
  ) {
    const document = await this.getOwned(organisationId, documentId);
    await this.prisma.onboardingDocument.update({
      where: { id: document.id },
      data: {
        category: input.category,
        categoryConfidence: 1, // a human's own choice is maximally confident, by definition
        status: 'CLASSIFIED',
        lastError: null,
      },
    });
    if (input.category === 'UNCLASSIFIED') {
      return this.getOwned(organisationId, documentId);
    }
    await enqueueExtraction(this.prisma, documentId);
    return this.getOwned(organisationId, documentId);
  }

  async remove(organisationId: string, documentId: string) {
    const document = await this.getOwned(organisationId, documentId);
    await this.prisma.onboardingDocument.delete({ where: { id: document.id } });
    // S3 object is intentionally left in place — same convention as every
    // other document-storage module in this codebase (no module deletes
    // S3 bytes on a metadata-row delete; see PropertyDocument/
    // MaintenanceRequestAttachment, both of which only ever remove rows).
    return { id: document.id };
  }
}

function isDuplicateFileHash(err: unknown): boolean {
  if (typeof err !== 'object' || err === null || !('code' in err)) return false;
  if ((err as { code: unknown }).code !== 'P2002') return false;
  const target = (err as { meta?: { target?: unknown } }).meta?.target;
  return Array.isArray(target) && target.includes('fileHash');
}

/** The classification job's actual handler — registered into
 * ProcessingJobRunner under ONBOARDING_DOCUMENT_CLASSIFICATION. Kept as a
 * plain function (not a service method) since it takes the job's raw
 * payload, not an authenticated caller's request.
 *
 * `run` never touches OnboardingDocument.status in its catch block —
 * only `onFinalFailure` does, since that's the only point the job runner
 * guarantees won't race against an in-flight retry (see
 * JobHandlerEntry's doc comment in job-runner.ts). Between attempts the
 * document simply stays at CLASSIFYING, which is an accurate status for
 * "a job is working on this", not a lie. */
export function createClassificationJobHandler(prisma: PrismaClient) {
  async function run(payload: unknown) {
    const { onboardingDocumentId } = payload as { onboardingDocumentId: string };
    const document = await prisma.onboardingDocument.findUnique({
      where: { id: onboardingDocumentId },
    });
    if (!document) {
      // The document (or its whole session) was deleted after the job was
      // enqueued — not a failure to retry, just nothing left to do.
      return { skipped: true, reason: 'document no longer exists' };
    }

    await prisma.onboardingDocument.update({
      where: { id: document.id },
      data: { status: 'CLASSIFYING' },
    });

    const fileBytes = await getObjectBytes(document.storageKey);
    const result = await classifyDocument({
      fileName: document.fileName,
      contentType: document.contentType,
      fileBytes,
    });

    const confident = result.category !== 'UNCLASSIFIED' && result.confidence >= 0.5;
    await prisma.onboardingDocument.update({
      where: { id: document.id },
      data: {
        category: result.category,
        categoryConfidence: result.confidence,
        status: confident ? 'CLASSIFIED' : 'NEEDS_REVIEW',
      },
    });
    await recordActivity(prisma, {
      organisationId: document.organisationId,
      actorUserId: null,
      eventType: 'ONBOARDING_DOCUMENT_CLASSIFIED',
      entityType: 'OnboardingDocument',
      entityId: document.id,
      title: `${document.fileName} classified as ${result.category} (${Math.round(result.confidence * 100)}% confidence)`,
    });
    // Phase 2 — a confidently classified document immediately moves on to
    // extraction; one still NEEDS_REVIEW waits for a human's own
    // reclassify() (see that method's own call to enqueueExtraction)
    // rather than extracting against a category that might be wrong.
    if (confident) {
      await enqueueExtraction(prisma, document.id);
    }
    return { category: result.category, confidence: result.confidence, evidence: result.evidence };
  }

  async function onFinalFailure(payload: unknown, lastError: string) {
    const { onboardingDocumentId } = payload as { onboardingDocumentId: string };
    const document = await prisma.onboardingDocument.findUnique({
      where: { id: onboardingDocumentId },
    });
    if (!document) return;
    await prisma.onboardingDocument.update({
      where: { id: document.id },
      data: { status: 'FAILED', lastError },
    });
    await recordActivity(prisma, {
      organisationId: document.organisationId,
      actorUserId: null,
      eventType: 'ONBOARDING_DOCUMENT_CLASSIFICATION_FAILED',
      entityType: 'OnboardingDocument',
      entityId: document.id,
      title: `${document.fileName} classification failed: ${lastError}`,
    });
  }

  return { run, onFinalFailure };
}
