import type { PrismaClient } from '@prisma/client';
import { NotFoundError } from '../../errors/AppError.js';
import { logger } from '../../lib/logger.js';
import { presignGet } from '../../lib/s3.js';
import { hashWorkOrderDocumentAccessToken } from '../../lib/tokens.js';
import { recordActivity } from '../activity/activity.js';

/** §20.8 — the presigned URL handed out after a token is authorised. */
export const CONTRACTOR_DOCUMENT_URL_TTL_SECONDS = 60;

const INVALID_LINK = 'This link is invalid, has expired, or has been revoked. Contact the property manager for a new one.';

/**
 * M6 final remediation (design doc §20.8) — the public, unauthenticated
 * contractor document link. Mirrors CommitteeExternalAccessService /
 * QuoteRoundsService.getInvitationByRawToken: identity and scope come
 * purely from the high-entropy token in the URL, looked up by hash only.
 *
 * A token authorises exactly ONE document version. Every request re-checks,
 * live, that: the token exists, is not revoked and not expired; its
 * document still belongs to the token's work order AND organisation; the
 * work order still belongs to that organisation, is not cancelled, and is
 * still assigned to the token's contractor; and the document is GENERATED.
 * Any failure is the same 404 (no oracle for which check failed). Only then
 * is a 60-second presigned S3 URL minted. No OTP: the document carries the
 * manager-confirmed site details only (design doc §20.1).
 */
export class WorkOrderDocumentAccessService {
  constructor(private readonly prisma: PrismaClient) {}

  private async resolve(rawToken: string) {
    const token = await this.prisma.workOrderDocumentAccessToken.findUnique({
      where: { tokenHash: hashWorkOrderDocumentAccessToken(rawToken) },
      include: {
        document: {
          select: { id: true, organisationId: true, workOrderId: true, version: true, status: true, storageKey: true, generatedAt: true },
        },
        workOrder: {
          select: {
            id: true,
            organisationId: true,
            contractorId: true,
            status: true,
            publicReference: true,
            title: true,
            propertyId: true,
            spaceId: true,
            property: { select: { name: true } },
            organisation: { select: { name: true } },
            contractor: { select: { name: true, companyName: true } },
          },
        },
      },
    });
    const valid =
      token !== null &&
      token.revokedAt === null &&
      token.expiresAt.getTime() > Date.now() &&
      token.document.id === token.documentId &&
      token.document.workOrderId === token.workOrderId &&
      token.document.organisationId === token.organisationId &&
      token.workOrder.organisationId === token.organisationId &&
      token.workOrder.contractorId === token.contractorId &&
      token.workOrder.status !== 'CANCELLED' &&
      token.document.status === 'GENERATED' &&
      token.document.storageKey !== null;
    if (!valid || !token) throw new NotFoundError(INVALID_LINK);
    const latest = await this.prisma.workOrderIssuanceDocument.findFirst({
      where: { workOrderId: token.workOrderId, status: 'GENERATED' },
      orderBy: { version: 'desc' },
      select: { version: true },
    });
    return { token, latestGeneratedVersion: latest?.version ?? token.document.version };
  }

  /** Non-confidential envelope for the external page — no amounts, no
   * site details (those are only in the PDF itself). */
  async getPublicDocument(rawToken: string) {
    const { token, latestGeneratedVersion } = await this.resolve(rawToken);
    return {
      organisationName: token.workOrder.organisation.name,
      propertyName: token.workOrder.property.name,
      workOrderReference: token.workOrder.publicReference,
      workOrderTitle: token.workOrder.title,
      contractorName: token.workOrder.contractor?.companyName ?? token.workOrder.contractor?.name ?? '',
      documentVersion: token.document.version,
      generatedAt: token.document.generatedAt,
      superseded: latestGeneratedVersion > token.document.version,
      latestVersion: latestGeneratedVersion,
      linkExpiresAt: token.expiresAt,
    };
  }

  /** Authorises, audits, then returns a 60-second presigned URL for exactly
   * this token's document version. */
  async issueDownload(rawToken: string, meta: { ip?: string; userAgent?: string } = {}) {
    const { token } = await this.resolve(rawToken);
    const url = await presignGet(token.document.storageKey!, CONTRACTOR_DOCUMENT_URL_TTL_SECONDS);
    await this.prisma.$transaction(async (tx) => {
      await tx.workOrderDocumentAccessToken.update({
        where: { id: token.id },
        data: { lastAccessedAt: new Date(), accessCount: { increment: 1 } },
      });
      await recordActivity(tx, {
        organisationId: token.organisationId,
        propertyId: token.workOrder.propertyId,
        spaceId: token.workOrder.spaceId,
        eventType: 'WORK_ORDER_DOCUMENT_ACCESSED',
        entityType: 'WorkOrder',
        entityId: token.workOrderId,
        title: `Contractor opened work order document version ${token.document.version}`,
        metadata: { accessTokenId: token.id, documentId: token.documentId, documentVersion: token.document.version },
      });
    });
    logger.info(
      { accessTokenId: token.id, workOrderId: token.workOrderId, documentVersion: token.document.version, ip: meta.ip },
      'Contractor work order document accessed',
    );
    return {
      url,
      expiresInSeconds: CONTRACTOR_DOCUMENT_URL_TTL_SECONDS,
      documentVersion: token.document.version,
      fileName: `${token.workOrder.publicReference}-v${token.document.version}.pdf`,
    };
  }
}
