import { createHash, randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient, type WorkOrderAttachmentKind, type WorkOrderStatus } from '@prisma/client';
import { env } from '../../config/env.js';
import { ConflictError, ForbiddenError, GovernanceErrorCode, NotFoundError, ValidationError } from '../../errors/AppError.js';
import { deleteObjectBestEffort, getObjectBytes, presignGet, presignPut } from '../../lib/s3.js';
import type { AuthContext } from '../../middlewares/auth.middleware.js';
import { recordActivity } from '../activity/activity.js';
import { AuthorizationService } from '../authorization/authorization.service.js';
import { ATTACHMENT_KIND_LABEL } from './completion-requirements.js';

/**
 * M7 (design §4.3 WorkOrderAttachment, §6, §8.2, §19) — completion
 * evidence and invoice documents for a work order. Storage reuses the
 * existing presigned PUT/GET pattern (lib/s3); at registration the server
 * reads the object back to verify size and magic bytes and to compute
 * sha256 — a mismatching object is deleted and refused (422
 * EVIDENCE_FILE_INVALID). Shared by the staff routes (this class) and the
 * contractor submission link (work-order-submission-access.service.ts).
 */

type Client = PrismaClient | Prisma.TransactionClient;

export const ATTACHMENT_EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
};
export const ATTACHMENT_CONTENT_TYPES = Object.keys(ATTACHMENT_EXTENSIONS) as [string, ...string[]];
const INVOICE_CONTENT_TYPES = new Set(['application/pdf', 'image/jpeg', 'image/png']);

/** Presigned upload/download lifetimes (download: 60 s, design §19). */
export const ATTACHMENT_UPLOAD_URL_TTL_SECONDS = 300;
export const ATTACHMENT_DOWNLOAD_URL_TTL_SECONDS = 60;

export function maxAttachmentBytes(): number {
  return env.CREDENTIAL_DOCUMENT_MAX_SIZE_MB * 1024 * 1024;
}

export function attachmentKeyPrefix(organisationId: string, workOrderId: string): string {
  return `organisations/${organisationId}/work-orders/${workOrderId}/attachments/`;
}

function invalidFile(message: string, details?: unknown): ValidationError {
  return new ValidationError(message, details, GovernanceErrorCode.EVIDENCE_FILE_INVALID);
}

/** Request-level checks before a presigned URL is issued. */
export function assertUploadRequest(kind: WorkOrderAttachmentKind, contentType: string, fileSize: number): void {
  if (!ATTACHMENT_EXTENSIONS[contentType]) {
    throw invalidFile(`Unsupported file type ${contentType} — upload a JPEG, PNG or WebP image, or a PDF.`);
  }
  if (kind === 'SUPPLIER_INVOICE' && !INVOICE_CONTENT_TYPES.has(contentType)) {
    throw invalidFile('An invoice document must be a PDF, JPEG or PNG.');
  }
  if (!Number.isInteger(fileSize) || fileSize <= 0 || fileSize > maxAttachmentBytes()) {
    throw invalidFile(`The file must be larger than 0 bytes and at most ${env.CREDENTIAL_DOCUMENT_MAX_SIZE_MB} MB.`);
  }
}

export function newAttachmentStorageKey(organisationId: string, workOrderId: string, contentType: string): string {
  return `${attachmentKeyPrefix(organisationId, workOrderId)}${randomUUID()}.${ATTACHMENT_EXTENSIONS[contentType]}`;
}

/** True when the leading bytes are the declared type's signature. */
export function matchesMagicBytes(bytes: Buffer, contentType: string): boolean {
  const startsWith = (sig: number[], offset = 0) => bytes.length >= offset + sig.length && sig.every((b, i) => bytes[offset + i] === b);
  switch (contentType) {
    case 'application/pdf':
      return startsWith([0x25, 0x50, 0x44, 0x46, 0x2d]); // %PDF-
    case 'image/jpeg':
      return startsWith([0xff, 0xd8, 0xff]);
    case 'image/png':
      return startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case 'image/webp':
      return startsWith([0x52, 0x49, 0x46, 0x46]) && startsWith([0x57, 0x45, 0x42, 0x50], 8); // RIFF....WEBP
    default:
      return false;
  }
}

/**
 * Reads the uploaded object back (the backend never trusts the client's
 * declared type/size) and returns its sha256. Any mismatch — missing
 * object, size differs from the declared size or exceeds the limit, wrong
 * signature for the declared type — deletes the object (best effort) and
 * refuses with 422 EVIDENCE_FILE_INVALID.
 */
export async function verifyUploadedObject(input: {
  organisationId: string;
  workOrderId: string;
  storageKey: string;
  kind: WorkOrderAttachmentKind;
  contentType: string;
  fileSize: number;
}): Promise<{ sha256: string; fileSize: number }> {
  if (!input.storageKey.startsWith(attachmentKeyPrefix(input.organisationId, input.workOrderId))) {
    throw invalidFile('The storage key does not belong to this work order.');
  }
  assertUploadRequest(input.kind, input.contentType, input.fileSize);
  let bytes: Buffer;
  try {
    bytes = await getObjectBytes(input.storageKey);
  } catch {
    throw invalidFile('The uploaded file could not be found — upload it again.');
  }
  const problems: string[] = [];
  if (bytes.length !== input.fileSize) problems.push('size differs from the declared size');
  if (bytes.length === 0 || bytes.length > maxAttachmentBytes()) problems.push('size outside the allowed range');
  if (!matchesMagicBytes(bytes, input.contentType)) problems.push(`content is not a valid ${input.contentType} file`);
  if (problems.length) {
    await deleteObjectBestEffort(input.storageKey);
    throw invalidFile(`The uploaded file was refused: ${problems.join('; ')}.`, { problems });
  }
  return { sha256: createHash('sha256').update(bytes).digest('hex'), fileSize: bytes.length };
}

const EVIDENCE_STATUSES = new Set<WorkOrderStatus>(['ISSUED', 'SCHEDULED', 'IN_PROGRESS', 'COMPLETED']);
const INVOICE_DOCUMENT_STATUSES = new Set<WorkOrderStatus>(['ISSUED', 'SCHEDULED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED']);

/** Evidence may be added from issue (or schedule, for a contractor-less
 * job) through completion; invoice documents also on a cancelled work
 * order (retained obligations). Never once financially closed. */
export function assertAttachmentAllowed(status: WorkOrderStatus, kind: WorkOrderAttachmentKind, financiallyClosed: boolean): void {
  if (financiallyClosed) {
    throw new ConflictError('This work order is financially closed.', undefined, GovernanceErrorCode.WORK_ORDER_FINANCIALLY_CLOSED);
  }
  const allowed = kind === 'SUPPLIER_INVOICE' ? INVOICE_DOCUMENT_STATUSES : EVIDENCE_STATUSES;
  if (!allowed.has(status)) {
    throw new ConflictError(
      `Documents of this kind cannot be added while the work order is ${status.toLowerCase().replace('_', ' ')}.`,
      { status, kind },
      GovernanceErrorCode.COMPLETION_NOT_ALLOWED_IN_STATUS,
    );
  }
}

export async function isFinanciallyClosed(client: Client, workOrderId: string): Promise<boolean> {
  return (await client.workOrderFinancialCloseout.count({ where: { workOrderId } })) > 0;
}

export const attachmentInclude = {
  uploadedBy: { select: { id: true, firstName: true, lastName: true } },
  rejectedBy: { select: { id: true, firstName: true, lastName: true } },
} satisfies Prisma.WorkOrderAttachmentInclude;

export type AttachmentWithUsers = Prisma.WorkOrderAttachmentGetPayload<{ include: typeof attachmentInclude }>;

/** Staff view. `rejectionReason` is an operational note (§18.3) — null for
 * a caller without work_orders.manage. Never exposes storageKey. */
export function attachmentView(attachment: AttachmentWithUsers, options: { includeOperationalNotes: boolean }) {
  return {
    id: attachment.id,
    workOrderId: attachment.workOrderId,
    kind: attachment.kind,
    kindLabel: ATTACHMENT_KIND_LABEL[attachment.kind],
    status: attachment.status,
    fileName: attachment.fileName,
    contentType: attachment.contentType,
    fileSize: attachment.fileSize,
    sha256: attachment.sha256,
    description: attachment.description,
    submissionId: attachment.submissionId,
    source: (attachment.uploadedViaTokenId ? 'CONTRACTOR_LINK' : 'STAFF') as 'CONTRACTOR_LINK' | 'STAFF',
    uploadedBy: attachment.uploadedBy,
    rejectedAt: attachment.rejectedAt,
    rejectedBy: attachment.rejectedBy,
    rejectionReason: options.includeOperationalNotes ? attachment.rejectionReason : null,
    createdAt: attachment.createdAt,
  };
}

export async function lockWorkOrder(tx: Prisma.TransactionClient, workOrderId: string) {
  await tx.$queryRaw`SELECT id FROM "work_orders" WHERE id = ${workOrderId} FOR UPDATE`;
  return tx.workOrder.findUniqueOrThrow({ where: { id: workOrderId } });
}

export class WorkOrderAttachmentsService {
  private readonly authz: AuthorizationService;

  constructor(private readonly prisma: PrismaClient) {
    this.authz = new AuthorizationService(prisma);
  }

  private async getOwnedWorkOrder(organisationId: string, workOrderId: string) {
    const workOrder = await this.prisma.workOrder.findFirst({ where: { id: workOrderId, organisationId } });
    if (!workOrder) throw new NotFoundError('Work order not found');
    return workOrder;
  }

  /** SUPPLIER_INVOICE documents are financial: uploading one needs
   * financials.manage on top of the route's work_orders.manage (§18.1). */
  private async assertKindAuthority(auth: AuthContext, propertyId: string, kind: WorkOrderAttachmentKind, capability: 'financials.manage' | 'financials.view') {
    if (kind === 'SUPPLIER_INVOICE' && !(await this.authz.can(auth, capability, propertyId))) {
      throw new ForbiddenError(`Invoice documents require ${capability}.`);
    }
  }

  async presign(
    organisationId: string,
    auth: AuthContext,
    workOrderId: string,
    input: { kind: WorkOrderAttachmentKind; fileName: string; contentType: string; fileSize: number },
  ) {
    const workOrder = await this.getOwnedWorkOrder(organisationId, workOrderId);
    await this.assertKindAuthority(auth, workOrder.propertyId, input.kind, 'financials.manage');
    assertAttachmentAllowed(workOrder.status, input.kind, await isFinanciallyClosed(this.prisma, workOrderId));
    assertUploadRequest(input.kind, input.contentType, input.fileSize);
    const storageKey = newAttachmentStorageKey(organisationId, workOrderId, input.contentType);
    const uploadUrl = await presignPut(storageKey, input.contentType, ATTACHMENT_UPLOAD_URL_TTL_SECONDS);
    return { storageKey, uploadUrl, expiresInSeconds: ATTACHMENT_UPLOAD_URL_TTL_SECONDS, maxFileSize: maxAttachmentBytes() };
  }

  async register(
    organisationId: string,
    auth: AuthContext,
    workOrderId: string,
    input: { kind: WorkOrderAttachmentKind; storageKey: string; fileName: string; contentType: string; fileSize: number; description?: string },
  ) {
    const workOrder = await this.getOwnedWorkOrder(organisationId, workOrderId);
    await this.assertKindAuthority(auth, workOrder.propertyId, input.kind, 'financials.manage');
    assertAttachmentAllowed(workOrder.status, input.kind, await isFinanciallyClosed(this.prisma, workOrderId));
    if (await this.prisma.workOrderAttachment.findUnique({ where: { storageKey: input.storageKey }, select: { id: true } })) {
      throw new ConflictError('This upload has already been registered.');
    }
    const verified = await verifyUploadedObject({ organisationId, workOrderId, ...input });

    try {
      return await this.prisma.$transaction(async (tx) => {
        const locked = await lockWorkOrder(tx, workOrderId);
        assertAttachmentAllowed(locked.status, input.kind, await isFinanciallyClosed(tx, workOrderId));
        // M7 B3 (design §9 DUPLICATE_INVOICE_DOCUMENT, §10.1) — a staff
        // invoice document byte-identical to one already recorded (linked to
        // a non-voided invoice, part of a non-rejected submission, or an
        // unlinked staff upload) is refused, mirroring the public route.
        if (input.kind === 'SUPPLIER_INVOICE') {
          const duplicate = await tx.workOrderAttachment.findFirst({
            where: {
              organisationId,
              kind: 'SUPPLIER_INVOICE',
              status: 'ACTIVE',
              sha256: verified.sha256,
              OR: [
                { invoiceMatches: { some: { supplierInvoice: { status: { not: 'VOID' } } } } },
                { submission: { status: { not: 'REJECTED' } } },
                { uploadedByUserId: { not: null }, submissionId: null, invoiceMatches: { none: {} } },
              ],
            },
            select: { id: true },
          });
          if (duplicate) {
            throw new ConflictError(
              'This invoice document has already been recorded.',
              { duplicateAttachmentId: duplicate.id },
              GovernanceErrorCode.DUPLICATE_INVOICE_DOCUMENT,
            );
          }
        }
        const attachment = await tx.workOrderAttachment.create({
          data: {
            organisationId,
            propertyId: locked.propertyId,
            workOrderId,
            kind: input.kind,
            storageKey: input.storageKey,
            fileName: input.fileName,
            contentType: input.contentType,
            fileSize: verified.fileSize,
            sha256: verified.sha256,
            description: input.description ?? null,
            uploadedByUserId: auth.userId,
          },
          include: attachmentInclude,
        });
        if (input.kind !== 'SUPPLIER_INVOICE') {
          await recordActivity(tx, {
            organisationId,
            propertyId: locked.propertyId,
            spaceId: locked.spaceId,
            actorUserId: auth.userId,
            eventType: 'WORK_ORDER_EVIDENCE_ADDED',
            entityType: 'WorkOrder',
            entityId: workOrderId,
            title: `${ATTACHMENT_KIND_LABEL[input.kind]} added: ${input.fileName}`,
            metadata: { attachmentId: attachment.id, kind: input.kind },
          });
        }
        return attachmentView(attachment, { includeOperationalNotes: true });
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictError('This upload has already been registered.');
      }
      if (error instanceof ConflictError && error.code === GovernanceErrorCode.DUPLICATE_INVOICE_DOCUMENT) {
        await deleteObjectBestEffort(input.storageKey);
      }
      throw error;
    }
  }

  async getDownloadUrl(organisationId: string, auth: AuthContext, workOrderId: string, attachmentId: string) {
    const attachment = await this.prisma.workOrderAttachment.findFirst({ where: { id: attachmentId, organisationId, workOrderId } });
    if (!attachment) throw new NotFoundError('Attachment not found');
    await this.assertKindAuthority(auth, attachment.propertyId, attachment.kind, 'financials.view');
    return {
      url: await presignGet(attachment.storageKey, ATTACHMENT_DOWNLOAD_URL_TTL_SECONDS),
      expiresInSeconds: ATTACHMENT_DOWNLOAD_URL_TTL_SECONDS,
      fileName: attachment.fileName,
      contentType: attachment.contentType,
    };
  }

  /** §6 — evidence rejection: write-once, the file is kept (immutable
   * history) and no longer counts towards a requirement. */
  async reject(organisationId: string, auth: AuthContext, workOrderId: string, attachmentId: string, reason: string) {
    const existing = await this.prisma.workOrderAttachment.findFirst({ where: { id: attachmentId, organisationId, workOrderId } });
    if (!existing) throw new NotFoundError('Attachment not found');
    await this.assertKindAuthority(auth, existing.propertyId, existing.kind, 'financials.manage');

    return this.prisma.$transaction(async (tx) => {
      const locked = await lockWorkOrder(tx, workOrderId);
      if (await isFinanciallyClosed(tx, workOrderId)) {
        throw new ConflictError('This work order is financially closed.', undefined, GovernanceErrorCode.WORK_ORDER_FINANCIALLY_CLOSED);
      }
      if (existing.kind === 'SUPPLIER_INVOICE' && (await tx.workOrderInvoiceMatch.count({ where: { invoiceDocumentId: attachmentId } })) > 0) {
        throw new ConflictError('This document is the source document of a work order invoice and cannot be rejected.');
      }
      const result = await tx.workOrderAttachment.updateMany({
        where: { id: attachmentId, status: 'ACTIVE' },
        data: { status: 'REJECTED', rejectedAt: new Date(), rejectedByUserId: auth.userId, rejectionReason: reason },
      });
      if (result.count === 0) throw new ConflictError('This document has already been rejected.');
      await recordActivity(tx, {
        organisationId,
        propertyId: locked.propertyId,
        spaceId: locked.spaceId,
        actorUserId: auth.userId,
        eventType: 'WORK_ORDER_EVIDENCE_REJECTED',
        entityType: 'WorkOrder',
        entityId: workOrderId,
        title: `${ATTACHMENT_KIND_LABEL[existing.kind]} rejected: ${existing.fileName}`,
        description: reason,
        metadata: { attachmentId, kind: existing.kind },
      });
      const updated = await tx.workOrderAttachment.findUniqueOrThrow({ where: { id: attachmentId }, include: attachmentInclude });
      return attachmentView(updated, { includeOperationalNotes: true });
    });
  }
}
