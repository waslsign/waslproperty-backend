import type { PrismaClient } from '@prisma/client';

const NEAR_DUPLICATE_THRESHOLD = 0.6;
/** Field paths commonly carrying an "as of"/period-end date across the
 * category contracts — checked in this order to decide NEAR_DUPLICATE vs
 * POSSIBLE_NEWER_VERSION. Never category-specific on purpose: adding a
 * contract with a differently-named date field just needs a path added
 * here, not a new comparison function. */
const DATE_FIELD_CANDIDATES = ['asOfDate', 'periodEnd', 'financialYearEnd'];

/** A coarse, order-insensitive content signature from a document's own
 * already-extracted fields — deliberately NOT raw OCR text (comparing
 * structured facts is both more meaningful and avoids persisting/holding
 * full document text anywhere). Row-array entries (fieldPath containing
 * "[") are reduced to their bare value, dropping the row index/column
 * name, so two fund-balance reports listing the same funds in a different
 * order still overlap correctly — the acknowledged cost is that this
 * can't tell "same values, different meaning" apart within one document,
 * which is fine for a review HINT, never acted on automatically. */
function toSignature(fields: Array<{ fieldPath: string; value: unknown }>): Set<string> {
  const signature = new Set<string>();
  for (const field of fields) {
    if (field.value === null || field.value === undefined) continue;
    const token = JSON.stringify(field.value);
    signature.add(field.fieldPath.includes('[') ? `ROW:${token}` : `${field.fieldPath}=${token}`);
  }
  return signature;
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const item of a) if (b.has(item)) intersection += 1;
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function extractDate(fields: Array<{ fieldPath: string; value: unknown }>): Date | null {
  for (const candidate of DATE_FIELD_CANDIDATES) {
    const field = fields.find((f) => f.fieldPath === candidate);
    if (typeof field?.value === 'string') {
      const parsed = new Date(field.value);
      if (!Number.isNaN(parsed.getTime())) return parsed;
    }
  }
  return null;
}

/**
 * Runs after a document's extraction succeeds — compares it against every
 * OTHER already-extracted document in the same session with the same
 * category, and records a labelled hint (never acted on automatically —
 * see OnboardingDocumentSimilarity's own doc comment) for anything over
 * the similarity threshold.
 */
export async function detectDocumentSimilarities(
  prisma: PrismaClient,
  document: { id: string; organisationId: string; onboardingSessionId: string; category: string },
): Promise<void> {
  const [thisFields, siblings] = await Promise.all([
    prisma.onboardingExtractedField.findMany({
      where: { onboardingDocumentId: document.id },
      select: { fieldPath: true, value: true },
    }),
    prisma.onboardingDocument.findMany({
      where: {
        onboardingSessionId: document.onboardingSessionId,
        category: document.category as never,
        id: { not: document.id },
        extractionStatus: { in: ['EXTRACTED', 'NEEDS_REVIEW'] },
      },
      select: { id: true },
    }),
  ]);
  if (siblings.length === 0) return;

  const thisSignature = toSignature(thisFields);
  const thisDate = extractDate(thisFields);

  for (const sibling of siblings) {
    const siblingFields = await prisma.onboardingExtractedField.findMany({
      where: { onboardingDocumentId: sibling.id },
      select: { fieldPath: true, value: true },
    });
    const score = jaccardSimilarity(thisSignature, toSignature(siblingFields));
    if (score < NEAR_DUPLICATE_THRESHOLD) continue;

    const siblingDate = extractDate(siblingFields);
    const relationship =
      thisDate && siblingDate && thisDate.getTime() !== siblingDate.getTime()
        ? 'POSSIBLE_NEWER_VERSION'
        : 'NEAR_DUPLICATE';

    await prisma.onboardingDocumentSimilarity.upsert({
      where: { documentId_similarToDocumentId: { documentId: document.id, similarToDocumentId: sibling.id } },
      update: { similarityScore: Math.round(score * 100) / 100, relationship },
      create: {
        organisationId: document.organisationId,
        documentId: document.id,
        similarToDocumentId: sibling.id,
        similarityScore: Math.round(score * 100) / 100,
        relationship,
      },
    });
  }
}
