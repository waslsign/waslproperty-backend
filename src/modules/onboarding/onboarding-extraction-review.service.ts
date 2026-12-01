import { Prisma, type PrismaClient } from '@prisma/client';
import { NotFoundError } from '../../errors/AppError.js';
import { recordActivity } from '../activity/activity.js';
import { redactSensitiveValue } from './processing/extraction/pii-redaction.js';
import type { CorrectExtractedFieldInput } from './onboarding.schemas.js';

/**
 * Everything the Step 3 "Unified extraction workspace" reads/writes once
 * a document's own classification+extraction has run: its extracted
 * fields and validation issues (getExtraction), a human edit to one
 * field (correctField — see OnboardingFieldCorrection's own doc comment
 * on why this is append-only history, never an in-place overwrite), and
 * the session-wide reconciliation view across every document
 * (getReconciliation — "conflicting source values preserved, never
 * silently overwritten" lives here: a conflict is reported, never
 * merged).
 */
export class OnboardingExtractionReviewService {
  constructor(private readonly prisma: PrismaClient) {}

  private async getOwnedDocument(organisationId: string, documentId: string) {
    const document = await this.prisma.onboardingDocument.findFirst({
      where: { id: documentId, organisationId },
    });
    if (!document) throw new NotFoundError('Onboarding document not found');
    return document;
  }

  async getExtraction(organisationId: string, documentId: string) {
    const document = await this.getOwnedDocument(organisationId, documentId);
    const [fields, issues, similarities] = await Promise.all([
      this.prisma.onboardingExtractedField.findMany({
        where: { onboardingDocumentId: documentId },
        include: { corrections: { orderBy: { correctedAt: 'desc' } } },
        orderBy: { fieldPath: 'asc' },
      }),
      this.prisma.onboardingValidationIssue.findMany({
        where: { onboardingDocumentId: documentId },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.onboardingDocumentSimilarity.findMany({
        where: { OR: [{ documentId }, { similarToDocumentId: documentId }] },
      }),
    ]);
    return { document, fields, issues, similarities };
  }

  /** Appends to OnboardingFieldCorrection, then updates the field's
   * current value — the append happens FIRST, inside the same
   * transaction, so a correction is never lost even if the update after
   * it somehow failed (and the reverse order never happens, since
   * "current value changed with no history row" is exactly the state
   * this model's own doc comment says must never exist). */
  async correctField(
    organisationId: string,
    documentId: string,
    fieldId: string,
    userId: string,
    input: CorrectExtractedFieldInput,
  ) {
    await this.getOwnedDocument(organisationId, documentId);
    const field = await this.prisma.onboardingExtractedField.findFirst({
      where: { id: fieldId, onboardingDocumentId: documentId },
    });
    if (!field) throw new NotFoundError('Extracted field not found');

    const redactedNewValue = redactSensitiveValue(input.value);
    const toJsonInput = (value: unknown): Prisma.InputJsonValue | Prisma.JsonNullValueInput =>
      value === null || value === undefined ? Prisma.JsonNull : (value as Prisma.InputJsonValue);

    const [, updated] = await this.prisma.$transaction([
      this.prisma.onboardingFieldCorrection.create({
        data: {
          fieldId,
          organisationId,
          previousValue: toJsonInput(field.value),
          newValue: toJsonInput(redactedNewValue),
          correctedByUserId: userId,
          reason: input.reason,
        },
      }),
      this.prisma.onboardingExtractedField.update({
        where: { id: fieldId },
        data: {
          value: toJsonInput(redactedNewValue),
          // A human's own correction is maximally confident, by
          // definition — same convention as reclassify()'s
          // categoryConfidence: 1.
          confidence: 'HIGH',
          confidenceScore: 1,
        },
      }),
    ]);

    await recordActivity(this.prisma, {
      organisationId,
      actorUserId: userId,
      eventType: 'ONBOARDING_FIELD_CORRECTED',
      entityType: 'OnboardingExtractedField',
      entityId: fieldId,
      title: `${field.fieldPath} corrected on an onboarding document`,
    });

    return updated;
  }

  /** Cross-document reconciliation — groups every extracted field by
   * (category, fieldPath) across every document in the session (fields
   * are only comparable within the same category/contract, never across
   * different ones) and flags any group with more than one distinct
   * value as a conflict. Deliberately a read-time view, not a write —
   * nothing here ever merges or picks a winner. */
  async getReconciliation(organisationId: string, sessionId: string) {
    const session = await this.prisma.onboardingSession.findFirst({
      where: { id: sessionId, organisationId },
    });
    if (!session) throw new NotFoundError('Onboarding session not found');

    const documents = await this.prisma.onboardingDocument.findMany({
      where: { onboardingSessionId: sessionId },
      select: { id: true, fileName: true, category: true },
    });
    const documentById = new Map(documents.map((d) => [d.id, d]));

    const fields = await this.prisma.onboardingExtractedField.findMany({
      where: { onboardingDocumentId: { in: documents.map((d) => d.id) } },
    });

    const groups = new Map<
      string,
      { category: string; fieldPath: string; entries: Array<{ documentId: string; fileName: string; value: unknown }> }
    >();
    for (const field of fields) {
      const document = documentById.get(field.onboardingDocumentId);
      if (!document) continue;
      const key = `${document.category}::${field.fieldPath}`;
      if (!groups.has(key)) {
        groups.set(key, { category: document.category, fieldPath: field.fieldPath, entries: [] });
      }
      groups.get(key)!.entries.push({ documentId: document.id, fileName: document.fileName, value: field.value });
    }

    const conflicts = [...groups.values()].filter((group) => {
      const distinctValues = new Set(
        group.entries.filter((e) => e.value !== null).map((e) => JSON.stringify(e.value)),
      );
      return distinctValues.size > 1;
    });

    return { conflicts, totalFieldsCompared: groups.size };
  }
}
