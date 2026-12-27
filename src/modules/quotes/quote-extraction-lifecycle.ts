import type { Prisma, PrismaClient } from '@prisma/client';

/**
 * M5 §4 — "When a quotation document is replaced, mark the previous
 * extraction as historical or superseded." A ContractorQuoteExtraction row
 * is unique per attachment (see schema comment), so there is nothing to
 * delete or repoint here — the extraction tied to a now-REMOVED attachment
 * simply stops being the active one for its quote; SUPERSEDED is the
 * explicit, queryable marker of that. A no-op when the attachment never had
 * an extraction requested at all.
 *
 * Deliberately its own leaf module (no dependency on quote-rounds.service.ts
 * or quote-extraction.service.ts) so both can import it without a circular
 * import — quote-rounds.service.ts calls it from replaceAttachment/
 * removeAttachment; quote-extraction.service.ts never needs to call it
 * itself (a fresh attachment always starts with no extraction at all).
 */
export async function supersedeExtractionIfExists(
  prisma: PrismaClient | Prisma.TransactionClient,
  contractorQuoteAttachmentId: string,
): Promise<void> {
  await prisma.contractorQuoteExtraction.updateMany({
    where: { contractorQuoteAttachmentId, status: { not: 'SUPERSEDED' } },
    data: { status: 'SUPERSEDED' },
  });
}
